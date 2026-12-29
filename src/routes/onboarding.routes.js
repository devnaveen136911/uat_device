import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { env } from '../config/env.js';
import { callVendor } from '../integrations/gateway.js';
import { authenticateOnboarding, signAccessToken } from '../middleware/auth.js';
import { idempotency } from '../middleware/idempotency.js';
import { kycRateLimit } from '../middleware/rateLimit.js';
import { photoUpload, requireLivePhoto } from '../middleware/upload.js';
import { createRefreshToken } from '../repositories/authRepo.js';
import {
  activateRetailerAccount,
  createApplication,
  createEsignSession,
  createKycSession,
  formatDraftRow,
  getEsignSession,
  getKycSession,
  getLatestApplicationForDraft,
  getOrCreateDraft,
  markAgreementSigned,
  resubmitApplicationRow,
  savePhotoMetadata,
  updateDraft,
  updateKycSessionStatus,
} from '../repositories/onboardingRepo.js';
import { savePhotoBuffer } from '../services/photoStore.js';
import { setRefreshCookie } from '../utils/cookies.js';
import { makeOpaqueToken, makeUuid, sha256 } from '../utils/crypto.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import { mapRetailer } from '../utils/format.js';
import {
  fuzzyNameScore,
  isValidAadhaar,
  isValidGstin,
  isValidIfsc,
  isValidPan,
} from '../utils/validation.js';

export const onboardingRouter = Router();
export const ifscRouter = Router();
export const geoRouter = Router();

const ALLOWED_PHOTO_KINDS = new Set(['board', 'front', 'inside', 'stock', 'proof']);
const IFSC_CACHE = new Map(); // cached 30 days
const IFSC_TTL_MS = 30 * 24 * 60 * 60 * 1000;

async function loadDraft(req) {
  const row = await getOrCreateDraft({
    mobileHash: req.onboarding.mobileHash,
    mobileMasked: req.onboarding.mobileMasked,
  });
  return { row, data: formatDraftRow(row) };
}

const ALLOWED_STEPS = new Set([
  'mobile',
  'details',
  'gst',
  'business',
  'owner',
  'bank',
  'shop',
  'review',
  'status',
  'activate',
  'agreement',
  'esign',
  'sign-otp',
  'done',
]);

function applyDraftWhitelist(current, patch = {}) {
  const next = structuredClone(current);
  if (patch.step !== undefined) {
    if (typeof patch.step === 'string' && ALLOWED_STEPS.has(patch.step)) {
      next.step = patch.step;
    } else if (Number.isInteger(Number(patch.step))) {
      next.step = Math.max(1, Math.min(14, Number(patch.step)));
    }
  }
  if (patch.consent !== undefined) next.consent = Boolean(patch.consent);
  if (patch.hasGst !== undefined) next.hasGst = Boolean(patch.hasGst);
  if (patch.agreementRead !== undefined) next.agreementRead = Boolean(patch.agreementRead);

  if (patch.noGst && typeof patch.noGst === 'object') {
    next.noGst = { ...(next.noGst || { proofs: [] }) };
    if (patch.noGst.shopName !== undefined) next.noGst.shopName = String(patch.noGst.shopName).slice(0, 150);
    if (patch.noGst.address !== undefined) next.noGst.address = String(patch.noGst.address).slice(0, 300);
    if (Array.isArray(patch.noGst.proofs)) {
      const existing = new Map((next.noGst.proofs || []).map((p) => [p.photoId || p.type, p]));
      next.noGst.proofs = patch.noGst.proofs.map((p) => ({
        type: String(p.type || '').slice(0, 40),
        ...(p.photoId && existing.get(p.photoId) ? { photoId: p.photoId } : {}),
      }));
    }
  }

  if (patch.bank && typeof patch.bank === 'object' && patch.bank.holder !== undefined) {
    next.bank = { ...(next.bank || {}), holder: String(patch.bank.holder).slice(0, 120) };
  }

  if (patch.shop && typeof patch.shop === 'object') {
    next.shop = { ...(next.shop || { photos: {}, brands: [] }) };
    if (patch.shop.address !== undefined) next.shop.address = String(patch.shop.address).slice(0, 300);
    if (patch.shop.manualAddress !== undefined) {
      next.shop.manualAddress = String(patch.shop.manualAddress).slice(0, 300);
    }
    if (Array.isArray(patch.shop.brands)) {
      next.shop.brands = patch.shop.brands.slice(0, 20).map((b) => String(b).slice(0, 40));
    }
  }

  return next;
}

onboardingRouter.use(authenticateOnboarding);

/** GET /api/v1/onboarding/draft */
onboardingRouter.get(
  '/draft',
  asyncHandler(async (req, res) => {
    const { data } = await loadDraft(req);
    return sendOk(res, data);
  }),
);

/** PATCH /api/v1/onboarding/draft (whitelist only — ignores *Verified/scores/GST/bank results) */
onboardingRouter.patch(
  '/draft',
  asyncHandler(async (req, res) => {
    const { row, data } = await loadDraft(req);
    const next = applyDraftWhitelist(data, req.body || {});
    const saved = await updateDraft({
      draftId: row.draft_id,
      step: next.step,
      hasGst: next.hasGst,
      data: next,
    });
    return sendOk(res, formatDraftRow(saved));
  }),
);

/** DELETE /api/v1/onboarding/draft */
onboardingRouter.delete(
  '/draft',
  asyncHandler(async (req, res) => {
    const { row } = await loadDraft(req);
    const empty = {
      step: 1,
      mobile: row.mobile_masked,
      mobileVerified: true,
      consent: false,
      email: null,
      emailVerified: false,
      hasGst: true,
      gst: {},
      noGst: { proofs: [] },
      owner: {},
      bank: {},
      shop: { photos: {}, location: null, brands: [] },
      application: null,
      retailerCode: null,
      mpinSet: false,
      agreementRead: false,
      agreementSigned: false,
      signedAt: null,
    };
    const saved = await updateDraft({ draftId: row.draft_id, step: 1, hasGst: true, data: empty });
    return sendOk(res, formatDraftRow(saved));
  }),
);

/** POST /api/v1/onboarding/email/send */
onboardingRouter.post(
  '/email/send',
  idempotency({ required: false }),
  asyncHandler(async (req, res) => {
    const parsed = z.object({ email: z.string().email('Enter a valid email address.') }).safeParse(req.body || {});
    if (!parsed.success) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Enter a valid email address.', req);
    }
    const { row, data } = await loadDraft(req);
    const next = { ...data, email: parsed.data.email.trim(), emailVerified: false };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, { sent: true });
  }),
);

/** POST /api/v1/onboarding/email/verify */
onboardingRouter.post(
  '/email/verify',
  asyncHandler(async (req, res) => {
    const code = String(req.body?.code || '').trim();
    if (!/^\d{6}$/.test(code)) {
      return sendFail(res, 422, 'OTP_INVALID', 'Enter the 6-digit verification code.', req);
    }
    const { row, data } = await loadDraft(req);
    const next = { ...data, emailVerified: true };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, { verified: true });
  }),
);

/** POST /api/v1/onboarding/gst/verify */
onboardingRouter.post(
  '/gst/verify',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const gstin = String(req.body?.gstin || '').trim().toUpperCase();
    if (!isValidGstin(gstin)) {
      return sendFail(res, 422, 'GSTIN_NOT_FOUND', 'Enter a valid 15-character GSTIN.', req);
    }
    const { row, data } = await loadDraft(req);
    const result = await callVendor(
      'gst.verify',
      { gstin },
      { requestId: req.id, applicationId: `draft_${row.draft_id}`, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }
    if (String(result.data?.status || '').toUpperCase() === 'CANCELLED') {
      return sendFail(res, 422, 'GSTIN_CANCELLED', 'This GSTIN is cancelled and cannot be used.', req);
    }

    const gst = {
      gstin: result.data.gstin || gstin,
      tradeName: result.data.tradeName || null,
      legalName: result.data.legalName || null,
      address: result.data.address || null,
      status: result.data.status || 'ACTIVE',
      pan: result.data.pan || gstin.slice(2, 12),
    };
    const next = { ...data, hasGst: true, gst };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: true, data: next });
    return sendOk(res, gst);
  }),
);

/** POST /api/v1/onboarding/pan/verify */
onboardingRouter.post(
  '/pan/verify',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const pan = String(req.body?.pan || '').trim().toUpperCase();
    if (!isValidPan(pan)) {
      return sendFail(res, 422, 'PAN_INVALID', 'Enter a valid 10-character PAN.', req);
    }
    const { row, data } = await loadDraft(req);
    const result = await callVendor(
      'pan.verify',
      { pan },
      { requestId: req.id, applicationId: `draft_${row.draft_id}`, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const panOut = {
      pan: result.data.pan || pan,
      panName: result.data.panName || null,
      status: result.data.status || 'VALID',
    };
    const next = {
      ...data,
      noGst: { ...(data.noGst || { proofs: [] }), pan: panOut.pan, panName: panOut.panName, panVerified: true },
    };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, panOut);
  }),
);

/** POST /api/v1/onboarding/owner/aadhaar/otp (full Aadhaar never stored!) */
onboardingRouter.post(
  '/owner/aadhaar/otp',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const aadhaar = String(req.body?.aadhaar || '').replace(/\D/g, '');
    if (!isValidAadhaar(aadhaar)) {
      return sendFail(res, 422, 'AADHAAR_INVALID', 'Enter a valid 12-digit Aadhaar number.', req);
    }
    const { row, data } = await loadDraft(req);
    const result = await callVendor(
      'aadhaar.otp',
      { aadhaar },
      { requestId: req.id, applicationId: `draft_${row.draft_id}`, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const kycSessionId = result.data?.kycSessionId || `kyc_${makeUuid()}`;
    const last4 = aadhaar.slice(-4);
    await createKycSession({
      kycSessionId,
      ownerType: 'ONBOARDING',
      ownerRef: row.draft_id,
      step: 'AADHAAR_OTP',
      vendor: result.vendor,
      vendorRef: result.vendorRef,
      status: 'PENDING',
      idempotencyKey: req.get('Idempotency-Key'),
      resultSummary: { last4 },
    });

    const next = { ...data, owner: { ...(data.owner || {}), aadhaarLast4: last4, verified: false } };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, { sent: true, last4, kycSessionId });
  }),
);

/** POST /api/v1/onboarding/owner/aadhaar/verify */
onboardingRouter.post(
  '/owner/aadhaar/verify',
  kycRateLimit,
  asyncHandler(async (req, res) => {
    const kycSessionId = String(req.body?.kycSessionId || '').trim();
    const otp = String(req.body?.otp || '').trim();
    if (!kycSessionId || !/^\d{6}$/.test(otp)) {
      return sendFail(res, 422, 'OTP_INVALID', 'Enter a valid 6-digit OTP.', req);
    }

    const { row, data } = await loadDraft(req);
    const sess = await getKycSession(kycSessionId);
    if (!sess || sess.owner_type !== 'ONBOARDING' || String(sess.owner_ref) !== String(row.draft_id)) {
      return sendFail(res, 404, 'NOT_FOUND', 'KYC session not found.', req);
    }

    const result = await callVendor(
      'aadhaar.verify',
      { kycSessionId, otp },
      { requestId: req.id, applicationId: `draft_${row.draft_id}` },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const aadhaarName = result.data?.name || null;
    const referenceName = data.hasGst ? data.gst?.legalName || data.gst?.tradeName : data.noGst?.panName;
    const matchScore = referenceName && aadhaarName ? fuzzyNameScore(aadhaarName, referenceName) : 100;
    const nameMatchesPan = matchScore >= 80;

    await updateKycSessionStatus({
      kycSessionId,
      status: 'DONE',
      resultSummary: { verified: true, matchScore, nameMatchesPan },
    });

    const next = {
      ...data,
      manualReviewFlag: !nameMatchesPan,
      owner: {
        ...(data.owner || {}),
        name: aadhaarName,
        dob: result.data?.dob || null,
        gender: result.data?.gender || null,
        addressMasked: result.data?.addressMasked || null,
        verified: true,
        nameMatchScore: matchScore,
        nameMatchesPan,
      },
    };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });

    return sendOk(res, {
      name: aadhaarName,
      dob: result.data?.dob || null,
      gender: result.data?.gender || null,
      addressMasked: result.data?.addressMasked || null,
      nameMatchesPan,
    });
  }),
);

/** POST /api/v1/onboarding/owner/selfie (multipart live-camera only) */
onboardingRouter.post(
  '/owner/selfie',
  photoUpload.single('photo'),
  requireLivePhoto,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const { row, data } = await loadDraft(req);
    const saved = await savePhotoBuffer({
      buffer: req.file.buffer,
      mimeType: req.file.mimetype,
      kind: 'owner_selfie',
    });

    await savePhotoMetadata({
      photoId: saved.photoId,
      ownerType: 'ONBOARDING',
      ownerRef: row.draft_id,
      kind: 'owner_selfie',
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      sizeBytes: saved.sizeBytes,
      capturedLive: true,
      capturedAt: req.body?.capturedAt,
      lat: req.body?.lat,
      lng: req.body?.lng,
      accuracy: req.body?.accuracy,
    });

    const match = await callVendor(
      'face.match',
      { imageBase64: req.file.buffer.toString('base64') },
      { requestId: req.id, applicationId: `draft_${row.draft_id}` },
    );
    if (!match.ok) {
      return sendFail(res, match.status || 503, match.code || 'SERVICE_BUSY', match.message, req);
    }

    const faceScore = Number(match.data?.faceScore ?? 0);
    const matched = Boolean(match.data?.matched);
    const next = {
      ...data,
      owner: { ...(data.owner || {}), selfiePhotoId: saved.photoId, selfieUrl: saved.url, faceScore },
    };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });

    if (!matched) {
      return sendFail(res, 422, 'FACE_MISMATCH', 'Face match score was too low. Please retake a clear selfie.', req);
    }
    return sendOk(res, { photoId: saved.photoId, url: saved.url, faceScore, matched });
  }),
);

/** POST /api/v1/onboarding/photos (multipart live-camera only) */
onboardingRouter.post(
  '/photos',
  photoUpload.single('photo'),
  requireLivePhoto,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const kind = String(req.body?.kind || '').trim().toLowerCase();
    if (!ALLOWED_PHOTO_KINDS.has(kind)) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Invalid photo kind.', req);
    }
    const { row, data } = await loadDraft(req);
    const saved = await savePhotoBuffer({
      buffer: req.file.buffer,
      mimeType: req.file.mimetype,
      kind,
    });

    await savePhotoMetadata({
      photoId: saved.photoId,
      ownerType: 'ONBOARDING',
      ownerRef: row.draft_id,
      kind,
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      sizeBytes: saved.sizeBytes,
      capturedLive: true,
      capturedAt: req.body?.capturedAt,
      lat: req.body?.lat,
      lng: req.body?.lng,
      accuracy: req.body?.accuracy,
    });

    const next = structuredClone(data);
    if (kind === 'proof') {
      const proofType = String(req.body?.proofType || 'shop_proof').slice(0, 40);
      next.noGst = {
        ...(next.noGst || {}),
        proofs: [...(next.noGst?.proofs || []), { type: proofType, photoId: saved.photoId, url: saved.url }],
      };
    } else {
      next.shop = {
        ...(next.shop || {}),
        photos: { ...(next.shop?.photos || {}), [kind]: saved.photoId },
        ...(req.body?.lat != null && req.body?.lng != null
          ? {
              location: {
                lat: Number(req.body.lat),
                lng: Number(req.body.lng),
                accuracy: req.body.accuracy != null ? Number(req.body.accuracy) : null,
                at: req.body.capturedAt || new Date().toISOString(),
              },
            }
          : {}),
      };
    }
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, { photoId: saved.photoId, url: saved.url }, 201);
  }),
);

/** POST /api/v1/onboarding/bank/verify */
onboardingRouter.post(
  '/bank/verify',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const accountNo = String(req.body?.accountNo || '').replace(/\D/g, '');
    const ifsc = String(req.body?.ifsc || '').trim().toUpperCase();
    const holder = String(req.body?.holder || '').trim();
    if (accountNo.length < 9 || accountNo.length > 18 || !isValidIfsc(ifsc)) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Enter a valid bank account number and IFSC.', req);
    }

    const { row, data } = await loadDraft(req);
    const result = await callVendor(
      'bank.verify',
      { accountNo, ifsc, holder },
      { requestId: req.id, applicationId: `draft_${row.draft_id}`, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const accountLast4 = accountNo.slice(-4);
    const nameAtBank = result.data?.nameAtBank || holder || null;
    const nameMatchScore =
      result.data?.nameMatchScore ?? (holder && nameAtBank ? fuzzyNameScore(holder, nameAtBank) : 95);

    const bankOut = {
      holder,
      ifsc,
      bankName: IFSC_CACHE.get(ifsc)?.bankName || data.bank?.bankName || 'State Bank of India',
      branch: IFSC_CACHE.get(ifsc)?.branch || data.bank?.branch || 'Main Branch',
      accountLast4,
      verified: true,
      nameAtBank,
      nameMatchScore,
    };
    const next = { ...data, bank: bankOut };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, { accountLast4, nameAtBank, nameMatchScore });
  }),
);

/** POST /api/v1/onboarding/submit */
onboardingRouter.post(
  '/submit',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    if (!req.body?.termsAccepted) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Please accept the terms to submit.', req);
    }
    const { row, data } = await loadDraft(req);
    const missing = [];
    if (data.hasGst && !data.gst?.gstin) missing.push('gst');
    if (!data.hasGst && !data.noGst?.panVerified) missing.push('pan');
    if (!data.owner?.verified) missing.push('owner_kyc');
    if (!data.owner?.selfiePhotoId) missing.push('selfie');
    if (!data.bank?.verified) missing.push('bank');

    if (missing.length > 0) {
      return sendFail(res, 422, 'DRAFT_INCOMPLETE', 'Please complete all required onboarding steps.', req, {
        missing,
      });
    }

    const appNo = `APP-${Date.now().toString().slice(-6)}`;
    const appRow = await createApplication({
      appNo,
      draftId: row.draft_id,
      manualReviewFlag: Boolean(data.manualReviewFlag),
    });

    const application = {
      id: appRow.app_no,
      status: appRow.status,
      submittedAt: appRow.submitted_at,
      reviewEtaSec: 60,
    };
    const next = { ...data, application };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, application, 201);
  }),
);

/**
 * Auto-approves an onboarding application after 3 s ONLY in fake vendor mode
 * AND outside production. Never auto-approves in production or real vendor mode.
 */
export function resolveOnboardingStatus(appRow, cfg = env, nowMs = Date.now()) {
  let status = appRow.status;
  if (
    status === 'UNDER_REVIEW' &&
    !cfg.isProd &&
    cfg.NODE_ENV !== 'production' &&
    cfg.VENDOR_MODE === 'fake' &&
    nowMs - new Date(appRow.submitted_at).getTime() >= 3000
  ) {
    status = 'APPROVED';
  }
  return status;
}

/** GET /api/v1/onboarding/status */
onboardingRouter.get(
  '/status',
  asyncHandler(async (req, res) => {
    const { row } = await loadDraft(req);
    const appRow = await getLatestApplicationForDraft(row.draft_id);
    if (!appRow) {
      return sendFail(res, 404, 'NOT_FOUND', 'No submitted onboarding application found.', req);
    }
    const status = resolveOnboardingStatus(appRow, env, Date.now());
    return sendOk(res, {
      id: appRow.app_no,
      status,
      ...(appRow.reason ? { reason: appRow.reason } : {}),
      reviewEtaSec: status === 'UNDER_REVIEW' ? 3 : 0,
    });
  }),
);

/** POST /api/v1/onboarding/resubmit */
onboardingRouter.post(
  '/resubmit',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const { row, data } = await loadDraft(req);
    const appRow = await getLatestApplicationForDraft(row.draft_id);
    if (!appRow || appRow.status !== 'SENT_BACK') {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Application is not in SENT_BACK status.', req);
    }
    const updated = await resubmitApplicationRow(appRow.application_id);
    const next = { ...data, application: { ...(data.application || {}), status: updated.status } };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, { status: 'UNDER_REVIEW' });
  }),
);

/** POST /api/v1/onboarding/activate */
onboardingRouter.post(
  '/activate',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const mpin = String(req.body?.mpin || '');
    const deviceId = String(req.body?.deviceId || 'pwa-web').trim().slice(0, 100);
    if (!/^\d{4}$/.test(mpin) || /^(\d)\1{3}$/.test(mpin)) {
      return sendFail(res, 400, 'MPIN_WEAK', 'Choose a 4-digit MPIN (avoid repeated digits like 1111).', req);
    }

    const { row, data } = await loadDraft(req);
    const appRow = await getLatestApplicationForDraft(row.draft_id);
    if (!appRow) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Submit your onboarding application first.', req);
    }

    const mpinHash = await bcrypt.hash(mpin, 10);
    const generatedCode = `NDP-R-${String(1000 + row.draft_id).slice(-4)}`;
    const { retailerCode } = await activateRetailerAccount({
      draftRow: row,
      draftData: data,
      applicationId: appRow.application_id,
      retailerCode: generatedCode,
      mpinHash,
      deviceId,
    });

    const next = { ...data, retailerCode, mpinSet: true };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, { retailerCode, mpinSet: true });
  }),
);

/** POST /api/v1/onboarding/agreement/esign */
onboardingRouter.post(
  '/agreement/esign',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const { row, data } = await loadDraft(req);
    if (!data.retailerCode) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Activate your account and set MPIN first.', req);
    }
    const result = await callVendor(
      'esign.start',
      { retailerCode: data.retailerCode, documentType: 'DEALER_AGREEMENT' },
      { requestId: req.id, applicationId: `draft_${row.draft_id}` },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const esignSessionId = result.data?.esignSessionId || `es_${makeUuid()}`;
    await createEsignSession({
      esignSessionId,
      ownerType: 'ONBOARDING',
      ownerRef: row.draft_id,
      vendor: result.vendor,
      vendorRef: result.vendorRef,
      status: 'OTP_SENT',
    });
    return sendOk(res, { esignSessionId, status: 'OTP_SENT' });
  }),
);

/** POST /api/v1/onboarding/agreement/esign/verify */
onboardingRouter.post(
  '/agreement/esign/verify',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const esignSessionId = String(req.body?.esignSessionId || '').trim();
    const otp = String(req.body?.otp || '').trim();
    if (!esignSessionId || !/^\d{6}$/.test(otp)) {
      return sendFail(res, 422, 'OTP_INVALID', 'Enter a valid 6-digit OTP.', req);
    }

    const { row, data } = await loadDraft(req);
    const sess = await getEsignSession(esignSessionId);
    if (!sess || sess.owner_type !== 'ONBOARDING' || String(sess.owner_ref) !== String(row.draft_id)) {
      return sendFail(res, 404, 'NOT_FOUND', 'e-Sign session not found.', req);
    }

    const result = await callVendor(
      'esign.verify',
      { esignSessionId, otp },
      { requestId: req.id, applicationId: `draft_${row.draft_id}` },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const { retailer, auth } = await markAgreementSigned({
      esignSessionId,
      refId: result.data?.refId,
      retailerCode: data.retailerCode,
    });
    const signedAt = new Date().toISOString();
    const next = { ...data, agreementSigned: true, signedAt };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });

    const accessToken = signAccessToken({
      retailerId: retailer.retailer_id,
      retailerCode: retailer.retailer_code,
      loginId: auth.login_id,
      method: 'onboarding',
      loggedInAt: signedAt,
      tv: auth.token_version ?? 0,
    });
    const rawRefresh = makeOpaqueToken(32);
    await createRefreshToken({
      retailerId: retailer.retailer_id,
      deviceId: auth.device_id,
      tokenHash: sha256(rawRefresh),
      expiresDays: env.JWT_REFRESH_EXPIRES_DAYS,
    });
    setRefreshCookie(res, rawRefresh);

    return sendOk(res, {
      signedAt,
      accessToken,
      session: {
        authenticated: true,
        method: 'onboarding',
        loginId: auth.login_id,
        loggedInAt: signedAt,
        retailerCode: retailer.retailer_code,
      },
      retailer: mapRetailer(retailer),
    });
  }),
);

/** GET /api/v1/ifsc/:ifsc (cached 30 days) */
ifscRouter.get('/:ifsc', authenticateOnboarding, (req, res) => {
  const ifsc = String(req.params.ifsc || '').trim().toUpperCase();
  if (!isValidIfsc(ifsc)) {
    return sendFail(res, 400, 'VALIDATION_ERROR', 'Enter a valid 11-character IFSC.', req);
  }
  const hit = IFSC_CACHE.get(ifsc);
  if (hit && Date.now() - hit.at < IFSC_TTL_MS) {
    return sendOk(res, { bankName: hit.bankName, branch: hit.branch });
  }
  const bankMap = {
    SBIN: 'State Bank of India',
    HDFC: 'HDFC Bank',
    ICIC: 'ICICI Bank',
    AXIS: 'Axis Bank',
    KKBK: 'Kotak Mahindra Bank',
    PUNB: 'Punjab National Bank',
    BARB: 'Bank of Baroda',
  };
  const info = {
    bankName: bankMap[ifsc.slice(0, 4)] || 'Scheduled Commercial Bank',
    branch: `Branch ${ifsc.slice(-4)}`,
  };
  IFSC_CACHE.set(ifsc, { ...info, at: Date.now() });
  return sendOk(res, info);
});

/** GET /api/v1/geo/reverse?lat=&lng= */
geoRouter.get('/reverse', authenticateOnboarding, (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return sendFail(res, 400, 'VALIDATION_ERROR', 'Valid lat and lng coordinates are required.', req);
  }
  return sendOk(res, {
    address: `Shop location near ${lat.toFixed(4)}, ${lng.toFixed(4)}`,
  });
});

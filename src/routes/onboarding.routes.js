import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { env } from '../config/env.js';
import { callVendor } from '../integrations/gateway.js';
import { getServiceMode } from '../integrations/modes.js';
import { authenticateOnboarding, signAccessToken } from '../middleware/auth.js';
import { idempotency } from '../middleware/idempotency.js';
import { kycRateLimit, kycStatusLimit } from '../middleware/rateLimit.js';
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
  getLatestDoneKycSession,
  getLatestKycSession,
  getLatestApplicationForDraft,
  getOrCreateDraft,
  markAgreementSigned,
  resubmitApplicationRow,
  savePhotoMetadata,
  updateDraft,
  updateKycSessionStatus,
} from '../repositories/onboardingRepo.js';
import { checkSelfie, isAllowedRedirect, saveKycPhoto } from '../services/kycService.js';
import { logger } from '../config/logger.js';
import { dealerAgreementPdf, saveSignedAgreement, SIGN_BOX } from '../services/dealerAgreement.js';
import { savePhotoBuffer } from '../services/photoStore.js';
import { setRefreshCookie } from '../utils/cookies.js';
import { makeOpaqueToken, makeUuid, sha256 } from '../utils/crypto.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import { mapRetailer, safeJsonParse } from '../utils/format.js';
import {
  fuzzyNameScore,
  hasValidGstinChecksum,
  isAdult,
  isValidAadhaar,
  isValidGstin,
  isValidIfsc,
  isValidPan,
  isValidShopActNo,
  isValidUdyam,
  parseDob,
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

/** Accepts a shop location only when it is a real position within 200 m (Naveen, 30 Dec 2026; was 50 m). */
const MAX_LOCATION_ACCURACY_M = 200;
function readShopLocation(loc) {
  if (!loc || [loc.lat, loc.lng, loc.accuracy].some((v) => v === null || v === undefined || v === '')) return null;
  const [lat, lng, accuracy] = [Number(loc.lat), Number(loc.lng), Number(loc.accuracy)];
  if (![lat, lng, accuracy].every(Number.isFinite)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || accuracy < 0 || accuracy > MAX_LOCATION_ACCURACY_M) return null;
  return { lat, lng, accuracy, at: new Date().toISOString() };
}

/** Business documents that can be fetched by number. proofType is the name used in the app. */
export const BUSINESS_DOCS = {
  UDYAM: { proofType: 'Udyam / MSME registration', isValid: isValidUdyam, hint: 'Enter the Udyam number like UDYAM-GJ-01-0012345.' },
  SHOP_ACT: { proofType: 'Gumasta / Shop Act licence', isValid: isValidShopActNo, hint: 'Enter the registration number as on the certificate.' },
};

/** True only when the business was found through the owner's own PAN. A typed number proves nothing about the owner. */
export function isBusinessLinked(data) {
  const { business, pan } = data.noGst || {};
  return Boolean(business?.verified && !business.practice && business.panMatched && business.checkedPan === pan);
}

/** Steps that are still open, with the words shown to the retailer. The app checks too, but this is the real gate. */
export function findMissing(data) {
  const missing = [];
  const need = (ok, key, label) => { if (!ok) missing.push({ key, label }); };
  const shop = data.shop || {};
  const proofs = (data.noGst?.proofs || []).filter((p) => p.type && p.photoId);

  need(data.email && data.emailVerified, 'email', 'email');
  if (data.hasGst) {
    need(data.gst?.gstin && data.gst?.status === 'ACTIVE', 'gst', 'GST verification');
  } else {
    // A PAN still waiting for its check may be submitted, but only to manual review
    need(data.noGst?.pan && (data.noGst.panVerified || data.noGst.panPending), 'pan', 'PAN verification');
    need(proofs.length >= 1, 'proofs', 'one business document');
  }
  need(data.owner?.verified, 'owner_kyc', 'owner KYC');
  need(data.owner?.selfiePhotoId, 'selfie', 'owner selfie');
  need(data.bank?.verified, 'bank', 'bank account');
  need(['board', 'front', 'inside'].every((k) => shop.photos?.[k]), 'shop_photos', 'shop photos');
  need(
    readShopLocation(shop.location) || (shop.manualAddress === true && String(shop.address || '').trim().length >= 10),
    'shop_location',
    'shop location or address',
  );
  need((shop.brands || []).length > 0, 'brands', 'brands you sell');
  return missing;
}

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
    // Once fetched from the government record, the shop name and address cannot be typed over
    const locked = Boolean(next.noGst.business?.verified);
    if (!locked && patch.noGst.shopName !== undefined) next.noGst.shopName = String(patch.noGst.shopName).slice(0, 150);
    if (!locked && patch.noGst.address !== undefined) next.noGst.address = String(patch.noGst.address).slice(0, 300);
    if (Array.isArray(patch.noGst.proofs)) {
      const existing = new Map((next.noGst.proofs || []).map((p) => [p.photoId || p.type, p]));
      next.noGst.proofs = patch.noGst.proofs.map((p) => ({
        type: String(p.type || '').slice(0, 40),
        ...(p.photoId && existing.get(p.photoId) ? { photoId: p.photoId } : {}),
      }));
      // The fetched details belong to one document; without it they no longer count
      const doc = BUSINESS_DOCS[next.noGst.business?.docType];
      if (doc && !next.noGst.proofs.some((p) => p.type === doc.proofType)) {
        const { business, shopName, address, ...rest } = next.noGst;
        next.noGst = rest;
      }
    }
  }

  if (patch.bank && typeof patch.bank === 'object' && patch.bank.holder !== undefined) {
    next.bank = { ...(next.bank || {}), holder: String(patch.bank.holder).slice(0, 120) };
  }

  if (patch.shop && typeof patch.shop === 'object') {
    next.shop = { ...(next.shop || { photos: {}, brands: [] }) };
    if (patch.shop.address !== undefined) next.shop.address = String(patch.shop.address).slice(0, 300);
    if (patch.shop.manualAddress !== undefined) {
      next.shop.manualAddress = patch.shop.manualAddress === true || patch.shop.manualAddress === 'true';
    }
    const location = readShopLocation(patch.shop.location);
    if (location) next.shop.location = location;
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
    // Real calls cost money, so a typing mistake is caught here first
    if (getServiceMode('gst.verify') === 'real' && !hasValidGstinChecksum(gstin)) {
      return sendFail(res, 422, 'GSTIN_NOT_FOUND', 'This GSTIN has a typing mistake. Check it and try again.', req);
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
    const gstStatus = String(result.data?.status || '').toUpperCase();
    if (gstStatus === 'CANCELLED') {
      return sendFail(res, 422, 'GSTIN_CANCELLED', 'This GSTIN is cancelled and cannot be used.', req);
    }
    if (gstStatus !== 'ACTIVE') {
      return sendFail(res, 422, 'GSTIN_CANCELLED', 'This GSTIN is not active and cannot be used.', req);
    }

    const gst = {
      gstin: result.data.gstin || gstin,
      tradeName: result.data.tradeName || null,
      legalName: result.data.legalName || null,
      address: result.data.address || null,
      constitution: result.data.constitution || null,
      status: gstStatus,
      pan: result.data.pan || gstin.slice(2, 12),
    };
    const next = { ...forOwner(data, gst.pan), hasGst: true, gst };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: true, data: next });
    return sendOk(res, gst);
  }),
);

/** The PAN that came with this owner's finished DigiLocker KYC, when it is the PAN asked about. Only its hash is kept with the session. */
async function panInDigilocker({ row, data, pan }) {
  if (data.hasGst || !data.owner?.verified || !data.owner.kycReal) return null;
  const sess = await getLatestDoneKycSession({ ownerType: 'ONBOARDING', ownerRef: row.draft_id, step: 'DIGILOCKER' });
  const kept = safeJsonParse(sess?.result_summary_json, {}) || {};
  return kept.panHash && kept.panHash === sha256(pan) ? { panName: kept.panName || data.owner.name } : null;
}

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
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const dob = parseDob(req.body?.dob);
    if (dob && !isAdult(dob)) {
      return sendFail(res, 422, 'VALIDATION_ERROR', 'The shop owner must be 18 or older.', req);
    }
    const { row, data } = await loadDraft(req);
    // The PAN is corrected to the one in the owner's DigiLocker: that proves it, and the finished KYC stays
    const fromKyc = await panInDigilocker({ row, data, pan });
    if (fromKyc) {
      const nameMatchesPan = fuzzyNameScore(data.owner.name, fromKyc.panName) >= 80;
      await updateDraft({
        draftId: row.draft_id,
        step: data.step,
        hasGst: data.hasGst,
        data: {
          ...data,
          manualReviewFlag: !nameMatchesPan,
          owner: { ...data.owner, nameMatchesPan },
          noGst: { ...(data.noGst || { proofs: [] }), pan, panName: fromKyc.panName, panVerified: true, panPending: false, panFromOwner: true },
        },
      });
      return sendOk(res, { pan, panName: fromKyc.panName, status: 'VALID', ownerKept: true });
    }
    // The owner's own DigiLocker details are used when we already have them, so nothing is typed
    const known = !name && data.owner?.verified && data.owner?.kycReal ? data.owner : null;
    const details = known ? { name: known.name, dob: known.dob } : { ...(name ? { name } : {}), ...(dob ? { dob } : {}) };
    const result = await callVendor(
      'pan.verify',
      { pan, ...details },
      { requestId: req.id, applicationId: `draft_${row.draft_id}`, idempotencyKey: req.get('Idempotency-Key') },
    );
    const mustWait = result.code === 'PAN_DETAILS_REQUIRED' || (known && result.code === 'PAN_DETAILS_MISMATCH');
    if (!result.ok && mustWait) {
      // This kind of PAN check needs name and date of birth. They come from the owner's Aadhaar step.
      const waiting = { ...(data.noGst || { proofs: [] }), pan, panName: null, panVerified: false, panPending: true };
      await updateDraft({ draftId: row.draft_id, step: data.step, hasGst: data.hasGst, data: { ...forOwner(data, pan), noGst: waiting } });
      return sendOk(res, { pan, panName: null, status: 'PENDING' });
    }
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const panOut = {
      pan: result.data.pan || pan,
      panName: result.data.panName || null,
      status: result.data.status || 'VALID',
    };
    const next = {
      ...forOwner(data, panOut.pan),
      noGst: { ...(data.noGst || { proofs: [] }), pan: panOut.pan, panName: panOut.panName, panVerified: true, panPending: false, panFromOwner: Boolean(known) },
    };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, panOut);
  }),
);

/** GET /api/v1/onboarding/kyc-options: which owner KYC screen the app shows, and whether Udyam is found by PAN */
onboardingRouter.get('/kyc-options', (_req, res) =>
  sendOk(res, {
    ownerKyc: getServiceMode('digilocker.start') === 'real' ? 'DIGILOCKER' : 'AADHAAR_OTP',
    udyamByPan: getServiceMode('business.verify') === 'real' && Boolean(env.GRIDLINES_UDYAM_PAN_PATH),
  }),
);

/** POST /api/v1/onboarding/owner/reset: the owner's Aadhaar and selfie are done again */
onboardingRouter.post(
  '/owner/reset',
  asyncHandler(async (req, res) => {
    const { row, data } = await loadDraft(req);
    if (data.application) return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'This application is already submitted.', req);
    // A PAN proved by the old Aadhaar has to be proved again
    const noGst = data.noGst?.panFromOwner
      ? { ...data.noGst, panName: null, panVerified: false, panPending: true, panFromOwner: false }
      : data.noGst;
    const next = { ...data, owner: {}, noGst };
    const saved = await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    return sendOk(res, formatDraftRow(saved));
  }),
);

/** Another PAN or GSTIN means another owner: the old owner KYC and bank account must not be reused. */
function forOwner(data, pan) {
  const before = data.hasGst ? data.gst?.pan : data.noGst?.pan;
  return before && before !== pan ? { ...data, owner: {}, bank: {}, manualReviewFlag: false } : data;
}

/**
 * POST /api/v1/onboarding/business/verify: shop name and address from the Udyam or Shop Act record.
 * Udyam needs no number: the verified PAN is used. More than one registration -> { choose: [numbers] }.
 */
onboardingRouter.post(
  '/business/verify',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const docType = String(req.body?.docType || '');
    const doc = Object.hasOwn(BUSINESS_DOCS, docType) ? BUSINESS_DOCS[docType] : null;
    if (!doc) return sendFail(res, 400, 'VALIDATION_ERROR', 'Choose Udyam or Shop Act.', req);
    const number = String(req.body?.number || '').trim().toUpperCase();
    const byPan = docType === 'UDYAM' && !number;
    if (!byPan && !doc.isValid(number)) return sendFail(res, 422, 'BUSINESS_NUMBER_INVALID', doc.hint, req);
    const state = String(req.body?.state || '').trim().slice(0, 60);
    if (docType === 'SHOP_ACT' && !/^[A-Za-z][A-Za-z &]{2,59}$/.test(state)) {
      return sendFail(res, 422, 'VALIDATION_ERROR', 'Choose the state that gave the certificate.', req);
    }

    const { row, data } = await loadDraft(req);
    if (!data.noGst?.pan) return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Verify the owner PAN first.', req);
    const meta = { requestId: req.id, applicationId: `draft_${row.draft_id}`, idempotencyKey: req.get('Idempotency-Key') };
    const known = data.noGst.udyamByPan;
    const panNumbers = known?.pan === data.noGst.pan ? known.numbers : [];
    const ask = byPan ? { docType, pan: data.noGst.pan } : { docType, number, ...(docType === 'SHOP_ACT' ? { state } : {}) };
    const real = getServiceMode('business.verify') === 'real';
    if (real && docType === 'SHOP_ACT' && !env.GRIDLINES_SHOP_PATH) {
      return sendFail(res, 503, 'SERVICE_BUSY', 'Shop Act details cannot be fetched yet.', req);
    }
    // Digio finds Udyam by number only; the PAN lookup and Shop Act are at Gridlines
    const numberVendor = real && !env.GRIDLINES_UDYAM_PATH ? 'digio' : undefined;
    let result = await callVendor('business.verify', ask, { ...meta, vendor: byPan || docType === 'SHOP_ACT' ? 'gridlines' : numberVendor });
    let udyamByPan = known;
    if (result.ok && result.data.numbers) {
      const { numbers } = result.data;
      udyamByPan = { pan: data.noGst.pan, numbers };
      if (numbers.length > 1) {
        await updateDraft({ draftId: row.draft_id, step: data.step, hasGst: data.hasGst, data: { ...data, noGst: { ...data.noGst, udyamByPan } } });
        return sendOk(res, { choose: numbers });
      }
      result = await callVendor('business.verify', { docType, number: numbers[0] }, { ...meta, vendor: numberVendor });
    }
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }
    const { name, address } = result.data;
    if (!name) return sendFail(res, 503, 'SERVICE_BUSY', 'Shop details could not be read. Please try again.', req);

    const business = {
      docType,
      number: result.data.number || number,
      name: String(name).slice(0, 150),
      address: address ? String(address).slice(0, 300) : null,
      panMatched: byPan || (docType === 'UDYAM' && panNumbers.includes(number)),
      checkedPan: data.noGst.pan,
      verified: true,
      // Practice data must never look like a real record
      practice: getServiceMode('business.verify') !== 'real',
    };
    const next = { ...data, noGst: { ...data.noGst, udyamByPan, business, shopName: business.name, address: business.address || '' } };
    await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
    const { checkedPan, panMatched, ...shown } = business;
    return sendOk(res, shown);
  }),
);

/**
 * Finishes a waiting PAN check with the name and date of birth from the owner's own Aadhaar.
 * Practice (fake) Aadhaar details are never used for this. Returns the new noGst part and a message, if any.
 */
async function finishPanCheck({ row, data, kyc, kycReal, requestId }) {
  const noGst = data.noGst || {};
  const samePan = data.hasGst ? data.gst?.pan : noGst.pan;
  if (kycReal && kyc?.pan && samePan) {
    // The PAN came from the owner's DigiLocker, issued by the Income Tax Department
    if (kyc.pan !== samePan) {
      return {
        noGst,
        panIssue: data.hasGst
          ? 'The PAN in DigiLocker is different from the PAN of this GSTIN. Our team will check it.'
          : 'The PAN in DigiLocker is different from the PAN entered. Go back and enter the correct PAN.',
        panBlocks: !data.hasGst,
      };
    }
    if (!data.hasGst && !noGst.panVerified) {
      return { noGst: { ...noGst, panName: kyc.panName || kyc.name, panVerified: true, panPending: false, panFromOwner: true } };
    }
    return { noGst };
  }
  if (data.hasGst || !noGst.panPending || !noGst.pan || !kycReal || !kyc?.name || !kyc?.dob) return { noGst };
  const result = await callVendor(
    'pan.verify',
    { pan: noGst.pan, name: kyc.name, dob: kyc.dob },
    { requestId, applicationId: `draft_${row.draft_id}` },
  );
  if (result.ok) {
    return { noGst: { ...noGst, panName: result.data.panName || kyc.name, panVerified: true, panPending: false, panFromOwner: true } };
  }
  if (result.code === 'PAN_NOT_FOUND') {
    return {
      noGst: { ...noGst, pan: '', panName: null, panVerified: false, panPending: false },
      panIssue: 'The PAN entered is not valid. Go back and enter the correct PAN.',
      panBlocks: true,
    };
  }
  // Different spelling or a busy service: stays waiting, so a person checks it before approval
  return { noGst };
}

/** Saves the owner's verified Aadhaar details in the draft and returns what the app may show. */
async function saveOwnerKyc({ row, data: before, kycSessionId, kyc, kycPhotoId = null, kycReal, requestId }) {
  const { noGst, panIssue, panBlocks } = await finishPanCheck({ row, data: before, kyc, kycReal, requestId });
  const data = { ...before, noGst };
  const panWaiting = !data.hasGst && !data.noGst?.panVerified;
  const aadhaarName = kyc?.name || null;
  const referenceName = data.hasGst ? data.gst?.legalName || data.gst?.tradeName : data.noGst?.panName;
  const matchScore = referenceName && aadhaarName ? fuzzyNameScore(aadhaarName, referenceName) : 100;
  const nameMatchesPan = matchScore >= 80 && !panWaiting && !panIssue;
  const shown = {
    name: aadhaarName,
    dob: kyc?.dob || null,
    gender: kyc?.gender || null,
    addressMasked: kyc?.addressMasked || null,
    nameMatchesPan,
    ...(kyc?.last4 ? { last4: kyc.last4 } : {}),
    practice: !kycReal,
    ...(panIssue ? { panIssue, panBlocks: Boolean(panBlocks) } : {}),
  };
  const { last4, panIssue: _issue, panBlocks: _blocks, ...stored } = shown;

  const next = {
    ...data,
    manualReviewFlag: !nameMatchesPan,
    owner: {
      ...(data.owner || {}),
      ...stored,
      kycReal: Boolean(kycReal),
      ...(kyc?.last4 ? { aadhaarLast4: kyc.last4 } : {}),
      verified: true,
      nameMatchScore: matchScore,
    },
  };
  await updateDraft({ draftId: row.draft_id, step: next.step, hasGst: next.hasGst, data: next });
  await updateKycSessionStatus({
    kycSessionId,
    status: 'DONE',
    resultSummary: {
      verified: true,
      matchScore,
      nameMatchesPan,
      ...(kycPhotoId ? { kycPhotoId } : {}),
      ...(kycReal && kyc?.pan ? { panHash: sha256(kyc.pan), panName: kyc.panName || kyc.name } : {}),
    },
  });
  return shown;
}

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

    return sendOk(res, await saveOwnerKyc({
      row, data, kycSessionId, kyc: result.data, kycReal: getServiceMode('aadhaar.verify') === 'real', requestId: req.id,
    }));
  }),
);

/** What the app shows for an owner whose KYC is already saved. */
function savedOwner(data) {
  const { name, dob, gender, addressMasked, nameMatchesPan } = data.owner;
  return { status: 'DONE', name, dob, gender, addressMasked, nameMatchesPan, last4: data.owner.aadhaarLast4 || null };
}

/** Asks the vendor for one DigiLocker session and saves the owner when it is finished: { failed } | { saved } | {} while it is open. */
async function readDigilockerResult({ row, data, sess, requestId }) {
  const kycSessionId = sess.kyc_session_id;
  const result = await callVendor(
    'digilocker.status',
    { kycSessionId },
    { requestId, applicationId: `draft_${row.draft_id}`, vendor: sess.vendor || undefined },
  );
  if (!result.ok) return { failed: result };
  if (result.data?.status !== 'DONE') return {};
  const kycPhotoId = await saveKycPhoto({
    photoBase64: result.data.photoBase64,
    ownerType: 'ONBOARDING',
    ownerRef: row.draft_id,
    requestId,
  });
  const saved = await saveOwnerKyc({
    row, data, kycSessionId, kyc: result.data, kycPhotoId, kycReal: getServiceMode('digilocker.status') === 'real', requestId,
  });
  return { saved };
}

const RESUME_MS = 30 * 60 * 1000;

/**
 * The owner taps the button again although DigiLocker was finished, for example when the answer came late or was lost on the way.
 * Then that result is used, so Aadhaar, OTP and PIN are not asked twice. Any doubt returns null and a new session starts.
 */
async function resumeDigilocker({ row, data, requestId }) {
  const sess = await getLatestKycSession({ ownerType: 'ONBOARDING', ownerRef: row.draft_id, step: 'DIGILOCKER' });
  if (!sess) return null;
  if (sess.status === 'DONE') return data.owner?.verified ? savedOwner(data) : null;
  if (sess.status !== 'PENDING' || Date.now() - new Date(sess.created_at).getTime() > RESUME_MS) return null;
  const { saved } = await readDigilockerResult({ row, data, sess, requestId });
  if (!saved) return null;
  logger.info({ msg: 'DigiLocker result found without asking the owner again', requestId });
  return { status: 'DONE', ...saved };
}

/** POST /api/v1/onboarding/owner/digilocker. canResume: the app understands an answer with status DONE and no page to open. */
onboardingRouter.post(
  '/owner/digilocker',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const { row, data } = await loadDraft(req);
    if (!isAllowedRedirect(req.body?.redirectUrl, { host: req.get('host') })) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'The return page is not allowed.', req);
    }
    if (req.body?.canResume === true) {
      const resumed = await resumeDigilocker({ row, data, requestId: req.id });
      if (resumed) return sendOk(res, resumed);
    }
    const result = await callVendor(
      'digilocker.start',
      { redirectUrl: req.body?.redirectUrl, identifier: data.emailVerified ? data.email : null },
      { requestId: req.id, applicationId: `draft_${row.draft_id}`, vendor: env.DIGILOCKER_VENDOR || undefined },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }
    const kycSessionId = result.data?.kycSessionId || `dl_${makeUuid()}`;
    await createKycSession({
      kycSessionId,
      ownerType: 'ONBOARDING',
      ownerRef: row.draft_id,
      step: 'DIGILOCKER',
      vendor: result.vendor,
      vendorRef: result.vendorRef,
      status: 'PENDING',
    });
    return sendOk(res, { kycSessionId, consentUrl: result.data?.consentUrl || null });
  }),
);

/** GET /api/v1/onboarding/owner/digilocker/:kycSessionId */
onboardingRouter.get(
  '/owner/digilocker/:kycSessionId',
  kycStatusLimit,
  asyncHandler(async (req, res) => {
    const { row, data } = await loadDraft(req);
    const kycSessionId = String(req.params.kycSessionId || '');
    const sess = await getKycSession(kycSessionId);
    if (
      !sess ||
      sess.owner_type !== 'ONBOARDING' ||
      sess.step !== 'DIGILOCKER' ||
      String(sess.owner_ref) !== String(row.draft_id)
    ) {
      return sendFail(res, 404, 'NOT_FOUND', 'KYC session not found.', req);
    }
    // The Aadhaar data can be read only once, so a finished session answers from what we saved
    if (sess.status === 'DONE' && safeJsonParse(sess.result_summary_json, {})?.verified && data.owner?.verified) {
      return sendOk(res, savedOwner(data));
    }

    const { failed: result, saved } = await readDigilockerResult({ row, data, sess, requestId: req.id });
    if (result) return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    return sendOk(res, saved ? { status: 'DONE', ...saved } : { status: 'PENDING' });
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

    const check = await checkSelfie({
      selfieBuffer: req.file.buffer,
      ownerType: 'ONBOARDING',
      ownerRef: row.draft_id,
      meta: { requestId: req.id, applicationId: `draft_${row.draft_id}` },
    });
    if (!check.ok) {
      return sendFail(res, check.status || 503, check.code || 'SERVICE_BUSY', check.message, req);
    }

    const { faceScore, matched } = check;
    const next = {
      ...data,
      // A photo that did not match must not count as the owner's selfie
      owner: {
        ...(data.owner || {}),
        selfiePhotoId: matched ? saved.photoId : null,
        selfieUrl: matched ? saved.url : null,
        faceScore: matched ? faceScore : null,
      },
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
        location: next.shop?.location || readShopLocation(req.body),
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
      { requestId: req.id, applicationId: `draft_${row.draft_id}`, idempotencyKey: req.get('Idempotency-Key'), vendor: env.BANK_VENDOR || 'gridlines' },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const accountLast4 = accountNo.slice(-4);
    const nameAtBank = result.data?.nameAtBank || null;
    if (!nameAtBank) {
      return sendFail(res, 503, 'SERVICE_BUSY', 'Bank check could not be completed. Please try again.', req);
    }
    const nameMatchScore =
      result.data?.nameMatchScore ?? fuzzyNameScore(holder, nameAtBank);

    const bankOut = {
      holder,
      ifsc,
      bankName: result.data?.bankName || IFSC_CACHE.get(ifsc)?.bankName || data.bank?.bankName || 'State Bank of India',
      branch: result.data?.branch || IFSC_CACHE.get(ifsc)?.branch || data.bank?.branch || 'Main Branch',
      accountLast4,
      verified: true,
      nameAtBank,
      nameMatchScore,
    };
    const next = {
      ...data,
      bank: bankOut,
      // Holder name far from the bank's name: a person checks it before approval
      manualReviewFlag: Boolean(data.manualReviewFlag) || nameMatchScore < 80,
    };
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
    const missing = findMissing(data);
    if (missing.length > 0) {
      return sendFail(res, 422, 'DRAFT_INCOMPLETE', `Please complete: ${missing.map((m) => m.label).join(', ')}.`, req, {
        missing: missing.map((m) => m.key),
      });
    }
    // The GSTIN or PAN may have changed after the owner's KYC, so the names are compared again here
    const businessName = data.hasGst ? data.gst?.legalName || data.gst?.tradeName : data.noGst?.panName;
    const namesDiffer = Boolean(businessName && data.owner?.name) && fuzzyNameScore(data.owner.name, businessName) < 80;
    const needsManualReview =
      Boolean(data.manualReviewFlag) || namesDiffer || (!data.hasGst && (!data.noGst?.panVerified || !isBusinessLinked(data))) || !readShopLocation(data.shop?.location);

    const appNo = `APP-${Date.now().toString().slice(-6)}`;
    const appRow = await createApplication({
      appNo,
      draftId: row.draft_id,
      manualReviewFlag: needsManualReview,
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

const realAgreement = () => getServiceMode('agreement.start') === 'real';

/** Practice signing is never allowed on the live server, whatever the settings say. */
function refusePracticeSign(req, res) {
  if (!env.isProd) return false;
  logger.error({ msg: 'Practice e-Sign refused in production. Set VENDOR_MODE_AGREEMENT=real', requestId: req.id });
  sendFail(res, 503, 'SERVICE_BUSY', 'e-Sign is not available right now. Please try again later.', req);
  return true;
}

/** Sends our PDF to Digio. The owner signs on Digio's page in the same window and comes back to redirectUrl. */
/** The owner's name and birth year from their real Aadhaar, or null in practice KYC. Digio compares the signer with them. */
export function agreementOwner(data) {
  const birthYear = String(data.owner?.dob || '').match(/(?:19|20)\d{2}/)?.[0];
  return data.owner?.kycReal && data.owner.name && birthYear ? { name: data.owner.name, birthYear } : null;
}

async function startRealAgreement({ req, res, row, data }) {
  const redirectUrl = req.body?.redirectUrl;
  if (!redirectUrl || !isAllowedRedirect(redirectUrl, { host: req.get('host') })) {
    return sendFail(res, 400, 'VALIDATION_ERROR', 'The return page is not allowed.', req);
  }
  if (!data.owner?.name) return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Complete the owner KYC first.', req);
  const owner = agreementOwner(data);
  if (!owner && env.isProd) return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Complete the owner KYC with DigiLocker first.', req);
  const pdf = await dealerAgreementPdf({ data });
  const result = await callVendor(
    'agreement.start',
    {
      identifier: data.emailVerified ? data.email : null,
      name: data.owner.name.replace(/[<>";=%!\\*+?]/g, ' ').trim().slice(0, 100),
      fileName: `Dealer-Agreement-${data.retailerCode}.pdf`,
      pdfBase64: pdf.toString('base64'),
      signPage: '1',
      signBox: SIGN_BOX,
      redirectUrl,
      ...(owner ? { owner } : {}),
    },
    { requestId: req.id, applicationId: `draft_${row.draft_id}` },
  );
  if (!result.ok) return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);

  const esignSessionId = `es_${makeUuid()}`;
  await createEsignSession({
    esignSessionId, ownerType: 'ONBOARDING', ownerRef: row.draft_id, vendor: result.vendor, vendorRef: result.vendorRef, status: 'PENDING',
  });
  return sendOk(res, { esignSessionId, status: 'PENDING', signUrl: result.data.signUrl });
}

/** Marks the agreement signed and logs the retailer in. */
async function finishAgreement({ req, res, row, data, esignSessionId, refId }) {
  const { retailer, auth } = await markAgreementSigned({ esignSessionId, refId, retailerCode: data.retailerCode });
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
    status: 'SIGNED',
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
}

/** GET /api/v1/onboarding/agreement/esign/:esignSessionId (real e-Sign only) */
onboardingRouter.get(
  '/agreement/esign/:esignSessionId',
  kycStatusLimit,
  asyncHandler(async (req, res) => {
    const { row, data } = await loadDraft(req);
    const sess = await getEsignSession(String(req.params.esignSessionId || ''));
    if (!sess || sess.owner_type !== 'ONBOARDING' || String(sess.owner_ref) !== String(row.draft_id) || !sess.vendor_ref || sess.status === 'OTP_SENT') {
      return sendFail(res, 404, 'NOT_FOUND', 'e-Sign session not found.', req);
    }
    const meta = { requestId: req.id, applicationId: `draft_${row.draft_id}`, vendor: sess.vendor || undefined };
    // A finished session answers again, in case the first answer never reached the phone
    if (sess.status !== 'SIGNED') {
      const state = await callVendor('agreement.status', { documentId: sess.vendor_ref, ownerChecked: Boolean(agreementOwner(data)) }, meta);
      if (!state.ok) return sendFail(res, state.status || 503, state.code || 'SERVICE_BUSY', state.message, req);
      if (state.data?.status === 'WRONG_SIGNER') {
        return sendOk(res, { status: 'FAILED', message: 'The Aadhaar used to sign is not the shop owner’s. The owner must sign with their own Aadhaar.' });
      }
      // A switch back to fake in between must never count as a signature
      if (!realAgreement() || state.data?.status !== 'SIGNED') {
        return sendOk(res, { status: state.data?.status === 'FAILED' ? 'FAILED' : 'PENDING' });
      }
      const signed = await callVendor('agreement.download', { documentId: sess.vendor_ref }, meta);
      if (!signed.ok || !signed.data?.pdf) {
        return sendFail(res, 503, 'SERVICE_BUSY', 'You have signed the agreement, but the signed copy has not arrived yet. Please try again in a minute.', req);
      }
      await saveSignedAgreement({ esignSessionId: sess.esign_session_id, pdf: signed.data.pdf });
    }
    return finishAgreement({ req, res, row, data, esignSessionId: sess.esign_session_id, refId: sess.vendor_ref });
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
    if (realAgreement()) return startRealAgreement({ req, res, row, data });
    if (refusePracticeSign(req, res)) return undefined;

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
    // The typed OTP belongs to practice mode only. A session opened at Digio is finished by asking Digio.
    if (!sess || sess.owner_type !== 'ONBOARDING' || String(sess.owner_ref) !== String(row.draft_id) || sess.status === 'PENDING' || realAgreement()) {
      return sendFail(res, 404, 'NOT_FOUND', 'e-Sign session not found.', req);
    }
    if (refusePracticeSign(req, res)) return undefined;
    // Practice mode: only the fixed test OTP, so an old or random number is refused here too
    const testOtp = String(env.FAKE_OTP_CODE || '').trim();
    if (testOtp && otp !== testOtp) {
      return sendFail(res, 422, 'OTP_INVALID', 'Wrong OTP. This is practice mode: use the test OTP.', req);
    }

    const result = await callVendor(
      'esign.verify',
      { esignSessionId, otp },
      { requestId: req.id, applicationId: `draft_${row.draft_id}` },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    return finishAgreement({ req, res, row, data, esignSessionId, refId: result.data?.refId });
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
geoRouter.get('/reverse', authenticateOnboarding, asyncHandler(async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return sendFail(res, 400, 'VALIDATION_ERROR', 'Valid lat and lng coordinates are required.', req);
  }
  // The address is a help only: without it the position itself is still saved
  const found = getServiceMode('geo.reverse') === 'real' ? await callVendor('geo.reverse', { lat, lng }, { requestId: req.id }) : null;
  return sendOk(res, {
    address: (found?.ok && found.data.address?.slice(0, 300)) || `Shop location near ${lat.toFixed(4)}, ${lng.toFixed(4)}`,
  });
}));

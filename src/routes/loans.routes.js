import { Router } from 'express';
import { sql } from '../db/pool.js';
import { callVendor } from '../integrations/gateway.js';
import { authenticate } from '../middleware/auth.js';
import { idempotency } from '../middleware/idempotency.js';
import { kycRateLimit } from '../middleware/rateLimit.js';
import { photoUpload, requireLivePhoto } from '../middleware/upload.js';
import { findValidVerificationToken } from '../repositories/authRepo.js';
import {
  appendLoanEvent,
  createLoanFileRow,
  findActiveLoanByMobileHash,
  findDuplicateImei,
  getCreditPolicies,
  getRecentCreditCheck,
  insertCreditCheck,
  updateLoanFileFields,
} from '../repositories/loanRepo.js';
import {
  createEsignSession,
  createKycSession,
  getEsignSession,
  getKycSession,
  savePhotoMetadata,
  updateKycSessionStatus,
} from '../repositories/onboardingRepo.js';
import {
  cancelPendingMandates,
  createMandateRow,
  getLockDeviceByFile,
  getMandateRow,
  markLockEnrolled,
  updateLoanEsignSigned,
  updateMandateStatusRow,
  upsertLockDeviceRow,
} from '../repositories/phase13Repo.js';
import { getFileForRetailer, getProductById, listSchemes } from '../repositories/workspaceRepo.js';
import { generateLoanPdfBuffer } from '../services/pdfDocs.js';
import { checkSelfie, isAllowedRedirect, saveKycPhoto } from '../services/kycService.js';
import { savePhotoBuffer } from '../services/photoStore.js';
import { makeUuid, sha256 } from '../utils/crypto.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import { mapFileDetail, safeJsonParse, toInt, toIso } from '../utils/format.js';
import {
  emiFor,
  encryptAtRest,
  fuzzyNameScore,
  isAdult,
  isValidAadhaar,
  isValidImei,
  isValidPan,
  parseDob,
} from '../utils/validation.js';

const router = Router();
router.use(authenticate);

/**
 * A file starts with the mobile number only. Until PAN or Aadhaar gives the real name it shows this text,
 * which must never be sent to a vendor or used as a name.
 */
const NAME_PENDING = 'New customer';
const knownName = (row) => (row.customer_name && row.customer_name !== NAME_PENDING ? row.customer_name : '');

const ALLOWED_LOAN_PHOTO_KINDS = new Set(['invoice', 'customer_with_phone', 'box', 'other']);
const PROCESSING_GST_PCT = 18;

async function loadOwnedFile(req, res) {
  const fileNo = String(req.params.fileNo || '').trim();
  const row = await getFileForRetailer({
    retailerId: req.retailer.retailerId,
    fileNo,
  });
  if (!row) {
    sendFail(res, 404, 'FILE_NOT_FOUND', 'Customer file not found.', req);
    return null;
  }
  return row;
}

function evaluateCreditPolicy(policies, score, noHistory) {
  if (noHistory || score === null || score === undefined) {
    const ntc = policies.find((p) => p.min_score === null);
    if (ntc) {
      return {
        decision: ntc.decision,
        approvedLimit: toInt(ntc.approved_limit),
        minDownPct: Number(ntc.min_down_pct),
        maxTenure: toInt(ntc.max_tenure),
        reasons: ntc.reason_text ? [ntc.reason_text] : [],
      };
    }
    return { decision: 'NO_HISTORY', approvedLimit: 15000, minDownPct: 30, maxTenure: 6, reasons: ['New to credit'] };
  }

  const s = Number(score);
  const match = policies.find(
    (p) => p.min_score !== null && p.max_score !== null && s >= Number(p.min_score) && s <= Number(p.max_score),
  );
  if (match) {
    return {
      decision: match.decision,
      approvedLimit: toInt(match.approved_limit),
      minDownPct: Number(match.min_down_pct),
      maxTenure: toInt(match.max_tenure),
      reasons: match.reason_text ? [match.reason_text] : [],
    };
  }
  return {
    decision: 'REJECTED',
    approvedLimit: 0,
    minDownPct: 0,
    maxTenure: 0,
    reasons: ['Credit score below minimum policy threshold'],
  };
}

/** POST /api/v1/loans */
router.post(
  '/',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const verificationToken = String(req.body?.verificationToken || '').trim();
    const customerName = String(req.body?.customerName || '').trim().slice(0, 120) || NAME_PENDING;
    const productId = req.body?.productId ? String(req.body.productId).trim() : null;

    if (!verificationToken) {
      return sendFail(res, 401, 'TOKEN_INVALID', 'Customer mobile OTP verification token is required.', req);
    }

    const tokenRow = await findValidVerificationToken(sha256(verificationToken), 'CUSTOMER_CONSENT');
    if (!tokenRow) {
      return sendFail(
        res,
        401,
        'TOKEN_INVALID',
        'Customer consent token expired or invalid. Verify mobile OTP again.',
        req,
      );
    }

    const active = await findActiveLoanByMobileHash({
      retailerId: req.retailer.retailerId,
      mobileHash: tokenRow.mobile_hash,
    });
    if (active) {
      return sendFail(
        res,
        409,
        'ACTIVE_FILE_EXISTS',
        `An active loan file (${active.file_no}) already exists for this mobile number.`,
        req,
      );
    }

    let product = null;
    if (productId) {
      product = await getProductById(productId);
      if (!product) return sendFail(res, 404, 'PRODUCT_NOT_FOUND', 'Selected product not found.', req);
    }

    const fileNo = `NDP-${Date.now().toString().slice(-6)}`;
    const row = await createLoanFileRow({
      fileNo,
      retailerId: req.retailer.retailerId,
      customerName,
      mobileHash: tokenRow.mobile_hash,
      mobileMasked: tokenRow.mobile_masked,
      productId: product ? product.product_id : null,
      productName: product ? `${product.brand} ${product.model}` : null,
      price: product ? toInt(product.price) : 0,
    });

    await appendLoanEvent({
      fileNo,
      eventType: 'FILE_CREATED',
      actorId: req.retailer.retailerCode,
      details: { productId: product?.product_id || null },
      requestId: req.id,
    });

    return sendOk(res, mapFileDetail(row), 201);
  }),
);

/** GET /api/v1/loans/:fileNo */
router.get(
  '/:fileNo',
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    return sendOk(res, mapFileDetail(row));
  }),
);

/** PATCH /api/v1/loans/:fileNo (strict §6 retailer-input whitelist; server computes EMI/loanAmount) */
router.patch(
  '/:fileNo',
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (row.status === 'cancelled' || row.status === 'rejected') {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Closed loan files cannot be edited.', req);
    }

    const body = req.body || {};
    const fields = {};

    if (body.customerName !== undefined) {
      fields.customer_name = [sql.NVarChar(120), String(body.customerName).trim().slice(0, 120)];
    }
    if (body.existingEmi !== undefined) {
      fields.existing_emi = [sql.Int, Math.max(0, toInt(body.existingEmi, 0))];
    }
    if (body.monthlyIncome !== undefined) {
      fields.monthly_income = [sql.VarChar(30), String(body.monthlyIncome).slice(0, 30)];
    }
    if (body.occupation !== undefined) {
      fields.occupation = [sql.NVarChar(60), String(body.occupation).slice(0, 60)];
    }
    if (body.imeiReviewMode !== undefined) {
      fields.imei_review_mode = [sql.Bit, body.imeiReviewMode ? 1 : 0];
    }

    if (body.moreDetails !== undefined || body.altMobile !== undefined || body.refName !== undefined || body.refMobile !== undefined || body.landmark !== undefined) {
      const existing = safeJsonParse(row.more_details_json, {});
      const merged = {
        ...existing,
        ...(body.moreDetails && typeof body.moreDetails === 'object' ? body.moreDetails : {}),
        ...(body.altMobile !== undefined ? { altMobile: String(body.altMobile).slice(0, 16) } : {}),
        ...(body.refName !== undefined ? { refName: String(body.refName).slice(0, 100) } : {}),
        ...(body.refMobile !== undefined ? { refMobile: String(body.refMobile).slice(0, 16) } : {}),
        ...(body.landmark !== undefined ? { landmark: String(body.landmark).slice(0, 150) } : {}),
      };
      fields.more_details_json = [sql.NVarChar(sql.MAX), JSON.stringify(merged)];
    }

    // Product / scheme selection (server validates credit eligibility & computes EMI)
    let productPrice = toInt(row.price, 0);
    if (body.productId !== undefined) {
      const product = await getProductById(String(body.productId));
      if (!product) return sendFail(res, 404, 'PRODUCT_NOT_FOUND', 'Product not found.', req);
      productPrice = toInt(product.price);
      fields.product_id = [sql.VarChar(40), product.product_id];
      fields.product_name = [sql.NVarChar(160), `${product.brand} ${product.model}`];
      fields.price = [sql.Int, productPrice];
    }

    if (body.schemeId !== undefined || body.downPayment !== undefined) {
      if (!['APPROVED', 'NO_HISTORY'].includes(String(row.credit_decision || ''))) {
        return sendFail(
          res,
          409,
          'STEP_NOT_ALLOWED',
          'Complete credit check before selecting a phone EMI scheme.',
          req,
        );
      }

      const schemes = await listSchemes();
      const targetSchemeId = body.schemeId ? String(body.schemeId) : row.scheme_id;
      const scheme = schemes.find((s) => s.scheme_id === targetSchemeId);
      if (!scheme) {
        return sendFail(res, 400, 'VALIDATION_ERROR', 'Selected EMI scheme is invalid.', req);
      }

      const minDownPct = Math.max(Number(scheme.min_down_pct), Number(row.credit_min_down_pct || 0));
      const minDown = Math.ceil((productPrice * minDownPct) / 100 / 10) * 10;
      const downPayment =
        body.downPayment !== undefined ? toInt(body.downPayment, minDown) : toInt(row.down_payment, minDown);

      if (productPrice > 0 && (downPayment < minDown || downPayment >= productPrice)) {
        return sendFail(
          res,
          400,
          'VALIDATION_ERROR',
          `Down payment must be between ₹${minDown} and ₹${productPrice - 1}.`,
          req,
        );
      }

      const loanAmount = Math.max(0, productPrice - downPayment);
      if (row.approved_limit && loanAmount > Number(row.approved_limit)) {
        return sendFail(
          res,
          422,
          'VALIDATION_ERROR',
          `Loan amount ₹${loanAmount} exceeds approved limit ₹${row.approved_limit}. Increase down payment.`,
          req,
        );
      }

      const fee = toInt(scheme.processing_fee);
      const gst = Math.round((fee * PROCESSING_GST_PCT) / 100);
      const emi = emiFor(loanAmount, Number(scheme.interest_rate_pa), toInt(scheme.tenure_months));

      fields.scheme_id = [sql.VarChar(40), scheme.scheme_id];
      fields.tenure_months = [sql.Int, toInt(scheme.tenure_months)];
      fields.interest_rate_pa = [sql.Decimal(5, 2), Number(scheme.interest_rate_pa)];
      fields.down_payment = [sql.Int, downPayment];
      fields.processing_fee = [sql.Int, fee];
      fields.processing_gst = [sql.Int, gst];
      fields.loan_amount = [sql.Int, loanAmount];
      fields.emi_amount = [sql.Int, emi];
      fields.plan_confirmed_at = [sql.DateTime2, new Date()];
      if (Number(row.current_step) < 6) {
        fields.current_step = [sql.Int, 6];
        fields.status_label = [sql.NVarChar(60), 'IMEI pending'];
        fields.next_action = [sql.NVarChar(120), 'Scan & verify IMEI'];
      }
    }

    const updated = await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields,
    });

    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'STEP_UPDATED',
      actorId: req.retailer.retailerCode,
      details: { keys: Object.keys(fields) },
      requestId: req.id,
    });

    return sendOk(res, mapFileDetail(updated));
  }),
);

/** POST /api/v1/loans/:fileNo/kyc/pan */
router.post(
  '/:fileNo/kyc/pan',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const pan = String(req.body?.pan || '').trim().toUpperCase();
    if (!isValidPan(pan)) {
      return sendFail(res, 422, 'PAN_INVALID', 'Enter a valid 10-character PAN.', req);
    }

    const name = String(req.body?.name || knownName(row)).trim().replace(/\s+/g, ' ').slice(0, 120);
    const dob = parseDob(req.body?.dob);
    if (dob && !isAdult(dob)) {
      return sendFail(res, 422, 'VALIDATION_ERROR', 'The customer must be 18 or older.', req);
    }
    const result = await callVendor(
      'pan.verify',
      { pan, ...(name ? { name } : {}), ...(dob ? { dob } : {}) },
      { requestId: req.id, applicationId: row.file_no, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const panName = result.data?.panName || name || null;
    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        pan: [sql.Char(10), pan],
        pan_name: [sql.NVarChar(120), panName],
        pan_verified: [sql.Bit, 1],
        ...(panName && !knownName(row) ? { customer_name: [sql.NVarChar(120), panName] } : {}),
        ...(result.data?.dob ? { dob: [sql.VarChar(20), result.data.dob] } : {}),
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'PAN_VERIFIED',
      actorId: req.retailer.retailerCode,
      details: { vendor: result.vendor },
      requestId: req.id,
    });

    return sendOk(res, { pan, panName, status: 'VALID' });
  }),
);

/** POST /api/v1/loans/:fileNo/kyc/ckyc (CKYC search — requires verified PAN) */
router.post(
  '/:fileNo/kyc/ckyc',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.pan_verified || !row.pan) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Verify customer PAN before CKYC search.', req);
    }
    const result = await callVendor(
      'ckyc.search',
      { pan: row.pan },
      { requestId: req.id, applicationId: row.file_no },
    );
    if (!result.ok) {
      return sendOk(res, { found: false }); // caller moves to DigiLocker / Aadhaar OTP
    }
    return sendOk(res, { found: Boolean(result.data?.found), ckycRef: result.data?.ckycRef || null });
  }),
);

/** POST /api/v1/loans/:fileNo/kyc/ckyc/verify */
router.post(
  '/:fileNo/kyc/ckyc/verify',
  kycRateLimit,
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const otp = String(req.body?.otp || '').trim();
    if (!/^\d{6}$/.test(otp)) {
      return sendFail(res, 422, 'OTP_INVALID', 'Enter a valid 6-digit OTP.', req);
    }
    const result = await callVendor(
      'ckyc.download',
      { pan: row.pan, otp, ckycRef: req.body?.ckycRef },
      { requestId: req.id, applicationId: row.file_no },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }
    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        aadhaar_verified: [sql.Bit, 1],
        dob: [sql.VarChar(20), result.data?.dob || null],
        address: [sql.NVarChar(400), result.data?.addressMasked || null],
        current_step: [sql.Int, Math.max(Number(row.current_step), 2)],
        status_label: [sql.NVarChar(60), 'Selfie & profile'],
        next_action: [sql.NVarChar(120), 'Capture live selfie'],
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'CKYC_VERIFIED',
      actorId: req.retailer.retailerCode,
      requestId: req.id,
    });
    return sendOk(res, result.data);
  }),
);

/** POST /api/v1/loans/:fileNo/kyc/aadhaar/otp */
router.post(
  '/:fileNo/kyc/aadhaar/otp',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.pan_verified) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Verify customer PAN first.', req);
    }
    const aadhaar = String(req.body?.aadhaar || '').replace(/\D/g, '');
    if (!isValidAadhaar(aadhaar)) {
      return sendFail(res, 422, 'AADHAAR_INVALID', 'Enter a valid 12-digit Aadhaar number.', req);
    }
    const result = await callVendor(
      'aadhaar.otp',
      { aadhaar },
      { requestId: req.id, applicationId: row.file_no, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }
    const kycSessionId = result.data?.kycSessionId || `kyc_${makeUuid()}`;
    const last4 = aadhaar.slice(-4);
    await createKycSession({
      kycSessionId,
      ownerType: 'LOAN',
      ownerRef: row.file_no,
      step: 'AADHAAR_OTP',
      vendor: result.vendor,
      vendorRef: result.vendorRef,
      status: 'PENDING',
      resultSummary: { last4 },
    });
    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: { aadhaar_last4: [sql.Char(4), last4] },
    });
    return sendOk(res, { sent: true, last4, kycSessionId });
  }),
);

/** POST /api/v1/loans/:fileNo/kyc/aadhaar/verify */
router.post(
  '/:fileNo/kyc/aadhaar/verify',
  kycRateLimit,
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const kycSessionId = String(req.body?.kycSessionId || '').trim();
    const otp = String(req.body?.otp || '').trim();
    if (!kycSessionId || !/^\d{6}$/.test(otp)) {
      return sendFail(res, 422, 'OTP_INVALID', 'Enter a valid 6-digit OTP.', req);
    }
    const sess = await getKycSession(kycSessionId);
    if (!sess || sess.owner_type !== 'LOAN' || String(sess.owner_ref) !== row.file_no) {
      return sendFail(res, 404, 'NOT_FOUND', 'KYC session not found.', req);
    }
    const result = await callVendor(
      'aadhaar.verify',
      { kycSessionId, otp, name: row.pan_name || knownName(row) || undefined },
      { requestId: req.id, applicationId: row.file_no },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const name = result.data?.name || row.pan_name || knownName(row) || null;
    if (row.pan_name && name && fuzzyNameScore(name, row.pan_name) < 60) {
      return sendFail(res, 422, 'KYC_NAME_MISMATCH', 'Aadhaar name does not match PAN name.', req);
    }

    await updateKycSessionStatus({ kycSessionId, status: 'DONE', resultSummary: { verified: true } });
    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        aadhaar_verified: [sql.Bit, 1],
        dob: [sql.VarChar(20), result.data?.dob || null],
        address: [sql.NVarChar(400), result.data?.addressMasked || null],
        current_step: [sql.Int, Math.max(Number(row.current_step), 2)],
        status_label: [sql.NVarChar(60), 'Selfie & profile'],
        next_action: [sql.NVarChar(120), 'Capture live selfie'],
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'AADHAAR_VERIFIED',
      actorId: req.retailer.retailerCode,
      requestId: req.id,
    });
    return sendOk(res, {
      verified: true,
      name,
      dob: result.data?.dob || null,
      gender: result.data?.gender || null,
      address: result.data?.addressMasked || null,
    });
  }),
);

/** POST /api/v1/loans/:fileNo/kyc/digilocker */
router.post(
  '/:fileNo/kyc/digilocker',
  kycRateLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.pan_verified) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Verify customer PAN first.', req);
    }
    if (!isAllowedRedirect(req.body?.redirectUrl, { host: req.get('host') })) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'The return page is not allowed.', req);
    }
    const result = await callVendor(
      'digilocker.start',
      { redirectUrl: req.body?.redirectUrl },
      { requestId: req.id, applicationId: row.file_no },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }
    const kycSessionId = result.data?.kycSessionId || `dl_${makeUuid()}`;
    await createKycSession({
      kycSessionId,
      ownerType: 'LOAN',
      ownerRef: row.file_no,
      step: 'DIGILOCKER',
      vendor: result.vendor,
      vendorRef: result.vendorRef,
      status: 'PENDING',
    });
    return sendOk(res, { kycSessionId, consentUrl: result.data?.consentUrl || null });
  }),
);

/** GET /api/v1/loans/:fileNo/kyc/digilocker/:kycSessionId */
router.get(
  '/:fileNo/kyc/digilocker/:kycSessionId',
  kycRateLimit,
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const kycSessionId = String(req.params.kycSessionId || '');
    const sess = await getKycSession(kycSessionId);
    if (!sess || sess.owner_type !== 'LOAN' || sess.step !== 'DIGILOCKER' || String(sess.owner_ref) !== row.file_no) {
      return sendFail(res, 404, 'NOT_FOUND', 'KYC session not found.', req);
    }
    // The Aadhaar data can be read only once, so a finished session answers from what we saved
    const summary = safeJsonParse(sess.result_summary_json, {}) || {};
    if (sess.status === 'DONE' && summary.verified && row.aadhaar_verified) {
      return sendOk(res, { status: 'DONE', name: summary.name || null, dob: row.dob || null, address: row.address || null });
    }
    if (sess.status === 'FAILED') {
      return sendFail(res, 422, 'KYC_NAME_MISMATCH', 'Aadhaar name does not match PAN name. Please start again.', req);
    }

    const result = await callVendor(
      'digilocker.status',
      { kycSessionId },
      { requestId: req.id, applicationId: row.file_no, vendor: sess.vendor || undefined },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }
    const kyc = result.data || {};
    if (kyc.status !== 'DONE') return sendOk(res, { status: 'PENDING' });
    if (!kyc.name) {
      return sendFail(res, 503, 'SERVICE_BUSY', 'KYC could not be completed. Please try again.', req);
    }
    if (row.pan_name && fuzzyNameScore(kyc.name, row.pan_name) < 60) {
      await updateKycSessionStatus({ kycSessionId, status: 'FAILED', resultSummary: { verified: false, nameMismatch: true } });
      return sendFail(res, 422, 'KYC_NAME_MISMATCH', 'Aadhaar name does not match PAN name.', req);
    }

    const kycPhotoId = await saveKycPhoto({
      photoBase64: kyc.photoBase64,
      ownerType: 'LOAN',
      ownerRef: row.file_no,
      retailerId: req.retailer.retailerId,
      requestId: req.id,
    });
    const address = kyc.address || kyc.addressMasked || null;
    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        // The name on the loan papers comes from Aadhaar, as already happens after an Aadhaar OTP
        customer_name: [sql.NVarChar(120), String(kyc.name).slice(0, 120)],
        ...(kyc.last4 ? { aadhaar_last4: [sql.Char(4), kyc.last4] } : {}),
        aadhaar_verified: [sql.Bit, 1],
        dob: [sql.VarChar(20), kyc.dob || null],
        address: [sql.NVarChar(400), address ? address.slice(0, 400) : null],
        current_step: [sql.Int, Math.max(Number(row.current_step), 2)],
        status_label: [sql.NVarChar(60), 'Selfie & profile'],
        next_action: [sql.NVarChar(120), 'Capture live selfie'],
      },
    });
    await updateKycSessionStatus({
      kycSessionId,
      status: 'DONE',
      resultSummary: { verified: true, name: kyc.name, ...(kycPhotoId ? { kycPhotoId } : {}) },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'DIGILOCKER_VERIFIED',
      actorId: req.retailer.retailerCode,
      requestId: req.id,
    });
    return sendOk(res, { status: 'DONE', name: kyc.name, dob: kyc.dob || null, address });
  }),
);

/** POST /api/v1/loans/:fileNo/selfie (multipart live-camera only) */
router.post(
  '/:fileNo/selfie',
  photoUpload.single('photo'),
  requireLivePhoto,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.pan_verified || !row.aadhaar_verified) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Complete customer PAN and Aadhaar KYC first.', req);
    }

    const saved = await savePhotoBuffer({
      buffer: req.file.buffer,
      mimeType: req.file.mimetype,
      kind: 'customer_selfie',
    });
    await savePhotoMetadata({
      photoId: saved.photoId,
      ownerType: 'LOAN',
      ownerRef: row.file_no,
      kind: 'selfie',
      retailerId: req.retailer.retailerId,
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
      ownerType: 'LOAN',
      ownerRef: row.file_no,
      meta: { requestId: req.id, applicationId: row.file_no },
    });
    if (!check.ok) {
      return sendFail(res, check.status || 503, check.code || 'SERVICE_BUSY', check.message, req);
    }

    const { faceScore, matched, livenessPassed } = check;
    if (!livenessPassed) {
      return sendFail(res, 422, 'LIVENESS_FAILED', 'Live face check failed. Please retake.', req);
    }
    if (!matched) {
      return sendFail(res, 422, 'FACE_MISMATCH', 'Face match score was too low. Please retake.', req);
    }

    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        selfie_photo_id: [sql.VarChar(64), saved.photoId],
        current_step: [sql.Int, Math.max(Number(row.current_step), 3)],
        status_label: [sql.NVarChar(60), 'Credit check'],
        next_action: [sql.NVarChar(120), 'Run credit check'],
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'SELFIE_VERIFIED',
      actorId: req.retailer.retailerCode,
      details: { faceScore },
      requestId: req.id,
    });

    return sendOk(res, { photoId: saved.photoId, url: saved.url, faceScore, matched, livenessPassed });
  }),
);

/** POST /api/v1/loans/:fileNo/credit-check (CRIF -> CIBIL, 1 pull / 24h, encrypted raw report) */
router.post(
  '/:fileNo/credit-check',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.pan_verified || !row.aadhaar_verified || !row.selfie_photo_id) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Complete KYC and live selfie before credit check.', req);
    }

    // 1 pull per customer per 24 h: return cached result if present
    const cached = await getRecentCreditCheck(row.mobile_hash, 24);
    if (cached) {
      const reasons = safeJsonParse(cached.reasons_json, []);
      return sendOk(res, {
        bureau: cached.bureau,
        fallbackUsed: Boolean(cached.fallback_used),
        score: cached.score != null ? toInt(cached.score) : null,
        approvedLimit: toInt(cached.approved_limit),
        decision: cached.decision,
        minDownPct: row.credit_min_down_pct != null ? Number(row.credit_min_down_pct) : null,
        maxTenure: row.credit_max_tenure != null ? toInt(row.credit_max_tenure) : null,
        reasons,
        checkedAt: toIso(cached.checked_at),
      });
    }

    const pull = await callVendor(
      'credit.pull',
      {
        pan: row.pan,
        name: row.customer_name,
        dob: row.dob,
        mobile: row.mobile_masked,
      },
      { requestId: req.id, applicationId: row.file_no, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!pull.ok) {
      return sendFail(res, pull.status || 503, pull.code || 'SERVICE_BUSY', pull.message, req);
    }

    const bureau = String(pull.data?.bureau || pull.vendor || 'CRIF').toUpperCase();
    const fallbackUsed = bureau === 'CIBIL';
    const score = pull.data?.noHistory ? null : pull.data?.score != null ? toInt(pull.data.score) : null;

    const policies = await getCreditPolicies();
    const decision = evaluateCreditPolicy(policies, score, Boolean(pull.data?.noHistory));
    const rawReportEnc = encryptAtRest(pull.data?.rawReport || null);

    const inserted = await insertCreditCheck({
      fileNo: row.file_no,
      mobileHash: row.mobile_hash,
      bureau,
      fallbackUsed,
      score,
      decision: decision.decision,
      approvedLimit: decision.approvedLimit,
      reasons: decision.reasons,
      rawReportEnc,
    });

    const isRejected = decision.decision === 'REJECTED';
    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        credit_bureau: [sql.VarChar(40), bureau],
        credit_fallback_used: [sql.Bit, fallbackUsed ? 1 : 0],
        credit_score: [sql.Int, score],
        credit_decision: [sql.VarChar(20), decision.decision],
        credit_reasons_json: [sql.NVarChar(sql.MAX), JSON.stringify(decision.reasons)],
        credit_checked_at: [sql.DateTime2, inserted.checked_at],
        credit_min_down_pct: [sql.Decimal(5, 2), decision.minDownPct],
        credit_max_tenure: [sql.Int, decision.maxTenure],
        approved_limit: [sql.Int, decision.approvedLimit],
        ...(isRejected
          ? {
              status: [sql.VarChar(20), 'rejected'],
              status_label: [sql.NVarChar(60), 'Credit rejected'],
              reject_reason: [sql.NVarChar(400), decision.reasons[0] || 'Not eligible'],
              next_action: [sql.NVarChar(120), 'Not eligible now'],
              current_step: [sql.Int, 4],
            }
          : {
              current_step: [sql.Int, Math.max(Number(row.current_step), 5)],
              status_label: [sql.NVarChar(60), 'Select scheme'],
              next_action: [sql.NVarChar(120), 'Choose EMI scheme'],
            }),
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'CREDIT_CHECKED',
      actorId: req.retailer.retailerCode,
      details: { bureau, fallbackUsed, decision: decision.decision, approvedLimit: decision.approvedLimit },
      requestId: req.id,
    });

    return sendOk(res, {
      bureau,
      fallbackUsed,
      score,
      approvedLimit: decision.approvedLimit,
      decision: decision.decision,
      minDownPct: decision.minDownPct,
      maxTenure: decision.maxTenure,
      reasons: decision.reasons,
      checkedAt: toIso(inserted.checked_at),
    });
  }),
);

/** POST /api/v1/loans/:fileNo/imei (Luhn + duplicate IMEI check) */
router.post(
  '/:fileNo/imei',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.scheme_id || !row.product_id) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Select phone and EMI scheme before verifying IMEI.', req);
    }

    const imei1 = String(req.body?.imei1 || '').replace(/\D/g, '');
    const imei2 = req.body?.imei2 ? String(req.body.imei2).replace(/\D/g, '') : null;
    if (!isValidImei(imei1) || (imei2 && !isValidImei(imei2))) {
      return sendFail(res, 422, 'IMEI_INVALID', 'Enter valid 15-digit Luhn-checked IMEI numbers.', req);
    }
    if (imei2 && imei1 === imei2) {
      return sendFail(res, 422, 'IMEI_MISMATCH', 'IMEI 1 and IMEI 2 cannot be identical.', req);
    }

    const dup = await findDuplicateImei({ imei1, excludeFileNo: row.file_no });
    if (dup) {
      return sendFail(res, 422, 'IMEI_ALREADY_FINANCED', 'This IMEI is already linked to another loan file.', req);
    }

    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        imei1: [sql.Char(15), imei1],
        imei2: [sql.Char(15), imei2],
        imei_scanned: [sql.Bit, req.body?.scanned !== false ? 1 : 0],
        imei_verified: [sql.Bit, 1],
        current_step: [sql.Int, Math.max(Number(row.current_step), 7)],
        status_label: [sql.NVarChar(60), 'e-Sign pending'],
        next_action: [sql.NVarChar(120), 'Sign loan documents'],
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'IMEI_VERIFIED',
      actorId: req.retailer.retailerCode,
      details: { scanned: req.body?.scanned !== false },
      requestId: req.id,
    });

    return sendOk(res, { verified: true, imei1, imei2 });
  }),
);

/** POST /api/v1/loans/:fileNo/photos (multipart live-camera only) */
router.post(
  '/:fileNo/photos',
  photoUpload.single('photo'),
  requireLivePhoto,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const kind = String(req.body?.kind || 'other').trim().toLowerCase();
    if (!ALLOWED_LOAN_PHOTO_KINDS.has(kind)) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Invalid loan photo kind.', req);
    }

    const saved = await savePhotoBuffer({
      buffer: req.file.buffer,
      mimeType: req.file.mimetype,
      kind,
    });
    await savePhotoMetadata({
      photoId: saved.photoId,
      ownerType: 'LOAN',
      ownerRef: row.file_no,
      kind,
      retailerId: req.retailer.retailerId,
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      sizeBytes: saved.sizeBytes,
      capturedLive: true,
      capturedAt: req.body?.capturedAt,
      lat: req.body?.lat,
      lng: req.body?.lng,
      accuracy: req.body?.accuracy,
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'PHOTO_UPLOADED',
      actorId: req.retailer.retailerCode,
      details: { kind, photoId: saved.photoId },
      requestId: req.id,
    });
    return sendOk(res, { photoId: saved.photoId, url: saved.url }, 201);
  }),
);

/** GET /api/v1/loans/:fileNo/documents (KFS, Sanction, Agreement) */
router.get(
  '/:fileNo/documents',
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const signed = Boolean(row.esign_signed);
    const docs = ['KFS', 'SANCTION', 'AGREEMENT'].map((type) => ({
      docId: `${row.file_no}-${type.toLowerCase()}`,
      type,
      url: `/api/v1/loans/${encodeURIComponent(row.file_no)}/documents/${type}/pdf`,
      signed,
    }));
    return sendOk(res, docs);
  }),
);

/** GET /api/v1/loans/:fileNo/documents/:type/pdf */
router.get(
  '/:fileNo/documents/:type/pdf',
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const type = String(req.params.type || '').toUpperCase();
    if (!['KFS', 'SANCTION', 'AGREEMENT'].includes(type)) {
      return sendFail(res, 404, 'NOT_FOUND', 'Document not found.', req);
    }
    const buf = await generateLoanPdfBuffer({ type, file: row });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${row.file_no}-${type}.pdf"`);
    return res.status(200).send(buf);
  }),
);

/** POST /api/v1/loans/:fileNo/esign */
router.post(
  '/:fileNo/esign',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.imei_verified) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Verify IMEI before starting e-Sign.', req);
    }

    const result = await callVendor(
      'esign.start',
      { fileNo: row.file_no, customerName: row.customer_name },
      { requestId: req.id, applicationId: row.file_no, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const esignSessionId = result.data?.esignSessionId || `es_${makeUuid()}`;
    await createEsignSession({
      esignSessionId,
      ownerType: 'LOAN',
      ownerRef: row.file_no,
      vendor: result.vendor,
      vendorRef: result.vendorRef,
      status: 'OTP_SENT',
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'ESIGN_STARTED',
      actorId: req.retailer.retailerCode,
      details: { esignSessionId },
      requestId: req.id,
    });
    return sendOk(res, { esignSessionId, status: result.data?.status || 'OTP_SENT' });
  }),
);

/** POST /api/v1/loans/:fileNo/esign/verify */
router.post(
  '/:fileNo/esign/verify',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const esignSessionId = String(req.body?.esignSessionId || '').trim();
    const otp = String(req.body?.otp || '').trim();
    if (!esignSessionId || !/^\d{6}$/.test(otp)) {
      return sendFail(res, 422, 'OTP_INVALID', 'Enter a valid 6-digit OTP.', req);
    }
    const sess = await getEsignSession(esignSessionId);
    if (!sess || sess.owner_type !== 'LOAN' || String(sess.owner_ref) !== row.file_no) {
      return sendFail(res, 404, 'NOT_FOUND', 'e-Sign session not found.', req);
    }

    const result = await callVendor(
      'esign.verify',
      { esignSessionId, otp },
      { requestId: req.id, applicationId: row.file_no },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const refId = result.data?.refId || `ESIGN_${esignSessionId}`;
    const { signedAt } = await updateLoanEsignSigned({
      fileNo: row.file_no,
      esignSessionId,
      refId,
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'ESIGN_SIGNED',
      actorId: req.retailer.retailerCode,
      details: { esignSessionId, refId },
      requestId: req.id,
    });
    return sendOk(res, { signed: true, signedAt: signedAt.toISOString(), refId });
  }),
);

/** GET /api/v1/loans/:fileNo/esign/:esignSessionId */
router.get(
  '/:fileNo/esign/:esignSessionId',
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const sess = await getEsignSession(String(req.params.esignSessionId || '').trim());
    if (!sess || sess.owner_type !== 'LOAN' || String(sess.owner_ref) !== row.file_no) {
      return sendFail(res, 404, 'NOT_FOUND', 'e-Sign session not found.', req);
    }
    return sendOk(res, { status: sess.status === 'SIGNED' ? 'SIGNED' : sess.status === 'FAILED' ? 'FAILED' : 'PENDING' });
  }),
);

/** POST /api/v1/loans/:fileNo/mandate (one active mandate per file) */
router.post(
  '/:fileNo/mandate',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.esign_signed) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Complete e-Sign before setting up mandate.', req);
    }
    const method = String(req.body?.method || 'UPI_AUTOPAY').toUpperCase();
    if (!['UPI_AUTOPAY', 'ENACH', 'PHYSICAL_NACH'].includes(method)) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Invalid mandate method.', req);
    }

    // Cancel any previous pending mandate before starting a new one
    await cancelPendingMandates(row.file_no);

    const result = await callVendor(
      'mandate.initiate',
      { fileNo: row.file_no, method, amount: toInt(row.emi_amount, 0) },
      { requestId: req.id, applicationId: row.file_no, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const mandateId = result.data?.mandateId || `mnd_${makeUuid()}`;
    const status = result.data?.status || 'PENDING';
    await createMandateRow({
      mandateId,
      fileNo: row.file_no,
      method,
      vendor: result.vendor,
      vendorRef: result.vendorRef,
      status,
      umrn: result.data?.umrn || null,
      idempotencyKey: req.get('Idempotency-Key'),
    });
    await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        mandate_method: [sql.VarChar(30), method],
        mandate_status: [sql.VarChar(20), status],
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'MANDATE_INITIATED',
      actorId: req.retailer.retailerCode,
      details: { mandateId, method },
      requestId: req.id,
    });
    return sendOk(res, {
      mandateId,
      method,
      status,
      ...(result.data?.authUrl ? { authUrl: result.data.authUrl } : {}),
      ...(result.data?.umrn ? { umrn: result.data.umrn } : {}),
    });
  }),
);

/** GET /api/v1/loans/:fileNo/mandate/:mandateId */
router.get(
  '/:fileNo/mandate/:mandateId',
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const mandate = await getMandateRow(String(req.params.mandateId || '').trim());
    if (!mandate || mandate.file_no !== row.file_no) {
      return sendFail(res, 404, 'NOT_FOUND', 'Mandate not found.', req);
    }

    const result = await callVendor(
      'mandate.status',
      { mandateId: mandate.mandate_id, method: mandate.method },
      { requestId: req.id, applicationId: row.file_no },
    );
    const status = result.ok ? result.data?.status || mandate.status : mandate.status;
    const umrn = result.ok ? result.data?.umrn || mandate.umrn : mandate.umrn;
    const reason = result.ok ? result.data?.reason || null : null;

    if (status === 'ACTIVE' || status === 'FAILED') {
      await updateMandateStatusRow({
        mandateId: mandate.mandate_id,
        fileNo: row.file_no,
        status,
        umrn,
        reason,
      });
    }
    return sendOk(res, {
      method: mandate.method,
      status,
      ...(umrn ? { umrn } : {}),
      ...(status === 'ACTIVE' ? { registeredAt: new Date().toISOString() } : {}),
      ...(reason ? { reason } : {}),
    });
  }),
);

/** POST /api/v1/loans/:fileNo/lock */
router.post(
  '/:fileNo/lock',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!row.imei_verified || !row.imei1) {
      return sendFail(res, 409, 'STEP_NOT_ALLOWED', 'Verify IMEI before registering device lock.', req);
    }

    const result = await callVendor(
      'lock.register',
      { fileNo: row.file_no, imei1: row.imei1 },
      { requestId: req.id, applicationId: row.file_no, idempotencyKey: req.get('Idempotency-Key') },
    );
    if (!result.ok) {
      return sendFail(res, result.status || 503, result.code || 'SERVICE_BUSY', result.message, req);
    }

    const deviceId = result.data?.deviceId || `dev_${makeUuid().slice(0, 8)}`;
    await upsertLockDeviceRow({
      fileNo: row.file_no,
      deviceId,
      imei1: row.imei1,
      vendor: result.vendor || 'rocketpay',
      stage: 'REGISTERED',
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'LOCK_REGISTERED',
      actorId: req.retailer.retailerCode,
      details: { deviceId },
      requestId: req.id,
    });
    return sendOk(res, {
      deviceId,
      imei1: row.imei1,
      stage: 'REGISTERED',
      enrolQrUrl: result.data?.enrolQrUrl || null,
    });
  }),
);

/** GET /api/v1/loans/:fileNo/lock */
router.get(
  '/:fileNo/lock',
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const device = await getLockDeviceByFile(row.file_no);
    if (!device) {
      return sendFail(res, 404, 'NOT_FOUND', 'Device lock is not registered yet.', req);
    }

    const result = await callVendor(
      'lock.status',
      { deviceId: device.device_id, fileNo: row.file_no },
      { requestId: req.id, applicationId: row.file_no },
    );
    const stage = result.ok ? result.data?.stage || device.stage : device.stage;
    const policy = result.ok ? result.data?.policy || device.policy_name : device.policy_name;
    let enrolledAt = device.enrolled_at ? toIso(device.enrolled_at) : null;

    if (stage === 'ENROLLED') {
      const ts = await markLockEnrolled({ fileNo: row.file_no, stage: 'ENROLLED' });
      enrolledAt = ts ? ts.toISOString() : enrolledAt;
    }

    return sendOk(res, {
      stage,
      ...(enrolledAt ? { enrolledAt } : {}),
      policy,
    });
  }),
);

/** POST /api/v1/loans/:fileNo/submit */
router.post(
  '/:fileNo/submit',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (!req.body?.chargesConfirmed) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Confirm upfront charges before submitting.', req);
    }
    const missing = [];
    if (!row.pan_verified || !row.aadhaar_verified) missing.push('kyc');
    if (!row.selfie_photo_id) missing.push('selfie');
    if (!['APPROVED', 'NO_HISTORY'].includes(String(row.credit_decision || ''))) missing.push('credit');
    if (!row.scheme_id) missing.push('scheme');
    if (!row.imei_verified) missing.push('imei');
    if (missing.length > 0) {
      return sendFail(res, 422, 'DRAFT_INCOMPLETE', 'Complete all required steps before submitting.', req, {
        missing,
      });
    }

    const updated = await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        charges_confirmed: [sql.Bit, 1],
        submitted_at: [sql.DateTime2, new Date()],
        status: [sql.VarChar(20), 'process'],
        status_label: [sql.NVarChar(60), 'TVR in progress'],
        next_action: [sql.NVarChar(120), 'Verification call active'],
        current_step: [sql.Int, 14],
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'SUBMITTED',
      actorId: req.retailer.retailerCode,
      requestId: req.id,
    });
    return sendOk(res, mapFileDetail(updated));
  }),
);

/** GET /api/v1/loans/:fileNo/tvr */
router.get(
  '/:fileNo/tvr',
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    const status = row.tvr_approved ? 'APPROVED' : row.status === 'rejected' ? 'FAILED' : 'PENDING';
    return sendOk(res, {
      status,
      ...(row.tvr_approved_at ? { at: toIso(row.tvr_approved_at) } : {}),
    });
  }),
);

/** POST /api/v1/loans/:fileNo/cancel (disallowed after e-Sign) */
router.post(
  '/:fileNo/cancel',
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const row = await loadOwnedFile(req, res);
    if (!row) return;
    if (row.esign_signed) {
      return sendFail(
        res,
        409,
        'STEP_NOT_ALLOWED',
        'Cannot cancel after e-Sign. Please contact Arman HO support.',
        req,
      );
    }
    const reason = String(req.body?.reason || 'Cancelled by retailer').trim().slice(0, 400);
    const updated = await updateLoanFileFields({
      fileNo: row.file_no,
      retailerId: req.retailer.retailerId,
      fields: {
        status: [sql.VarChar(20), 'cancelled'],
        status_label: [sql.NVarChar(60), 'Cancelled'],
        cancel_reason: [sql.NVarChar(400), reason],
        next_action: [sql.NVarChar(120), 'Cancelled'],
      },
    });
    await appendLoanEvent({
      fileNo: row.file_no,
      eventType: 'CANCELLED',
      actorId: req.retailer.retailerCode,
      details: { reason },
      requestId: req.id,
    });
    return sendOk(res, mapFileDetail(updated));
  }),
);

export default router;

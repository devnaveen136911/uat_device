import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  decryptAtRest,
  emiFor,
  encryptAtRest,
  fuzzyNameScore,
  gstinCheckChar,
  isValidImei,
} from '../src/utils/validation.js';
import { sha256 } from '../src/utils/crypto.js';

const store = vi.hoisted(() => ({
  drafts: [],
  apps: [],
  kycSessions: [],
  esignSessions: [],
  photos: [],
  retailers: [],
  auths: [],
  loans: [],
  loanEvents: [],
  creditChecks: [],
  verifyTokens: [],
  creditPolicies: [
    { band_code: 'PRIME_750', min_score: 750, max_score: 900, decision: 'APPROVED', approved_limit: 45000, min_down_pct: 20, max_tenure: 12, reason_text: 'Strong history' },
    { band_code: 'GOOD_700', min_score: 700, max_score: 749, decision: 'APPROVED', approved_limit: 35000, min_down_pct: 20, max_tenure: 12, reason_text: 'Good profile' },
    { band_code: 'STANDARD_650', min_score: 650, max_score: 699, decision: 'APPROVED', approved_limit: 25000, min_down_pct: 25, max_tenure: 9, reason_text: 'Higher down payment' },
    { band_code: 'LOW_BELOW_650', min_score: 0, max_score: 649, decision: 'REJECTED', approved_limit: 0, min_down_pct: 0, max_tenure: 0, reason_text: 'Below threshold' },
    { band_code: 'NTC_NO_HISTORY', min_score: null, max_score: null, decision: 'NO_HISTORY', approved_limit: 15000, min_down_pct: 30, max_tenure: 6, reason_text: 'New to credit' },
  ],
  nextDraftId: 1,
  nextAppId: 1,
  nextRetailerId: 1,
  vendorOverrides: {},
  vendorCalls: [],
}));

vi.mock('../src/integrations/gateway.js', () => ({
  callVendor: vi.fn(async (service, payload) => {
    store.vendorCalls.push({ service, payload });
    if (store.vendorOverrides[service]) {
      return store.vendorOverrides[service](payload);
    }
    switch (service) {
      case 'gst.verify':
        return { ok: true, vendor: 'gridlines', vendorRef: 'gl-gst', data: { gstin: payload.gstin, tradeName: 'Demo Shop', legalName: 'Ramesh Sharma', address: 'CG Road', status: 'ACTIVE', pan: payload.gstin.slice(2, 12) } };
      case 'pan.verify':
        return { ok: true, vendor: 'gridlines', vendorRef: 'gl-pan', data: { pan: payload.pan, panName: payload.name || 'RAMESH SHARMA', status: 'VALID' } };
      case 'aadhaar.otp':
        return { ok: true, vendor: 'gridlines', vendorRef: 'gl-aadh', data: { sent: true, last4: String(payload.aadhaar).slice(-4), kycSessionId: 'kyc-sess-1' } };
      case 'aadhaar.verify':
        return { ok: true, vendor: 'gridlines', vendorRef: 'gl-aadh', data: { verified: true, name: 'Ramesh Sharma', dob: '1990-05-14', gender: 'M', addressMasked: 'Ahmedabad' } };
      case 'ckyc.search':
        return { ok: true, vendor: 'cersai', vendorRef: 'ckyc-1', data: { found: true, ckycRef: 'ckyc-1' } };
      case 'ckyc.download':
        return { ok: true, vendor: 'cersai', vendorRef: 'ckyc-1', data: { name: 'Ramesh Sharma', dob: '1990-05-14', gender: 'M', addressMasked: 'Ahmedabad', photoAvailable: true } };
      case 'digilocker.start':
        return { ok: true, vendor: 'gridlines', vendorRef: 'dl-1', data: { kycSessionId: 'dl-1', consentUrl: 'https://example.invalid/dl' } };
      case 'digilocker.status':
        return { ok: true, vendor: 'gridlines', vendorRef: 'dl-1', data: { status: 'DONE', name: 'Ramesh Sharma' } };
      case 'face.match':
        return { ok: true, vendor: 'gridlines', vendorRef: 'gl-face', data: { faceScore: 91, matched: true, livenessPassed: true } };
      case 'bank.verify':
        return { ok: true, vendor: 'gridlines', vendorRef: 'gl-bank', data: { accountLast4: String(payload.accountNo).slice(-4), nameAtBank: payload.holder || 'RAMESH SHARMA', nameMatchScore: 96 } };
      case 'credit.pull':
        return { ok: true, vendor: 'crif', vendorRef: 'crif-1', data: { bureau: 'CRIF', score: 740, noHistory: false, rawReport: { secretBureau: 'confidential-json' } } };
      case 'esign.start':
        return { ok: true, vendor: 'digio', vendorRef: 'dg-es-1', data: { esignSessionId: 'es-sess-1', status: 'OTP_SENT' } };
      case 'esign.verify':
        return { ok: true, vendor: 'digio', vendorRef: 'dg-es-1', data: { signed: true, refId: 'ESIGN-REF-1' } };
      default:
        return { ok: false, status: 503, code: 'SERVICE_BUSY', message: 'Service busy' };
    }
  }),
}));

vi.mock('../src/repositories/authRepo.js', async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    findValidVerificationToken: vi.fn(async (tokenHash, purpose) => {
      return store.verifyTokens.find((t) => t.tokenHash === tokenHash && t.purpose === purpose) || null;
    }),
    createRefreshToken: vi.fn(async () => {}),
    getTokenState: vi.fn(async () => ({ token_version: 0, is_active: 1, status: 'APPROVED' })),
    getRetailerById: vi.fn(async (id) => store.retailers.find((r) => r.retailer_id === id) || null),
  };
});

vi.mock('../src/repositories/workspaceRepo.js', () => ({
  getFileForRetailer: vi.fn(async ({ retailerId, fileNo }) => {
    return store.loans.find((l) => l.retailer_id === retailerId && l.file_no === fileNo) || null;
  }),
  getProductById: vi.fn(async (id) => {
    if (id === 'prod-1') return { product_id: 'prod-1', brand: 'Samsung', model: 'Galaxy A15 5G', price: 17999 };
    return null;
  }),
  listSchemes: vi.fn(async () => [
    { scheme_id: 'sch-9', label: '9 Months', tenure_months: 9, min_down_pct: 20, interest_rate_pa: 19, processing_fee: 499 },
  ]),
}));

vi.mock('../src/repositories/onboardingRepo.js', () => ({
  getOrCreateDraft: vi.fn(async ({ mobileHash, mobileMasked }) => {
    let d = store.drafts.find((x) => x.mobile_hash === mobileHash);
    if (!d) {
      d = {
        draft_id: store.nextDraftId++,
        mobile_hash: mobileHash,
        mobile_masked: mobileMasked,
        step: 1,
        has_gst: 1,
        data_json: JSON.stringify({ step: 1, mobile: mobileMasked, mobileVerified: true, hasGst: true, gst: {}, noGst: { proofs: [] }, owner: {}, bank: {}, shop: { photos: {}, brands: [] } }),
      };
      store.drafts.push(d);
    }
    return d;
  }),
  updateDraft: vi.fn(async ({ draftId, step, hasGst, data }) => {
    const d = store.drafts.find((x) => x.draft_id === draftId);
    d.step = step;
    d.has_gst = hasGst ? 1 : 0;
    d.data_json = JSON.stringify(data);
    return d;
  }),
  formatDraftRow: (row) => ({ ...JSON.parse(row.data_json), mobile: row.mobile_masked, mobileVerified: true }),
  savePhotoMetadata: vi.fn(async (m) => { store.photos.push(m); }),
  createKycSession: vi.fn(async (s) => { store.kycSessions.push({ created_at: new Date(), ...s, kyc_session_id: s.kycSessionId, owner_type: s.ownerType, owner_ref: s.ownerRef }); }),
  getKycSession: vi.fn(async (id) => store.kycSessions.find((s) => s.kyc_session_id === id) || null),
  getLatestKycSession: vi.fn(async ({ ownerType, ownerRef, step }) =>
    store.kycSessions.filter((s) => s.owner_type === ownerType && String(s.owner_ref) === String(ownerRef) && s.step === step).pop() || null),
  updateKycSessionStatus: vi.fn(async ({ kycSessionId, status, resultSummary }) => {
    const s = store.kycSessions.find((x) => x.kyc_session_id === kycSessionId);
    if (s) {
      s.status = status;
      if (resultSummary) s.result_summary_json = JSON.stringify(resultSummary);
    }
  }),
  getLatestDoneKycSession: vi.fn(async ({ ownerType, ownerRef, step }) => {
    return store.kycSessions.filter((s) => s.owner_type === ownerType && String(s.owner_ref) === String(ownerRef) && s.step === step && s.status === 'DONE').pop() || null;
  }),
  createApplication: vi.fn(async ({ appNo, draftId, manualReviewFlag }) => {
    const a = { application_id: store.nextAppId++, app_no: appNo, draft_id: draftId, status: 'UNDER_REVIEW', manual_review_flag: manualReviewFlag ? 1 : 0, submitted_at: new Date() };
    store.apps.push(a);
    return a;
  }),
  getLatestApplicationForDraft: vi.fn(async (draftId) => {
    const list = store.apps.filter((a) => a.draft_id === draftId);
    return list[list.length - 1] || null;
  }),
  resubmitApplicationRow: vi.fn(async (id) => {
    const a = store.apps.find((x) => x.application_id === id);
    a.status = 'UNDER_REVIEW';
    return a;
  }),
  activateRetailerAccount: vi.fn(async ({ draftRow, draftData, retailerCode }) => {
    const retailerId = store.nextRetailerId++;
    const r = {
      retailer_id: retailerId,
      retailer_code: retailerCode,
      shop_name: draftData.gst?.tradeName || 'Demo Shop',
      owner_name: draftData.owner?.name || 'Owner',
      mobile_masked: draftRow.mobile_masked,
      has_gst: 1,
      status: 'APPROVED',
      agreement_signed: 0,
    };
    store.retailers.push(r);
    store.auths.push({ auth_id: retailerId, retailer_id: retailerId, login_id: retailerCode, token_version: 0, device_id: 'pwa-web' });
    return { retailerId, retailerCode };
  }),
  createEsignSession: vi.fn(async (s) => { store.esignSessions.push({ esign_session_id: s.esignSessionId, owner_type: s.ownerType, owner_ref: s.ownerRef, status: s.status }); }),
  getEsignSession: vi.fn(async (id) => store.esignSessions.find((s) => s.esign_session_id === id) || null),
  markAgreementSigned: vi.fn(async ({ retailerCode }) => {
    const r = store.retailers.find((x) => x.retailer_code === retailerCode);
    r.agreement_signed = 1;
    const auth = store.auths.find((a) => a.retailer_id === r.retailer_id);
    return { retailer: r, auth };
  }),
}));

vi.mock('../src/repositories/loanRepo.js', () => ({
  findActiveLoanByMobileHash: vi.fn(async ({ retailerId, mobileHash }) => {
    return store.loans.find((l) => l.retailer_id === retailerId && l.mobile_hash === mobileHash && ['pending', 'process'].includes(l.status)) || null;
  }),
  createLoanFileRow: vi.fn(async (p) => {
    const row = {
      file_no: p.fileNo,
      retailer_id: p.retailerId,
      customer_name: p.customerName,
      mobile_hash: p.mobileHash,
      mobile_masked: p.mobileMasked,
      product_id: p.productId,
      product_name: p.productName,
      price: p.price,
      pan_verified: 0,
      aadhaar_verified: 0,
      esign_signed: 0,
      current_step: 1,
      status: 'pending',
      status_label: 'KYC pending',
      next_action: 'Complete customer KYC',
      created_at: new Date(),
      updated_at: new Date(),
    };
    store.loans.push(row);
    return row;
  }),
  updateLoanFileFields: vi.fn(async ({ fileNo, retailerId, fields }) => {
    const row = store.loans.find((l) => l.file_no === fileNo && l.retailer_id === retailerId);
    if (!row) return null;
    for (const [k, v] of Object.entries(fields)) {
      row[k] = Array.isArray(v) && v.length === 2 ? v[1] : v;
    }
    row.updated_at = new Date();
    return row;
  }),
  appendLoanEvent: vi.fn(async (ev) => { store.loanEvents.push(ev); }),
  findDuplicateImei: vi.fn(async ({ imei1, excludeFileNo }) => {
    return store.loans.find((l) => l.imei1 === imei1 && l.file_no !== excludeFileNo && ['pending', 'process', 'approved'].includes(l.status)) || null;
  }),
  getRecentCreditCheck: vi.fn(async (mobileHash) => {
    return store.creditChecks.find((c) => c.customer_mobile_hash === mobileHash) || null;
  }),
  getCreditPolicies: vi.fn(async () => store.creditPolicies),
  insertCreditCheck: vi.fn(async (c) => {
    const row = { ...c, customer_mobile_hash: c.mobileHash, reasons_json: JSON.stringify(c.reasons || []), checked_at: new Date() };
    store.creditChecks.push(row);
    return { checked_at: row.checked_at };
  }),
}));

import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { signAccessToken } from '../src/middleware/auth.js';
import { kycRateLimit } from '../src/middleware/rateLimit.js';
import { clearMemoryIdempotency } from '../src/middleware/idempotency.js';
import { apiRateLimit } from '../src/middleware/rateLimit.js';

const app = createApp();
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

beforeEach(() => {
  clearMemoryIdempotency();
  for (const ip of ['127.0.0.1', '::ffff:127.0.0.1', '::1']) kycRateLimit.resetKey(ip); // the hourly limit is shared by all tests here
  store.drafts = [];
  store.apps = [];
  store.kycSessions = [];
  store.esignSessions = [];
  store.photos = [];
  store.retailers = [];
  store.auths = [];
  store.loans = [];
  store.loanEvents = [];
  store.creditChecks = [];
  store.verifyTokens = [];
  store.vendorOverrides = {};
  store.vendorCalls = [];
});

describe('Phase 12 utilities', () => {
  it('validates Luhn IMEI, fuzzy names, EMI formula, and encryption at rest', () => {
    expect(isValidImei('860000000000017')).toBe(true);
    expect(isValidImei('860000000000018')).toBe(false);
    expect(fuzzyNameScore('Ramesh Sharma', 'SHARMA RAMESH')).toBe(100);
    expect(fuzzyNameScore('Ramesh Sharma', 'Totally Different')).toBeLessThan(80);
    expect(emiFor(14399, 19, 9)).toBe(1729);

    const enc = encryptAtRest({ score: 740, secret: 'bureau-raw' });
    expect(enc).not.toContain('bureau-raw');
    expect(JSON.parse(decryptAtRest(enc))).toEqual({ score: 740, secret: 'bureau-raw' });
  });
});

async function finishShopSteps(auth, shop = { brands: ['Samsung'], location: { lat: 23.02, lng: 72.57, accuracy: 20 } }) {
  const api = '/api/v1/onboarding';
  await request(app).post(`${api}/email/send`).set(auth).send({ email: 'shop@example.com' });
  await request(app).post(`${api}/email/verify`).set(auth).send({ code: '123456' });
  for (const kind of ['board', 'front', 'inside']) {
    await request(app)
      .post(`${api}/photos`)
      .set(auth)
      .set('Idempotency-Key', `shop-${kind}-${store.photos.length}`)
      .field('kind', kind)
      .field('capturedLive', 'true')
      .attach('photo', JPEG_BYTES, { filename: 's.jpg', contentType: 'image/jpeg' });
  }
  return request(app).patch(`${api}/draft`).set(auth).send({ shop });
}

describe('Phase 12 onboarding flow (API_CONTRACT §2, §3)', () => {
  it('completes onboarding draft whitelist -> GST -> Aadhaar -> live selfie -> bank -> submit -> activate -> agreement e-Sign', async () => {
    const rawOnbToken = 'reg_token_abc123';
    store.verifyTokens.push({
      tokenHash: sha256(rawOnbToken),
      purpose: 'REGISTER',
      mobile_hash: sha256('9876541111'),
      mobile_masked: 'XXXXXX1111',
    });
    const authHdr = { Authorization: `Bearer ${rawOnbToken}` };

    // PATCH whitelist ignores server-owned fields
    const patchRes = await request(app)
      .patch('/api/v1/onboarding/draft')
      .set(authHdr)
      .send({
        step: 2,
        consent: true,
        hasGst: true,
        owner: { verified: true, faceScore: 99 },
        gst: { status: 'ACTIVE' },
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.step).toBe(2);
    expect(patchRes.body.data.owner.verified).toBeUndefined();
    expect(patchRes.body.data.gst.status).toBeUndefined();

    // GST verify
    const gstRes = await request(app)
      .post('/api/v1/onboarding/gst/verify')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-gst-1')
      .send({ gstin: '24ABCDE1234F1Z5' });
    expect(gstRes.status).toBe(200);
    expect(gstRes.body.data.status).toBe('ACTIVE');

    // Aadhaar OTP + verify (mismatched name sets manualReviewFlag)
    const aOtp = await request(app)
      .post('/api/v1/onboarding/owner/aadhaar/otp')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-aadh-1')
      .send({ aadhaar: '123456789012' });
    expect(aOtp.status).toBe(200);
    expect(aOtp.body.data.last4).toBe('9012');

    store.vendorOverrides['aadhaar.verify'] = () => ({
      ok: true,
      vendor: 'gridlines',
      vendorRef: 'gl-aadh',
      data: { verified: true, name: 'Different Person Name', dob: '1990-05-14', gender: 'M', addressMasked: 'Surat' },
    });
    const aVer = await request(app)
      .post('/api/v1/onboarding/owner/aadhaar/verify')
      .set(authHdr)
      .send({ kycSessionId: aOtp.body.data.kycSessionId, otp: '123456' });
    expect(aVer.status).toBe(200);
    expect(aVer.body.data.nameMatchesPan).toBe(false);

    // Selfie rejects non-live upload
    const nonLive = await request(app)
      .post('/api/v1/onboarding/owner/selfie')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-selfie-bad')
      .field('capturedLive', 'false')
      .attach('photo', JPEG_BYTES, { filename: 's.jpg', contentType: 'image/jpeg' });
    expect(nonLive.status).toBe(400);

    // Live selfie passes
    const selfieOk = await request(app)
      .post('/api/v1/onboarding/owner/selfie')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-selfie-ok')
      .field('capturedLive', 'true')
      .attach('photo', JPEG_BYTES, { filename: 's.jpg', contentType: 'image/jpeg' });
    expect(selfieOk.status).toBe(200);
    expect(selfieOk.body.data.matched).toBe(true);

    // Bank verify
    const bankRes = await request(app)
      .post('/api/v1/onboarding/bank/verify')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-bank-1')
      .send({ accountNo: '123456789012', ifsc: 'SBIN0001234', holder: 'Ramesh Sharma' });
    expect(bankRes.status).toBe(200);
    expect(bankRes.body.data.accountLast4).toBe('9012');

    // IFSC & reverse geocode
    const ifscRes = await request(app).get('/api/v1/ifsc/SBIN0001234').set(authHdr);
    expect(ifscRes.status).toBe(200);
    expect(ifscRes.body.data.bankName).toBe('State Bank of India');
    const geoRes = await request(app).get('/api/v1/geo/reverse?lat=23.0225&lng=72.5714').set(authHdr);
    expect(geoRes.status).toBe(200);

    // Submit is refused until every step is really done, and names what is missing
    const early = await request(app).post('/api/v1/onboarding/submit').set(authHdr).set('Idempotency-Key', 'onb-sub-0').send({ termsAccepted: true });
    expect(early.status).toBe(422);
    expect(early.body.missing).toEqual(['email', 'shop_photos', 'shop_location', 'brands']);
    expect(early.body.message).toContain('shop photos');
    await finishShopSteps(authHdr);

    // Submit flags manualReviewFlag on application
    const subRes = await request(app)
      .post('/api/v1/onboarding/submit')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-sub-1')
      .send({ termsAccepted: true });
    expect(subRes.status).toBe(201);
    expect(subRes.body.data.status).toBe('UNDER_REVIEW');
    expect(store.apps[0].manual_review_flag).toBe(1);

    // Weak MPIN rejected
    const weak = await request(app)
      .post('/api/v1/onboarding/activate')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-act-bad')
      .send({ mpin: '1111', deviceId: 'pwa-web' });
    expect(weak.status).toBe(400);
    expect(weak.body.code).toBe('MPIN_WEAK');

    // Activate succeeds
    const act = await request(app)
      .post('/api/v1/onboarding/activate')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-act-ok')
      .send({ mpin: '4829', deviceId: 'pwa-web' });
    expect(act.status).toBe(200);
    expect(act.body.data.mpinSet).toBe(true);

    // Agreement e-Sign logs retailer in
    const esStart = await request(app)
      .post('/api/v1/onboarding/agreement/esign')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-es-1');
    expect(esStart.status).toBe(200);

    // Practice mode: an old or random OTP is refused, and the live server never signs in practice mode
    const before = { otp: env.FAKE_OTP_CODE, prod: env.isProd };
    const sign = (key, otp) => request(app).post('/api/v1/onboarding/agreement/esign/verify').set(authHdr)
      .set('Idempotency-Key', key).send({ esignSessionId: esStart.body.data.esignSessionId, otp });
    try {
      env.FAKE_OTP_CODE = '123456';
      const old = await sign('onb-es-old', '908172');
      expect([old.status, old.body.code]).toEqual([422, 'OTP_INVALID']);
      env.isProd = true;
      expect((await sign('onb-es-prod', '123456')).status).toBe(503);
      const start = await request(app).post('/api/v1/onboarding/agreement/esign').set(authHdr).set('Idempotency-Key', 'onb-es-prod-start');
      expect(start.status).toBe(503);
    } finally {
      env.FAKE_OTP_CODE = before.otp;
      env.isProd = before.prod;
    }

    const esDone = await request(app)
      .post('/api/v1/onboarding/agreement/esign/verify')
      .set(authHdr)
      .set('Idempotency-Key', 'onb-es-2')
      .send({ esignSessionId: esStart.body.data.esignSessionId, otp: '123456' });
    expect(esDone.status).toBe(200);
    expect(esDone.body.data.accessToken).toBeTruthy();
    expect(esDone.body.data.retailer.agreementSigned).toBe(true);
  });
});

describe('Phase 12 customer loan state machine & credit (API_CONTRACT §6, §7)', () => {
  it('enforces step order, encrypted credit cache, EMI calc, duplicate IMEI check, audit events, and cancel lock', async () => {
    const token = signAccessToken({ retailerId: 1, retailerCode: 'NDP-R-1045' });
    const authHdr = { Authorization: `Bearer ${token}` };

    const custOtpToken = 'cust_consent_tok_1';
    store.verifyTokens.push({
      tokenHash: sha256(custOtpToken),
      purpose: 'CUSTOMER_CONSENT',
      mobile_hash: sha256('9811112222'),
      mobile_masked: 'XXXXXX2222',
    });

    // Create loan file
    const created = await request(app)
      .post('/api/v1/loans')
      .set(authHdr)
      .set('Idempotency-Key', 'ln-create-1')
      .send({ verificationToken: custOtpToken, customerName: 'Ramesh Sharma' });
    expect(created.status).toBe(201);
    const fileNo = created.body.data.fileNo;

    // Duplicate active file rejected
    const dupLoan = await request(app)
      .post('/api/v1/loans')
      .set(authHdr)
      .set('Idempotency-Key', 'ln-create-2')
      .send({ verificationToken: custOtpToken, customerName: 'Ramesh Sharma' });
    expect(dupLoan.status).toBe(409);
    expect(dupLoan.body.code).toBe('ACTIVE_FILE_EXISTS');

    // Out-of-order steps return 409 STEP_NOT_ALLOWED
    expect(
      (await request(app).post(`/api/v1/loans/${fileNo}/kyc/ckyc`).set(authHdr).set('Idempotency-Key', 'o1')).status,
    ).toBe(409);
    expect(
      (await request(app).post(`/api/v1/loans/${fileNo}/credit-check`).set(authHdr).set('Idempotency-Key', 'o2').send({})).status,
    ).toBe(409);
    expect(
      (await request(app).patch(`/api/v1/loans/${fileNo}`).set(authHdr).send({ schemeId: 'sch-9' })).status,
    ).toBe(409);

    // Step 1: PAN -> CKYC search & verify -> live selfie
    await request(app)
      .post(`/api/v1/loans/${fileNo}/kyc/pan`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-pan-1')
      .send({ pan: 'ABCDE1234F' });

    const ckyc = await request(app)
      .post(`/api/v1/loans/${fileNo}/kyc/ckyc`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-ckyc-1');
    expect(ckyc.status).toBe(200);
    expect(ckyc.body.data.found).toBe(true);

    const ckycVer = await request(app)
      .post(`/api/v1/loans/${fileNo}/kyc/ckyc/verify`)
      .set(authHdr)
      .send({ otp: '123456', ckycRef: ckyc.body.data.ckycRef });
    expect(ckycVer.status).toBe(200);

    // Live selfie
    const selfie = await request(app)
      .post(`/api/v1/loans/${fileNo}/selfie`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-selfie-1')
      .field('capturedLive', 'true')
      .attach('photo', JPEG_BYTES, { filename: 's.jpg', contentType: 'image/jpeg' });
    expect(selfie.status).toBe(200);

    // Credit check pulls bureau once, encrypts raw report, caches for 24 h
    const cc1 = await request(app)
      .post(`/api/v1/loans/${fileNo}/credit-check`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-cc-1')
      .send({ monthlyIncome: '30000', existingEmi: 0 });
    expect(cc1.status).toBe(200);
    expect(cc1.body.data.decision).toBe('APPROVED');
    expect(cc1.body.data.approvedLimit).toBe(35000);
    expect(cc1.body.data.rawReport).toBeUndefined();
    expect(store.creditChecks[0].rawReportEnc).toBeTruthy();
    expect(store.creditChecks[0].rawReportEnc).not.toContain('confidential-json');

    const ccCallsBefore = store.vendorCalls.filter((c) => c.service === 'credit.pull').length;
    const cc2 = await request(app)
      .post(`/api/v1/loans/${fileNo}/credit-check`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-cc-2')
      .send({ monthlyIncome: '30000', existingEmi: 0 });
    expect(cc2.status).toBe(200);
    expect(store.vendorCalls.filter((c) => c.service === 'credit.pull').length).toBe(ccCallsBefore);

    // Select product + scheme; server computes loanAmount & EMI
    const patched = await request(app)
      .patch(`/api/v1/loans/${fileNo}`)
      .set(authHdr)
      .send({ productId: 'prod-1', schemeId: 'sch-9', downPayment: 3600 });
    expect(patched.status).toBe(200);
    expect(patched.body.data.loanAmount).toBe(14399);
    expect(patched.body.data.emiAmount).toBe(1729);
    expect(patched.body.data.processingGst).toBe(90);

    // Invalid IMEI rejected
    const badImei = await request(app)
      .post(`/api/v1/loans/${fileNo}/imei`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-imei-bad')
      .send({ imei1: '860000000000018' });
    expect(badImei.status).toBe(422);
    expect(badImei.body.code).toBe('IMEI_INVALID');

    // Duplicate IMEI rejected
    store.loans.push({ file_no: 'NDP-EXIST', retailer_id: 2, imei1: '860000000000017', status: 'approved' });
    const dupImei = await request(app)
      .post(`/api/v1/loans/${fileNo}/imei`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-imei-dup')
      .send({ imei1: '860000000000017' });
    expect(dupImei.status).toBe(422);
    expect(dupImei.body.code).toBe('IMEI_ALREADY_FINANCED');

    // Valid IMEI passes
    const okImei = await request(app)
      .post(`/api/v1/loans/${fileNo}/imei`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-imei-ok')
      .send({ imei1: '860000000000033', scanned: true });
    expect(okImei.status).toBe(200);

    // Submit file -> process, step 14
    const sub = await request(app)
      .post(`/api/v1/loans/${fileNo}/submit`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-sub-1')
      .send({ chargesConfirmed: true });
    expect(sub.status).toBe(200);
    expect(sub.body.data.status).toBe('process');
    expect(sub.body.data.currentStep).toBe(14);

    // TVR status
    const tvr = await request(app).get(`/api/v1/loans/${fileNo}/tvr`).set(authHdr);
    expect(tvr.status).toBe(200);
    expect(tvr.body.data.status).toBe('PENDING');

    // Cannot cancel after e-Sign
    store.loans.find((l) => l.file_no === fileNo).esign_signed = 1;
    const cancelBlocked = await request(app)
      .post(`/api/v1/loans/${fileNo}/cancel`)
      .set(authHdr)
      .set('Idempotency-Key', 'ln-cancel-1')
      .send({ reason: 'Changed mind' });
    expect(cancelBlocked.status).toBe(409);
    expect(cancelBlocked.body.code).toBe('STEP_NOT_ALLOWED');

    // Audit trail recorded every step
    const events = store.loanEvents.map((e) => e.eventType);
    expect(events).toEqual(
      expect.arrayContaining(['FILE_CREATED', 'PAN_VERIFIED', 'CKYC_VERIFIED', 'SELFIE_VERIFIED', 'CREDIT_CHECKED', 'STEP_UPDATED', 'IMEI_VERIFIED', 'SUBMITTED']),
    );
  });
});

describe('DigiLocker KYC with real face match and liveness switches', () => {
  const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
  const BACK = `${env.CORS_ORIGINS[0]}/loan/kyc`;
  const kycDone = (over = {}) => () => ({
    ok: true,
    vendor: 'gridlines',
    data: { status: 'DONE', name: 'Ramesh Sharma', dob: '1990-05-14', gender: 'M', address: '1, Ahmedabad', addressMasked: 'Ahmedabad', last4: '7777', photoBase64: PHOTO.toString('base64'), ...over },
  });
  const selfie = (req, key) =>
    req.set('Idempotency-Key', key).field('capturedLive', 'true').attach('photo', JPEG_BYTES, { filename: 's.jpg', contentType: 'image/jpeg' });

  afterEach(() => {
    env.VENDOR_MODE_DIGILOCKER = '';
    env.VENDOR_MODE_FACE = '';
    env.VENDOR_MODE_LIVENESS = '';
  });

  async function newLoan() {
    const auth = { Authorization: `Bearer ${signAccessToken({ retailerId: 1, retailerCode: 'NDP-R-1045' })}` };
    store.verifyTokens.push({ tokenHash: sha256('tok-dl'), purpose: 'CUSTOMER_CONSENT', mobile_hash: sha256('9811113333'), mobile_masked: 'XXXXXX3333' });
    const created = await request(app).post('/api/v1/loans').set(auth).set('Idempotency-Key', 'dl-1').send({ verificationToken: 'tok-dl', customerName: 'Ramesh Sharma' });
    const base = `/api/v1/loans/${created.body.data.fileNo}`;
    await request(app).post(`${base}/kyc/pan`).set(auth).set('Idempotency-Key', 'dl-2').send({ pan: 'ABCDE1234F' });
    return { auth, base };
  }
  const start = (base, auth, key, redirectUrl = BACK) =>
    request(app).post(`${base}/kyc/digilocker`).set(auth).set('Idempotency-Key', key).send({ redirectUrl });

  it('loan: waits, completes once, keeps the photo and last 4, then compares the selfie with it', async () => {
    Object.assign(env, { VENDOR_MODE_DIGILOCKER: 'real', VENDOR_MODE_FACE: 'real', VENDOR_MODE_LIVENESS: 'real' });
    const { auth, base } = await newLoan();

    expect((await start(base, auth, 'dl-3', 'https://evil.example/x')).status).toBe(400);
    expect((await start(base, auth, 'dl-4')).body.data.kycSessionId).toBe('dl-1');

    store.vendorOverrides['digilocker.status'] = () => ({ ok: true, vendor: 'gridlines', data: { status: 'PENDING' } });
    expect((await request(app).get(`${base}/kyc/digilocker/dl-1`).set(auth)).body.data).toEqual({ status: 'PENDING' });
    expect(store.loans[0].aadhaar_verified).toBe(0);
    expect((await request(app).get(`${base}/kyc/digilocker/other`).set(auth)).status).toBe(404);

    store.vendorOverrides['digilocker.status'] = kycDone();
    const done = await request(app).get(`${base}/kyc/digilocker/dl-1`).set(auth);
    expect(done.body.data).toEqual({ status: 'DONE', name: 'Ramesh Sharma', dob: '1990-05-14', address: '1, Ahmedabad' });
    expect(store.loans[0]).toMatchObject({ aadhaar_verified: 1, aadhaar_last4: '7777' });
    expect(store.photos.at(-1)).toMatchObject({ kind: 'kyc_photo', capturedLive: false });

    const calls = store.vendorCalls.length;
    expect((await request(app).get(`${base}/kyc/digilocker/dl-1`).set(auth)).body.data.status).toBe('DONE');
    expect(store.vendorCalls.length).toBe(calls); // no second paid call

    store.vendorOverrides['liveness.check'] = () => ({ ok: true, vendor: 'gridlines', data: { passed: false, livenessScore: 20 } });
    const notLive = await selfie(request(app).post(`${base}/selfie`).set(auth), 'dl-5');
    expect(notLive.body.code).toBe('LIVENESS_FAILED');

    store.vendorOverrides['liveness.check'] = () => ({ ok: true, vendor: 'gridlines', data: { passed: true, livenessScore: 80 } });
    store.vendorOverrides['face.match'] = () => ({ ok: true, vendor: 'gridlines', data: { faceScore: 85, matched: true } });
    const ok = await selfie(request(app).post(`${base}/selfie`).set(auth), 'dl-6');
    expect(ok.body.data).toMatchObject({ faceScore: 85, matched: true, livenessPassed: true });
    expect(store.vendorCalls.at(-1).payload.referenceBase64).toBe(PHOTO.toString('base64'));
  });

  it('loan: a different name fails and stays failed; no KYC photo means no face pass', async () => {
    env.VENDOR_MODE_FACE = 'real';
    const { auth, base } = await newLoan();
    await start(base, auth, 'dl-7');
    store.vendorOverrides['digilocker.status'] = kycDone({ name: 'Zubin Quadros' });
    expect((await request(app).get(`${base}/kyc/digilocker/dl-1`).set(auth)).body.code).toBe('KYC_NAME_MISMATCH');
    const calls = store.vendorCalls.length;
    expect((await request(app).get(`${base}/kyc/digilocker/dl-1`).set(auth)).status).toBe(422);
    expect(store.vendorCalls.length).toBe(calls);
    expect(store.loans[0].aadhaar_verified).toBe(0);

    store.loans[0].aadhaar_verified = 1;
    const res = await selfie(request(app).post(`${base}/selfie`).set(auth), 'dl-8');
    expect(res.status).toBe(409);
    expect(store.loans[0].selfie_photo_id).toBeUndefined();
  });

  it('shop registration: DigiLocker fills the owner; suspended GSTIN and far bank name are caught', async () => {
    store.verifyTokens.push({ tokenHash: sha256('reg-dl'), purpose: 'REGISTER', mobile_hash: sha256('9876542222'), mobile_masked: 'XXXXXX2222' });
    const auth = { Authorization: 'Bearer reg-dl' };
    const api = '/api/v1/onboarding';

    store.vendorOverrides['gst.verify'] = (p) => ({ ok: true, vendor: 'gridlines', data: { gstin: p.gstin, legalName: 'Ramesh Sharma', status: 'SUSPENDED' } });
    expect((await request(app).post(`${api}/gst/verify`).set(auth).set('Idempotency-Key', 'rd-1').send({ gstin: '24ABCDE1234F1Z5' })).status).toBe(422);

    await request(app).post(`${api}/owner/digilocker`).set(auth).set('Idempotency-Key', 'rd-2').send({ redirectUrl: BACK });
    store.vendorOverrides['digilocker.status'] = kycDone();
    const done = await request(app).get(`${api}/owner/digilocker/dl-1`).set(auth);
    expect(done.body.data).toMatchObject({ status: 'DONE', name: 'Ramesh Sharma', addressMasked: 'Ahmedabad' });
    expect(done.body.data.photoBase64).toBeUndefined();
    expect(JSON.parse(store.drafts[0].data_json).owner).toMatchObject({ verified: true, aadhaarLast4: '7777' });

    store.vendorOverrides['bank.verify'] = () => ({ ok: true, vendor: 'gridlines', data: { nameAtBank: 'ZUBIN QUADROS', bankName: 'Test Bank', branch: 'Main' } });
    const bank = await request(app).post(`${api}/bank/verify`).set(auth).set('Idempotency-Key', 'rd-3').send({ accountNo: '123456789012', ifsc: 'ABCD0123456', holder: 'Ramesh Sharma' });
    expect(bank.body.data.nameMatchScore).toBeLessThan(80);
    expect(JSON.parse(store.drafts[0].data_json)).toMatchObject({ manualReviewFlag: true, bank: { bankName: 'Test Bank' } });
  });
});

describe('Registration cannot be finished without real checks', () => {
  const api = '/api/v1/onboarding';
  const auth = { Authorization: 'Bearer reg-val' };
  const submit = (key) => request(app).post(`${api}/submit`).set(auth).set('Idempotency-Key', key).send({ termsAccepted: true });
  const photo = (req, key) => req.set(auth).set('Idempotency-Key', key).field('capturedLive', 'true').attach('photo', JPEG_BYTES, { filename: 's.jpg', contentType: 'image/jpeg' });

  beforeEach(() => {
    store.verifyTokens.push({ tokenHash: sha256('reg-val'), purpose: 'REGISTER', mobile_hash: sha256('9876543333'), mobile_masked: 'XXXXXX3333' });
  });
  afterEach(() => { env.VENDOR_MODE_GST = ''; });

  it('an empty new draft is missing everything', async () => {
    const res = await submit('v-1');
    expect(res.status).toBe(422);
    expect(res.body.missing).toEqual(['email', 'gst', 'owner_kyc', 'selfie', 'bank', 'shop_photos', 'shop_location', 'brands']);
    expect(store.apps).toHaveLength(0);
  });

  it('No GST needs a verified PAN and one business document with a photo', async () => {
    await request(app).patch(`${api}/draft`).set(auth).send({ hasGst: false, noGst: { proofs: [{ type: 'A' }, { type: 'B' }] } });
    expect((await submit('v-2')).body.missing).toEqual(expect.arrayContaining(['pan', 'proofs']));
    await request(app).post(`${api}/pan/verify`).set(auth).set('Idempotency-Key', 'v-3').send({ pan: 'ABCDE1234F' });
    const ids = [];
    for (const key of ['v-4']) ids.push((await photo(request(app).post(`${api}/photos`).field('kind', 'proof'), key)).body.data.photoId);
    await request(app).patch(`${api}/draft`).set(auth).send({ noGst: { proofs: ids.map((photoId, i) => ({ type: `T${i}`, photoId })) } });
    const missing = (await submit('v-6')).body.missing;
    expect(missing).not.toContain('pan');
    expect(missing).not.toContain('proofs');
  });

  it('refuses a location worse than 200 m; a typed address is enough but goes to manual review', async () => {
    const bad = await finishShopSteps(auth, { brands: ['Vivo'], manualAddress: false, location: { lat: 23, lng: 72, accuracy: 264 } });
    expect(bad.body.data.shop.location).toBeNull();
    expect(bad.body.data.shop.manualAddress).toBe(false);
    expect((await submit('v-7')).body.missing).toContain('shop_location');
    await request(app).patch(`${api}/draft`).set(auth).send({ shop: { manualAddress: true, address: 'Shop 4, Main Bazaar, Ahmedabad' } });

    await request(app).post(`${api}/gst/verify`).set(auth).set('Idempotency-Key', 'v-8').send({ gstin: '24ABCDE1234F1Z5' });
    const otp = await request(app).post(`${api}/owner/aadhaar/otp`).set(auth).set('Idempotency-Key', 'v-9').send({ aadhaar: '234567890123' });
    await request(app).post(`${api}/owner/aadhaar/verify`).set(auth).send({ kycSessionId: otp.body.data.kycSessionId, otp: '123456' });
    await request(app).post(`${api}/bank/verify`).set(auth).set('Idempotency-Key', 'v-10').send({ accountNo: '123456789012', ifsc: 'SBIN0001234', holder: 'Ramesh Sharma' });

    // A selfie that did not match is not the owner's selfie
    store.vendorOverrides['face.match'] = () => ({ ok: true, vendor: 'gridlines', data: { faceScore: 20, matched: false } });
    expect((await photo(request(app).post(`${api}/owner/selfie`), 'v-11')).body.code).toBe('FACE_MISMATCH');
    expect((await submit('v-12')).body.missing).toEqual(['selfie']);
    delete store.vendorOverrides['face.match'];
    await photo(request(app).post(`${api}/owner/selfie`), 'v-13');

    expect((await submit('v-14')).status).toBe(201);
    expect(store.apps[0].manual_review_flag).toBe(1);
  });

  it('in real mode a GSTIN with a typing mistake is stopped before the paid call', async () => {
    env.VENDOR_MODE_GST = 'real';
    const good = `24ABCDE1234F1Z${gstinCheckChar('24ABCDE1234F1Z')}`;
    const wrong = good.slice(0, 14) + (good[14] === 'A' ? 'B' : 'A');
    expect((await request(app).post(`${api}/gst/verify`).set(auth).set('Idempotency-Key', 'v-15').send({ gstin: wrong })).status).toBe(422);
    expect(store.vendorCalls).toHaveLength(0);
    expect((await request(app).post(`${api}/gst/verify`).set(auth).set('Idempotency-Key', 'v-16').send({ gstin: good })).status).toBe(200);
  });
});

describe('PAN with name and date of birth', () => {
  it('passes the details on, refuses under 18 and impossible dates, and saves the verified date', async () => {
    const auth = { Authorization: `Bearer ${signAccessToken({ retailerId: 1, retailerCode: 'NDP-R-1045' })}` };
    store.verifyTokens.push({ tokenHash: sha256('tok-pan'), purpose: 'CUSTOMER_CONSENT', mobile_hash: sha256('9811115555'), mobile_masked: 'XXXXXX5555' });
    const created = await request(app).post('/api/v1/loans').set(auth).set('Idempotency-Key', 'pn-1').send({ verificationToken: 'tok-pan', customerName: 'Ramesh Sharma' });
    const url = `/api/v1/loans/${created.body.data.fileNo}/kyc/pan`;
    const send = (key, body) => request(app).post(url).set(auth).set('Idempotency-Key', key).send({ pan: 'ABCDE1234F', ...body });
    store.vendorOverrides['pan.verify'] = (p) =>
      p.dob ? { ok: true, vendor: 'gridlines', data: { panName: p.name, dob: p.dob } } : { ok: false, status: 422, code: 'PAN_DETAILS_REQUIRED', message: 'Enter details' };

    expect((await send('pn-2', {})).body.code).toBe('PAN_DETAILS_REQUIRED');
    expect((await send('pn-3', { dob: '1990-02-31' })).body.code).toBe('PAN_DETAILS_REQUIRED');
    const calls = store.vendorCalls.length;
    expect((await send('pn-4', { dob: `${new Date().getFullYear() - 10}-01-01` })).status).toBe(422);
    expect(store.vendorCalls.length).toBe(calls);
    expect(store.loans[0].pan_verified).toBe(0);

    const ok = await send('pn-5', { name: '  RAMESH   K SHARMA ', dob: '1990-01-31' });
    expect(ok.body.data.panName).toBe('RAMESH K SHARMA');
    expect(store.loans[0]).toMatchObject({ pan_verified: 1, pan_name: 'RAMESH K SHARMA', dob: '1990-01-31' });
  });
});

describe('No GST: PAN and shop details without typing', () => {
  // This file makes more calls from one address than the hourly limits allow
  beforeEach(() => ['::ffff:127.0.0.1', '127.0.0.1', '::1'].forEach((ip) => [apiRateLimit, kycRateLimit].forEach((l) => l.resetKey(ip))));
  const api = '/api/v1/onboarding';
  const auth = { Authorization: 'Bearer reg-nogst' };
  const draft = () => JSON.parse(store.drafts[0].data_json);
  const post = (path, key, body) => request(app).post(`${api}${path}`).set(auth).set('Idempotency-Key', key).send(body);
  const waitForDetails = (answer) => (p) =>
    p.dob ? answer(p) : { ok: false, status: 422, code: 'PAN_DETAILS_REQUIRED', message: 'Enter details' };
  const ownerKyc = async (key) => {
    const otp = await post('/owner/aadhaar/otp', key, { aadhaar: '234567890123' });
    return request(app).post(`${api}/owner/aadhaar/verify`).set(auth).send({ kycSessionId: otp.body.data.kycSessionId, otp: '123456' });
  };

  beforeEach(() => {
    store.verifyTokens.push({ tokenHash: sha256('reg-nogst'), purpose: 'REGISTER', mobile_hash: sha256('9876544444'), mobile_masked: 'XXXXXX4444' });
  });
  afterEach(() => { env.VENDOR_MODE_AADHAAR = ''; });

  it('checks a waiting PAN with the name and date of birth from the real owner KYC', async () => {
    env.VENDOR_MODE_AADHAAR = 'real';
    store.vendorOverrides['pan.verify'] = waitForDetails((p) => ({ ok: true, vendor: 'gridlines', data: { panName: p.name } }));
    await request(app).patch(`${api}/draft`).set(auth).send({ hasGst: false });
    expect((await post('/pan/verify', 'ng-1', { pan: 'ABCDE1234F' })).body.data).toEqual({ pan: 'ABCDE1234F', panName: null, status: 'PENDING' });
    expect(draft().noGst).toMatchObject({ panVerified: false, panPending: true });
    expect((await ownerKyc('ng-2')).body.data.nameMatchesPan).toBe(true);
    expect(store.vendorCalls.at(-1)).toEqual({ service: 'pan.verify', payload: { pan: 'ABCDE1234F', name: 'Ramesh Sharma', dob: '1990-05-14' } });
    expect(draft().noGst).toMatchObject({ panVerified: true, panPending: false });
  });

  it('practice Aadhaar details never verify a PAN, and a different name is left to a person', async () => {
    store.vendorOverrides['pan.verify'] = waitForDetails(() => ({ ok: false, status: 422, code: 'PAN_DETAILS_MISMATCH', message: 'x' }));
    await request(app).patch(`${api}/draft`).set(auth).send({ hasGst: false });
    await post('/pan/verify', 'ng-3', { pan: 'ABCDE1234F' });
    const before = store.vendorCalls.filter((c) => c.service === 'pan.verify').length;
    expect((await ownerKyc('ng-4')).body.data.nameMatchesPan).toBe(false);
    expect(store.vendorCalls.filter((c) => c.service === 'pan.verify').length).toBe(before);
    env.VENDOR_MODE_AADHAAR = 'real';
    expect((await ownerKyc('ng-5')).body.data.nameMatchesPan).toBe(false);
    expect(draft()).toMatchObject({ manualReviewFlag: true, noGst: { panVerified: false, panPending: true } });
  });

  it('a PAN that does not exist must be entered again', async () => {
    env.VENDOR_MODE_AADHAAR = 'real';
    store.vendorOverrides['pan.verify'] = waitForDetails(() => ({ ok: false, status: 422, code: 'PAN_NOT_FOUND', message: 'x' }));
    await request(app).patch(`${api}/draft`).set(auth).send({ hasGst: false });
    await post('/pan/verify', 'ng-6', { pan: 'ABCDE1234F' });
    expect((await ownerKyc('ng-7')).body.data.panIssue).toMatch(/not valid/);
    expect(draft().noGst).toMatchObject({ pan: '', panPending: false });
  });

  it('finds the shop with the PAN, asks when there are several, and locks what it found', async () => {
    const N = ['UDYAM-GJ-01-0000001', 'UDYAM-GJ-01-0000002'];
    store.vendorOverrides['business.verify'] = (p) =>
      ({ ok: true, vendor: 'gridlines', data: p.number ? { number: p.number, name: 'Demo Mobile', address: 'Rajkot' } : { numbers: N } });
    await request(app).patch(`${api}/draft`).set(auth).send({ hasGst: false });
    expect((await post('/business/verify', 'ng-8', { docType: 'UDYAM' })).status).toBe(409);
    await post('/pan/verify', 'ng-9', { pan: 'ABCDE1234F' });
    expect((await post('/business/verify', 'ng-10', { docType: 'UDYAM' })).body.data).toEqual({ choose: N });
    const res = await post('/business/verify', 'ng-11', { docType: 'UDYAM', number: N[1] });
    expect(res.body.data).toMatchObject({ name: 'Demo Mobile', address: 'Rajkot', practice: true });
    expect(draft().noGst.business.panMatched).toBe(true);

    const type = 'Udyam / MSME registration';
    await request(app).patch(`${api}/draft`).set(auth).send({ noGst: { shopName: 'Hacked', address: 'Hacked', proofs: [{ type }] } });
    expect(draft().noGst).toMatchObject({ shopName: 'Demo Mobile', address: 'Rajkot' });
    await request(app).patch(`${api}/draft`).set(auth).send({ noGst: { proofs: [{ type: 'Trade licence' }] } });
    expect(draft().noGst.business).toBeUndefined();
    expect(draft().noGst.shopName).toBeUndefined();

    expect((await post('/business/verify', 'ng-12', { docType: 'UDYAM', number: 'UDYAM-1' })).body.code).toBe('BUSINESS_NUMBER_INVALID');
    expect((await post('/business/verify', 'ng-13', { docType: 'SHOP_ACT', number: 'AB12' })).status).toBe(422);
  });

  it('takes the PAN from the DigiLocker of the same owner, and refuses another PAN', async () => {
    env.VENDOR_MODE_DIGILOCKER = 'real';
    store.vendorOverrides['pan.verify'] = waitForDetails(() => ({ ok: false, status: 503, code: 'SERVICE_BUSY', message: 'x' }));
    const digi = async (pan, key) => {
      store.vendorOverrides['digilocker.status'] = () => ({ ok: true, data: { status: 'DONE', name: 'Ramesh Sharma', dob: '1990-01-31', last4: '7859', pan, panName: 'RAMESH SHARMA' } });
      await post('/owner/digilocker', key, { redirectUrl: `${env.CORS_ORIGINS[0]}/kyc-return` });
      return (await request(app).get(`${api}/owner/digilocker/dl-1`).set(auth)).body.data;
    };
    await request(app).patch(`${api}/draft`).set(auth).send({ hasGst: false });
    await post('/pan/verify', 'ng-20', { pan: 'ABCDE1234F' });
    const wrong = await digi('PQRSE1234F', 'ng-21');
    expect(wrong).toMatchObject({ panBlocks: true, nameMatchesPan: false });
    expect(draft().noGst.panVerified).toBe(false);
    await request(app).post(`${api}/owner/reset`).set(auth).send({});
    expect(draft().owner).toEqual({});
    store.kycSessions.length = 0;
    expect(await digi('ABCDE1234F', 'ng-22')).toMatchObject({ nameMatchesPan: true, last4: '7859', practice: false });
    expect(draft().noGst).toMatchObject({ panVerified: true, panName: 'RAMESH SHARMA' });
    // Doing the owner again takes back what the old Aadhaar proved
    await request(app).post(`${api}/owner/reset`).set(auth).send({});
    expect(draft().noGst).toMatchObject({ panVerified: false, panPending: true });
    env.VENDOR_MODE_DIGILOCKER = '';
  });

  it('asks for DigiLocker once: a late result is found again, and correcting the PAN keeps the finished KYC', async () => {
    env.VENDOR_MODE_DIGILOCKER = 'real';
    const count = (service) => store.vendorCalls.filter((c) => c.service === service).length;
    const begin = (key, more = { canResume: true }) => post('/owner/digilocker', key, { redirectUrl: `${env.CORS_ORIGINS[0]}/kyc-return`, ...more });
    store.vendorOverrides['pan.verify'] = waitForDetails(() => ({ ok: false, status: 503, code: 'SERVICE_BUSY', message: 'x' }));
    await request(app).patch(`${api}/draft`).set(auth).send({ hasGst: false });
    await post('/pan/verify', 'ng-50', { pan: 'PQRSE1234F' }); // typed wrongly

    store.vendorOverrides['digilocker.status'] = () => ({ ok: true, data: { status: 'PENDING' } });
    await begin('ng-51');
    expect((await begin('ng-52')).body.data.consentUrl).toBeDefined(); // not finished: DigiLocker opens again
    expect(count('digilocker.start')).toBe(2);

    store.vendorOverrides['digilocker.status'] = () => ({ ok: true, data: { status: 'DONE', name: 'Ramesh Sharma', dob: '1990-01-31', last4: '7859', pan: 'ABCDE1234F', panName: 'RAMESH SHARMA' } });
    expect((await begin('ng-53')).body.data).toMatchObject({ status: 'DONE', name: 'Ramesh Sharma', panBlocks: true });
    expect((await begin('ng-54')).body.data).toMatchObject({ status: 'DONE', last4: '7859' });
    expect(count('digilocker.start')).toBe(2);

    const calls = store.vendorCalls.length;
    expect((await post('/pan/verify', 'ng-55', { pan: 'ABCDE1234F' })).body.data).toEqual({ pan: 'ABCDE1234F', panName: 'RAMESH SHARMA', status: 'VALID', ownerKept: true });
    expect(store.vendorCalls.length).toBe(calls);
    expect(draft().owner).toMatchObject({ verified: true, nameMatchesPan: true });
    expect(draft().noGst).toMatchObject({ pan: 'ABCDE1234F', panVerified: true });
    expect(draft().manualReviewFlag).toBe(false);

    // A PAN of somebody else still removes the KYC, and "do again" still opens DigiLocker
    store.vendorOverrides['pan.verify'] = () => ({ ok: false, status: 422, code: 'PAN_DETAILS_MISMATCH', message: 'x' });
    await post('/pan/verify', 'ng-56', { pan: 'LMNPE1234K' });
    expect(draft().owner).toEqual({});
    store.kycSessions.forEach((x) => { x.status = 'DONE'; }); // the test vendor gives every session the same id
    await begin('ng-57');
    expect(count('digilocker.start')).toBe(3);
    env.VENDOR_MODE_DIGILOCKER = '';
  });

  it('another PAN removes the old owner KYC and bank account', async () => {
    await request(app).patch(`${api}/draft`).set(auth).send({ hasGst: false });
    await post('/pan/verify', 'ng-30', { pan: 'ABCDE1234F' });
    await ownerKyc('ng-31');
    await post('/bank/verify', 'ng-32', { accountNo: '123456789012', ifsc: 'SBIN0001234', holder: 'Ramesh Sharma' });
    await post('/pan/verify', 'ng-33', { pan: 'ABCDE1234F' });
    expect(draft().owner.verified).toBe(true);
    await post('/pan/verify', 'ng-34', { pan: 'PQRSE1234F' });
    expect(draft()).toMatchObject({ owner: {}, bank: {} });
    expect(draft().owner.verified).toBeUndefined();
  });

  it('accepts a location up to 200 m', async () => {
    const at = (accuracy) => request(app).patch(`${api}/draft`).set(auth).send({ shop: { location: { lat: 23, lng: 72, accuracy } } });
    expect((await at(200)).body.data.shop.location.accuracy).toBe(200);
    await request(app).delete(`${api}/draft`).set(auth);
    expect((await at(201)).body.data.shop.location).toBeNull();
  });
});

describe('a loan file starts with the mobile number only', () => {
  it('never sends the waiting text as a name, then takes the name from PAN and Aadhaar', async () => {
    const auth = { Authorization: `Bearer ${signAccessToken({ retailerId: 1, retailerCode: 'NDP-R-1045' })}` };
    store.verifyTokens.push({ tokenHash: sha256('tok-mob'), purpose: 'CUSTOMER_CONSENT', mobile_hash: sha256('9811117777'), mobile_masked: 'XXXXXX7777' });
    const created = await request(app).post('/api/v1/loans').set(auth).set('Idempotency-Key', 'mb-1').send({ verificationToken: 'tok-mob' });
    expect(created.status).toBe(201);
    expect(created.body.data.customerName).toBe('New customer');
    const base = `/api/v1/loans/${created.body.data.fileNo}`;
    const pan = (key, body) => request(app).post(`${base}/kyc/pan`).set(auth).set('Idempotency-Key', key).send({ pan: 'ABCDE1234F', ...body });

    store.vendorOverrides['pan.verify'] = (p) =>
      p.name ? { ok: true, vendor: 'digio', data: { panName: p.name, dob: p.dob } } : { ok: false, status: 422, code: 'PAN_DETAILS_REQUIRED', message: 'Enter details' };
    expect((await pan('mb-2', {})).body.code).toBe('PAN_DETAILS_REQUIRED');
    expect(store.vendorCalls.at(-1).payload).toEqual({ pan: 'ABCDE1234F' });
    expect((await pan('mb-3', { name: 'RAMESH SHARMA', dob: '1990-05-14' })).status).toBe(200);
    expect(store.loans[0].customer_name).toBe('RAMESH SHARMA');

    await request(app).post(`${base}/kyc/digilocker`).set(auth).set('Idempotency-Key', 'mb-4').send({ redirectUrl: `${env.CORS_ORIGINS[0]}/kyc-return` });
    store.vendorOverrides['digilocker.status'] = () => ({ ok: true, vendor: 'digio', data: { status: 'DONE', name: 'Ramesh K Sharma', dob: '1990-05-14', last4: '7777' } });
    expect((await request(app).get(`${base}/kyc/digilocker/dl-1`).set(auth)).body.data.status).toBe('DONE');
    expect(store.loans[0].customer_name).toBe('Ramesh K Sharma');
  });
});

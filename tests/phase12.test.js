import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  decryptAtRest,
  emiFor,
  encryptAtRest,
  fuzzyNameScore,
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
  createKycSession: vi.fn(async (s) => { store.kycSessions.push({ ...s, kyc_session_id: s.kycSessionId, owner_type: s.ownerType, owner_ref: s.ownerRef }); }),
  getKycSession: vi.fn(async (id) => store.kycSessions.find((s) => s.kyc_session_id === id) || null),
  updateKycSessionStatus: vi.fn(async ({ kycSessionId, status }) => {
    const s = store.kycSessions.find((x) => x.kyc_session_id === kycSessionId);
    if (s) s.status = status;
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
import { signAccessToken } from '../src/middleware/auth.js';
import { clearMemoryIdempotency } from '../src/middleware/idempotency.js';

const app = createApp();
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

beforeEach(() => {
  clearMemoryIdempotency();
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

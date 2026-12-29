import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { env } from '../src/config/env.js';

const store = vi.hoisted(() => ({
  loans: [],
  esignSessions: [],
  mandates: [],
  locks: [],
  tickets: [],
  verifyTokens: [],
  loanEvents: [],
}));

vi.mock('../src/integrations/gateway.js', () => ({
  callVendor: vi.fn(async (service, payload) => {
    switch (service) {
      case 'esign.start':
        return { ok: true, vendor: 'digio', vendorRef: 'dg-es-1', data: { esignSessionId: 'es-1', status: 'OTP_SENT' } };
      case 'esign.verify':
        return { ok: true, vendor: 'digio', vendorRef: 'dg-es-1', data: { signed: true, refId: 'REF-ES-1' } };
      case 'mandate.initiate':
        return { ok: true, vendor: 'digio', vendorRef: 'dg-m-1', data: { mandateId: `mnd-${store.mandates.length + 1}`, method: payload.method, status: 'PENDING', authUrl: 'https://example.invalid/auth' } };
      case 'mandate.status':
        return { ok: true, vendor: 'digio', vendorRef: 'dg-m-1', data: { method: payload.method, status: 'ACTIVE', umrn: 'UMRN123456' } };
      case 'lock.register':
        return { ok: true, vendor: 'rocketpay', vendorRef: 'rp-1', data: { deviceId: 'dev-rp-1', imei1: payload.imei1, stage: 'REGISTERED', enrolQrUrl: 'https://example.invalid/qr' } };
      case 'lock.status':
        return { ok: true, vendor: 'rocketpay', vendorRef: 'rp-1', data: { stage: 'ENROLLED', policy: 'Namra Standard EMI Lock' } };
      default:
        return { ok: false, status: 503, code: 'SERVICE_BUSY', message: 'Service busy' };
    }
  }),
}));

vi.mock('../src/integrations/routeStore.js', async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    writeVendorCallLog: vi.fn(async () => {}),
  };
});

vi.mock('../src/repositories/authRepo.js', async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    findValidVerificationToken: vi.fn(async () => null),
    getTokenState: vi.fn(async () => ({ token_version: 0, is_active: 1, status: 'APPROVED' })),
  };
});

vi.mock('../src/repositories/workspaceRepo.js', () => ({
  getFileForRetailer: vi.fn(async ({ retailerId, fileNo }) =>
    store.loans.find((l) => l.retailer_id === retailerId && l.file_no === fileNo) || null,
  ),
  listFilesForRetailer: vi.fn(async () => []),
  getDashboardData: vi.fn(async () => ({ activeFiles: [], unreadCount: 0, metrics: {} })),
  listNotificationsForRetailer: vi.fn(async () => []),
  listProducts: vi.fn(async () => []),
  listSchemes: vi.fn(async () => []),
  getProductById: vi.fn(async () => null),
}));

vi.mock('../src/repositories/onboardingRepo.js', () => ({
  createEsignSession: vi.fn(async (s) => {
    store.esignSessions.push({
      esign_session_id: s.esignSessionId,
      owner_type: s.ownerType,
      owner_ref: s.ownerRef,
      status: s.status,
    });
  }),
  getEsignSession: vi.fn(async (id) => store.esignSessions.find((s) => s.esign_session_id === id) || null),
  createKycSession: vi.fn(async () => {}),
  getKycSession: vi.fn(async () => null),
  updateKycSessionStatus: vi.fn(async () => {}),
  savePhotoMetadata: vi.fn(async () => {}),
}));

vi.mock('../src/repositories/loanRepo.js', () => ({
  appendLoanEvent: vi.fn(async (ev) => { store.loanEvents.push(ev); }),
  updateLoanFileFields: vi.fn(async ({ fileNo, retailerId, fields }) => {
    const row = store.loans.find((l) => l.file_no === fileNo && l.retailer_id === retailerId);
    if (!row) return null;
    for (const [k, v] of Object.entries(fields)) {
      row[k] = Array.isArray(v) && v.length === 2 ? v[1] : v;
    }
    return row;
  }),
  findActiveLoanByMobileHash: vi.fn(async () => null),
  createLoanFileRow: vi.fn(async () => null),
  findDuplicateImei: vi.fn(async () => null),
  getRecentCreditCheck: vi.fn(async () => null),
  getCreditPolicies: vi.fn(async () => []),
  insertCreditCheck: vi.fn(async () => ({ checked_at: new Date() })),
}));

vi.mock('../src/repositories/phase13Repo.js', () => ({
  updateLoanEsignSigned: vi.fn(async ({ fileNo, esignSessionId, refId }) => {
    const s = store.esignSessions.find((x) => x.esign_session_id === esignSessionId);
    if (s) s.status = 'SIGNED';
    const l = store.loans.find((x) => x.file_no === fileNo);
    const signedAt = new Date();
    if (l) {
      l.esign_signed = 1;
      l.esign_signed_at = signedAt;
      l.esign_ref_id = refId;
      l.current_step = Math.max(l.current_step, 8);
    }
    return { signedAt, file: l };
  }),
  getActiveOrPendingMandates: vi.fn(async (fileNo) =>
    store.mandates.filter((m) => m.file_no === fileNo && ['PENDING', 'ACTIVE'].includes(m.status)),
  ),
  cancelPendingMandates: vi.fn(async (fileNo) => {
    for (const m of store.mandates) {
      if (m.file_no === fileNo && m.status === 'PENDING') m.status = 'CANCELLED';
    }
  }),
  createMandateRow: vi.fn(async (m) => {
    const row = { mandate_id: m.mandateId, file_no: m.fileNo, method: m.method, status: m.status, umrn: m.umrn };
    store.mandates.push(row);
    return row;
  }),
  getMandateRow: vi.fn(async (id) => store.mandates.find((m) => m.mandate_id === id) || null),
  updateMandateStatusRow: vi.fn(async ({ mandateId, fileNo, status, umrn, reason }) => {
    const m = store.mandates.find((x) => x.mandate_id === mandateId);
    if (m) {
      m.status = status;
      if (umrn) m.umrn = umrn;
      if (reason) m.reason = reason;
    }
    if (fileNo) {
      const l = store.loans.find((x) => x.file_no === fileNo);
      if (l) {
        l.mandate_status = status;
        if (umrn) l.mandate_umrn = umrn;
        if (status === 'ACTIVE') l.current_step = Math.max(l.current_step, 9);
      }
    }
    return new Date();
  }),
  upsertLockDeviceRow: vi.fn(async (d) => {
    store.locks = store.locks.filter((x) => x.file_no !== d.fileNo);
    store.locks.push({ file_no: d.fileNo, device_id: d.deviceId, imei1: d.imei1, stage: d.stage, policy_name: 'Namra Standard EMI Lock' });
  }),
  getLockDeviceByFile: vi.fn(async (fileNo) => store.locks.find((x) => x.file_no === fileNo) || null),
  markLockEnrolled: vi.fn(async ({ fileNo, stage }) => {
    const d = store.locks.find((x) => x.file_no === fileNo);
    if (d) d.stage = stage;
    const l = store.loans.find((x) => x.file_no === fileNo);
    if (l && stage === 'ENROLLED') {
      l.lock_enrolled = 1;
      l.current_step = Math.max(l.current_step, 10);
    }
    return new Date();
  }),
  listTicketsForRetailer: vi.fn(async ({ retailerId, status }) =>
    store.tickets.filter((t) => t.retailer_id === retailerId && (!status || t.status === status)),
  ),
  getTicketForRetailer: vi.fn(async ({ retailerId, ticketId }) =>
    store.tickets.find((t) => t.retailer_id === retailerId && t.id === ticketId) || null,
  ),
  createTicketRow: vi.fn(async (t) => {
    const row = {
      id: t.ticketId,
      retailer_id: t.retailerId,
      subject: t.subject,
      category: t.category,
      fileNo: t.fileNo || null,
      description: t.description,
      status: 'pending',
      statusLabel: 'Open',
      messages: [{ from: 'me', text: t.description, at: new Date().toISOString() }],
    };
    store.tickets.push(row);
    return row;
  }),
  addTicketMessageRow: vi.fn(async ({ retailerId, ticketId, text }) => {
    const t = store.tickets.find((x) => x.retailer_id === retailerId && x.id === ticketId);
    if (!t) return null;
    t.messages.push({ from: 'me', text, at: new Date().toISOString() });
    return t;
  }),
  updateTicketStatusRow: vi.fn(async ({ retailerId, ticketId, status }) => {
    const t = store.tickets.find((x) => x.retailer_id === retailerId && x.id === ticketId);
    if (!t) return null;
    t.status = status;
    t.statusLabel = status === 'approved' ? 'Resolved' : 'Open';
    return t;
  }),
}));

import { createApp } from '../src/app.js';
import { signAccessToken, signOnboardingToken } from '../src/middleware/auth.js';
import { clearMemoryIdempotency } from '../src/middleware/idempotency.js';
import { clearWebhookDedupeForTest } from '../src/routes/webhooks.routes.js';

const app = createApp();

beforeEach(() => {
  clearMemoryIdempotency();
  clearWebhookDedupeForTest();
  store.loans = [
    {
      file_no: 'NDP-5001',
      retailer_id: 1,
      customer_name: 'Rajesh Kumar',
      mobile_masked: 'XXXXXX1024',
      pan: 'ABCDE1024F',
      aadhaar_last4: '2341',
      product_name: 'Samsung Galaxy A15 5G',
      price: 17999,
      down_payment: 3600,
      loan_amount: 14399,
      tenure_months: 9,
      interest_rate_pa: 19,
      emi_amount: 1729,
      processing_fee: 499,
      processing_gst: 90,
      imei1: '860000000000017',
      imei_verified: 1,
      esign_signed: 0,
      current_step: 7,
      status: 'pending',
    },
  ];
  store.esignSessions = [];
  store.mandates = [];
  store.locks = [];
  store.tickets = [];
  store.loanEvents = [];
  env.WEBHOOK_SECRET = '';
});

describe('Security: REGISTER / onboarding token isolation', () => {
  it('rejects both signed onboarding JWT and raw REGISTER verificationToken on every non-onboarding route', async () => {
    const onbJwt = signOnboardingToken({ draftId: 1, mobileHash: 'a'.repeat(64), mobileMasked: 'XXXXXX1111' });
    const rawRegToken = 'vt_register_only_token';

    const protectedRoutes = [
      ['get', '/api/v1/auth/session'],
      ['get', '/api/v1/retailer/profile'],
      ['get', '/api/v1/dashboard'],
      ['get', '/api/v1/files'],
      ['get', '/api/v1/files/NDP-5001'],
      ['get', '/api/v1/notifications'],
      ['get', '/api/v1/products'],
      ['get', '/api/v1/schemes'],
      ['get', '/api/v1/loans/NDP-5001'],
      ['post', '/api/v1/loans'],
      ['get', '/api/v1/tickets'],
      ['post', '/api/v1/tickets'],
    ];

    for (const tok of [onbJwt, rawRegToken]) {
      for (const [method, path] of protectedRoutes) {
        const res = await request(app)[method](path).set('Authorization', `Bearer ${tok}`);
        expect(res.status, `${method.toUpperCase()} ${path} should reject onboarding token`).toBe(401);
        expect(res.body.ok).toBe(false);
      }
    }
  });
});

describe('Phase 13 documents (PDF), e-Sign, mandate, lock, support & webhooks', () => {
  it('serves real PDF documents, completes e-Sign, enforces single active mandate, and enrolls device lock', async () => {
    const hdr = { Authorization: `Bearer ${signAccessToken({ retailerId: 1, retailerCode: 'NDP-R-1045' })}` };

    // Documents list + PDF binary check
    const docs = await request(app).get('/api/v1/loans/NDP-5001/documents').set(hdr);
    expect(docs.status).toBe(200);
    expect(docs.body.data.map((d) => d.type)).toEqual(['KFS', 'SANCTION', 'AGREEMENT']);

    const pdf = await request(app)
      .get(docs.body.data[0].url)
      .set(hdr)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.body.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    // Mandate blocked before e-Sign
    const mEarly = await request(app)
      .post('/api/v1/loans/NDP-5001/mandate')
      .set(hdr)
      .set('Idempotency-Key', 'm-early')
      .send({ method: 'UPI_AUTOPAY' });
    expect(mEarly.status).toBe(409);

    // e-Sign start + verify + status
    const es1 = await request(app).post('/api/v1/loans/NDP-5001/esign').set(hdr).set('Idempotency-Key', 'es-1');
    expect(es1.status).toBe(200);
    const esV = await request(app)
      .post('/api/v1/loans/NDP-5001/esign/verify')
      .set(hdr)
      .set('Idempotency-Key', 'es-2')
      .send({ esignSessionId: es1.body.data.esignSessionId, otp: '123456' });
    expect(esV.status).toBe(200);
    expect(esV.body.data.signed).toBe(true);

    const esStat = await request(app)
      .get(`/api/v1/loans/NDP-5001/esign/${es1.body.data.esignSessionId}`)
      .set(hdr);
    expect(esStat.body.data.status).toBe('SIGNED');

    // Mandate initiate twice -> first PENDING is cancelled (single active rule)
    const m1 = await request(app)
      .post('/api/v1/loans/NDP-5001/mandate')
      .set(hdr)
      .set('Idempotency-Key', 'm-1')
      .send({ method: 'UPI_AUTOPAY' });
    const m2 = await request(app)
      .post('/api/v1/loans/NDP-5001/mandate')
      .set(hdr)
      .set('Idempotency-Key', 'm-2')
      .send({ method: 'ENACH' });
    expect(store.mandates.find((m) => m.mandate_id === m1.body.data.mandateId).status).toBe('CANCELLED');
    const m2Stat = await request(app)
      .get(`/api/v1/loans/NDP-5001/mandate/${m2.body.data.mandateId}`)
      .set(hdr);
    expect(m2Stat.body.data.status).toBe('ACTIVE');
    expect(m2Stat.body.data.umrn).toBe('UMRN123456');

    // Lock register + status
    const lk1 = await request(app).post('/api/v1/loans/NDP-5001/lock').set(hdr).set('Idempotency-Key', 'lk-1');
    expect(lk1.status).toBe(200);
    const lkStat = await request(app).get('/api/v1/loans/NDP-5001/lock').set(hdr);
    expect(lkStat.body.data.stage).toBe('ENROLLED');
    expect(store.loans[0].current_step).toBe(10);
  });

  it('supports tickets CRUD, live-only photo check, and retailer scoping', async () => {
    const hdrA = { Authorization: `Bearer ${signAccessToken({ retailerId: 1, retailerCode: 'NDP-R-1045' })}` };
    const hdrB = { Authorization: `Bearer ${signAccessToken({ retailerId: 2, retailerCode: 'NDP-R-2001' })}` };

    const created = await request(app)
      .post('/api/v1/tickets')
      .set(hdrA)
      .send({ category: 'Payout', subject: 'UTR check', description: 'Please share UTR', fileNo: 'NDP-5001' });
    expect(created.status).toBe(201);
    const tid = created.body.data.id;

    // Retailer B cannot see Retailer A's ticket
    expect((await request(app).get(`/api/v1/tickets/${tid}`).set(hdrB)).status).toBe(404);

    // Reply + close + reject invalid status
    const reply = await request(app).post(`/api/v1/tickets/${tid}/messages`).set(hdrA).send({ text: 'Following up' });
    expect(reply.body.data.messages).toHaveLength(2);
    expect((await request(app).post(`/api/v1/tickets/${tid}/status`).set(hdrA).send({ status: 'process' })).status).toBe(400);
    const closed = await request(app).post(`/api/v1/tickets/${tid}/status`).set(hdrA).send({ status: 'approved' });
    expect(closed.body.data.status).toBe('approved');

    // Non-live photo rejected
    const badPhoto = await request(app)
      .post('/api/v1/tickets')
      .set(hdrA)
      .field('category', 'Lock')
      .field('subject', 'QR issue')
      .field('capturedLive', 'false')
      .attach('photo', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { filename: 'q.jpg', contentType: 'image/jpeg' });
    expect(badPhoto.status).toBe(400);
  });

  it('verifies webhook HMAC signature, dedupes duplicates, and ignores late ACTIVE mandate webhook', async () => {
    const secret = 'test-webhook-secret';
    const whApp = createApp({ webhookSecret: secret });
    const body = { eventId: 'evt-1', mandateId: 'mnd-old', status: 'ACTIVE', umrn: 'UMRN_LATE' };
    const raw = JSON.stringify(body);
    const sig = crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');

    store.mandates = [
      { mandate_id: 'mnd-old', file_no: 'NDP-5001', method: 'UPI_AUTOPAY', status: 'CANCELLED', umrn: null },
      { mandate_id: 'mnd-new', file_no: 'NDP-5001', method: 'ENACH', status: 'ACTIVE', umrn: 'UMRN_CURRENT' },
    ];
    store.loans[0].mandate_umrn = 'UMRN_CURRENT';

    // Invalid signature -> 401
    const bad = await request(whApp)
      .post('/api/v1/webhooks/mandate/digio')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', 'bad-sig')
      .send(raw);
    expect(bad.status).toBe(401);

    // Valid signature -> fast 200
    const ok = await request(whApp)
      .post('/api/v1/webhooks/mandate/digio')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', sig)
      .send(raw);
    expect(ok.status).toBe(200);
    expect(ok.body.data.received).toBe(true);

    // Wait one tick for background setImmediate handler
    await new Promise((r) => setTimeout(r, 30));
    expect(store.loans[0].mandate_umrn).toBe('UMRN_CURRENT'); // NOT overwritten by late event!

    // Duplicate eventId -> duplicate: true
    const dup = await request(whApp)
      .post('/api/v1/webhooks/mandate/digio')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', sig)
      .send(raw);
    expect(dup.status).toBe(200);
    expect(dup.body.data.duplicate).toBe(true);
  });
});

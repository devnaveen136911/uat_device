import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

// In-memory store backing mocked repositories so tests verify full Phase 10 logic
// deterministically without mutating the developer's live MSSQL database.
const state = vi.hoisted(() => ({
  retailers: [],
  auths: [],
  refreshTokens: [],
  otps: [],
  files: [],
  notifications: [],
  products: [],
  schemes: [],
  lastOtpPlain: null,
}));

vi.mock('../src/integrations/gateway.js', () => ({
  callVendor: vi.fn(async (service, payload) => {
    if (service === 'otp') {
      state.lastOtpPlain = payload.otp;
      return { ok: true, data: { sent: true, channel: 'SMS', vendor: 'fake' } };
    }
    return { ok: false, code: 'NOT_IMPLEMENTED', message: 'Not implemented' };
  }),
}));

vi.mock('../src/repositories/authRepo.js', () => {
  const joinRetailer = (auth) => {
    const r = state.retailers.find((x) => x.retailer_id === auth.retailer_id);
    if (!r) return null;
    return {
      ...r,
      ...auth,
      is_locked: auth.locked_until && auth.locked_until > Date.now() ? 1 : 0,
    };
  };

  return {
    findAuthByIdentifier: vi.fn(async ({ loginId, mobileHash }) => {
      const hit = state.auths.find((a) => {
        const r = state.retailers.find((x) => x.retailer_id === a.retailer_id);
        return (
          a.login_id === loginId ||
          r?.retailer_code === loginId ||
          (mobileHash && r?.mobile_hash === mobileHash)
        );
      });
      return hit ? joinRetailer(hit) : null;
    }),
    findAuthByDeviceId: vi.fn(async (deviceId) => {
      const hit = state.auths.find((a) => a.device_id === deviceId && a.mpin_hash);
      return hit ? joinRetailer(hit) : null;
    }),
    findAuthByMobileHash: vi.fn(async (mobileHash) => {
      const r = state.retailers.find((x) => x.mobile_hash === mobileHash);
      if (!r) return null;
      const a = state.auths.find((x) => x.retailer_id === r.retailer_id);
      return a ? joinRetailer(a) : null;
    }),
    getTokenState: vi.fn(async (retailerId) => {
      const a = state.auths.find((x) => x.retailer_id === retailerId);
      const r = state.retailers.find((x) => x.retailer_id === retailerId);
      if (!a || !r) return null;
      return { token_version: a.token_version, is_active: a.is_active, status: r.status };
    }),
    getRetailerById: vi.fn(async (retailerId) => {
      return state.retailers.find((x) => x.retailer_id === retailerId) || null;
    }),
    recordFailedLogin: vi.fn(async (authId, maxAttempts = 5, lockMinutes = 15) => {
      const a = state.auths.find((x) => x.auth_id === authId);
      a.failed_attempts += 1;
      if (a.failed_attempts >= maxAttempts) {
        a.locked_until = Date.now() + lockMinutes * 60 * 1000;
      }
      return { failed_attempts: a.failed_attempts, is_locked: a.locked_until > Date.now() ? 1 : 0 };
    }),
    recordSuccessfulLogin: vi.fn(async (authId) => {
      const a = state.auths.find((x) => x.auth_id === authId);
      a.failed_attempts = 0;
      a.locked_until = null;
      a.last_login_at = new Date();
    }),
    createRefreshToken: vi.fn(async ({ retailerId, deviceId, tokenHash, expiresDays }) => {
      state.refreshTokens.push({
        token_id: state.refreshTokens.length + 1,
        retailer_id: retailerId,
        device_id: deviceId,
        token_hash: tokenHash,
        expires_at: Date.now() + expiresDays * 86400 * 1000,
        revoked_at: null,
        replaced_by_hash: null,
      });
    }),
    findRefreshToken: vi.fn(async (tokenHash) => {
      const t = state.refreshTokens.find((x) => x.token_hash === tokenHash);
      if (!t) return null;
      const a = state.auths.find((x) => x.retailer_id === t.retailer_id);
      const r = state.retailers.find((x) => x.retailer_id === t.retailer_id);
      return {
        ...t,
        is_expired: t.expires_at <= Date.now() ? 1 : 0,
        login_id: a.login_id,
        token_version: a.token_version,
        is_active: a.is_active,
        retailer_code: r.retailer_code,
        status: r.status,
      };
    }),
    rotateRefreshToken: vi.fn(async ({ oldTokenHash, newTokenHash, retailerId, deviceId, expiresDays }) => {
      const old = state.refreshTokens.find((x) => x.token_hash === oldTokenHash && !x.revoked_at);
      if (!old) return false;
      old.revoked_at = new Date();
      old.replaced_by_hash = newTokenHash;
      state.refreshTokens.push({
        token_id: state.refreshTokens.length + 1,
        retailer_id: retailerId,
        device_id: deviceId,
        token_hash: newTokenHash,
        expires_at: Date.now() + expiresDays * 86400 * 1000,
        revoked_at: null,
        replaced_by_hash: null,
      });
      return true;
    }),
    revokeRefreshToken: vi.fn(async (tokenHash) => {
      const t = state.refreshTokens.find((x) => x.token_hash === tokenHash && !x.revoked_at);
      if (t) t.revoked_at = new Date();
    }),
    revokeAllRetailerRefreshTokens: vi.fn(async (retailerId) => {
      for (const t of state.refreshTokens) {
        if (t.retailer_id === retailerId && !t.revoked_at) t.revoked_at = new Date();
      }
    }),
    countRecentOtps: vi.fn(async (mobileHash, windowMin = 10) => {
      const cutoff = Date.now() - windowMin * 60 * 1000;
      return state.otps.filter((o) => o.mobile_hash === mobileHash && o.created_at >= cutoff).length;
    }),
    insertOtpRequest: vi.fn(async (o) => {
      state.otps.push({
        otp_id: state.otps.length + 1,
        otp_ref: o.otpRef,
        mobile_hash: o.mobileHash,
        mobile_masked: o.mobileMasked,
        purpose: o.purpose,
        otp_hash: o.otpHash,
        channel: o.channel,
        attempts: 0,
        locked_until: null,
        expires_at: Date.now() + o.expiresSec * 1000,
        verified_at: null,
        verification_token_hash: null,
        token_expires_at: null,
        created_at: Date.now(),
      });
    }),
    findOtpByRef: vi.fn(async (otpRef) => {
      const o = state.otps.find((x) => x.otp_ref === otpRef);
      if (!o) return null;
      return {
        ...o,
        is_locked: o.locked_until && o.locked_until > Date.now() ? 1 : 0,
        is_expired: o.expires_at <= Date.now() ? 1 : 0,
      };
    }),
    recordFailedOtpAttempt: vi.fn(async (otpId, maxAttempts = 5, lockMinutes = 15) => {
      const o = state.otps.find((x) => x.otp_id === otpId);
      o.attempts += 1;
      if (o.attempts >= maxAttempts) {
        o.locked_until = Date.now() + lockMinutes * 60 * 1000;
      }
      return { attempts: o.attempts, is_locked: o.locked_until > Date.now() ? 1 : 0 };
    }),
    markOtpVerified: vi.fn(async ({ otpId, verificationTokenHash, tokenTtlSec = 300 }) => {
      const o = state.otps.find((x) => x.otp_id === otpId);
      o.verified_at = new Date();
      o.verification_token_hash = verificationTokenHash;
      o.token_expires_at = Date.now() + tokenTtlSec * 1000;
    }),
    findValidVerificationToken: vi.fn(async (tokenHash, purpose) => {
      return (
        state.otps.find(
          (o) =>
            o.verification_token_hash === tokenHash &&
            o.purpose === purpose &&
            o.verified_at &&
            o.token_expires_at > Date.now(),
        ) || null
      );
    }),
    resetPasswordAndInvalidateSessions: vi.fn(async ({ otpId, retailerId, passwordHash }) => {
      const a = state.auths.find((x) => x.retailer_id === retailerId);
      a.password_hash = passwordHash;
      a.token_version += 1;
      a.failed_attempts = 0;
      a.locked_until = null;
      for (const t of state.refreshTokens) {
        if (t.retailer_id === retailerId && !t.revoked_at) t.revoked_at = new Date();
      }
      const o = state.otps.find((x) => x.otp_id === otpId);
      o.token_expires_at = Date.now() - 1000;
    }),
  };
});

vi.mock('../src/repositories/workspaceRepo.js', () => ({
  listFilesForRetailer: vi.fn(async ({ retailerId, status, q }) => {
    return state.files.filter((f) => {
      if (f.retailer_id !== retailerId) return false;
      if (status && f.status !== status) return false;
      if (q) {
        const needle = q.toLowerCase();
        return (
          f.file_no.toLowerCase().includes(needle) ||
          f.customer_name.toLowerCase().includes(needle) ||
          (f.product_name || '').toLowerCase().includes(needle)
        );
      }
      return true;
    });
  }),
  getFileForRetailer: vi.fn(async ({ retailerId, fileNo }) => {
    return state.files.find((f) => f.retailer_id === retailerId && f.file_no === fileNo) || null;
  }),
  getDashboardData: vi.fn(async (retailerId) => {
    const mine = state.files.filter((f) => f.retailer_id === retailerId);
    const activeFiles = mine.filter((f) => f.status === 'pending' || f.status === 'process');
    const approvedFiles = mine.filter((f) => f.status === 'approved');
    const unreadCount = state.notifications.filter(
      (n) => n.retailer_id === retailerId && !n.is_read,
    ).length;
    return {
      activeFiles,
      unreadCount,
      metrics: {
        totalFiles: mine.length,
        disbursedTotal: approvedFiles.reduce((s, f) => s + Number(f.loan_amount || 0), 0),
        inProgress: activeFiles.length,
        approved: approvedFiles.length,
      },
    };
  }),
  listNotificationsForRetailer: vi.fn(async ({ retailerId, unreadOnly }) => {
    return state.notifications.filter(
      (n) => n.retailer_id === retailerId && (!unreadOnly || !n.is_read),
    );
  }),
  markAllNotificationsReadForRetailer: vi.fn(async (retailerId) => {
    for (const n of state.notifications) {
      if (n.retailer_id === retailerId) n.is_read = 1;
    }
    return state.notifications.filter((n) => n.retailer_id === retailerId);
  }),
  markNotificationReadForRetailer: vi.fn(async ({ retailerId, notificationId }) => {
    const hit = state.notifications.find(
      (n) => n.retailer_id === retailerId && String(n.notification_id) === String(notificationId),
    );
    if (hit) hit.is_read = 1;
    return state.notifications.filter((n) => n.retailer_id === retailerId);
  }),
  listProducts: vi.fn(async ({ brand, q }) => {
    return state.products.filter((p) => {
      if (brand && p.brand !== brand) return false;
      if (q) {
        const needle = q.toLowerCase();
        return (
          p.brand.toLowerCase().includes(needle) || p.model.toLowerCase().includes(needle)
        );
      }
      return true;
    });
  }),
  getProductById: vi.fn(async (id) => state.products.find((p) => p.product_id === id) || null),
  listSchemes: vi.fn(async () => state.schemes),
}));

import { createApp } from '../src/app.js';
import { sha256 } from '../src/utils/crypto.js';
import { clearMemoryIdempotency } from '../src/middleware/idempotency.js';

const app = createApp({
  tokenStateChecker: async (retailerId) => {
    const a = state.auths.find((x) => x.retailer_id === retailerId);
    const r = state.retailers.find((x) => x.retailer_id === retailerId);
    if (!a || !r) return null;
    return { token_version: a.token_version, is_active: a.is_active, status: r.status };
  },
});

const PASSWORD_HASH = bcrypt.hashSync('DemoPass@123', 4);
const MPIN_HASH_A = bcrypt.hashSync('1234', 4);

function extractCookieValue(setCookieHeader, name) {
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader].filter(Boolean);
  for (const line of arr) {
    if (line.startsWith(`${name}=`)) return line.split(';')[0];
  }
  return null;
}

beforeEach(() => {
  clearMemoryIdempotency();
  state.lastOtpPlain = null;
  state.refreshTokens = [];
  state.otps = [];

  state.retailers = [
    {
      retailer_id: 1,
      retailer_code: 'NDP-R-1045',
      shop_name: 'Shree Sai Mobile Point',
      owner_name: 'Ramesh Sharma',
      mobile_hash: sha256('9876544321'),
      mobile_masked: 'XXXXXX4321',
      email: 'shreesai.demo@example.com',
      has_gst: 1,
      gstin: '24ABCDE1234F1Z5',
      pan: 'ABCDE1234F',
      aadhaar_last4: '7890',
      city: 'Ahmedabad',
      state: 'Gujarat',
      bank_name: 'State Bank of India',
      bank_ifsc: 'SBIN0001234',
      bank_account_last4: '4521',
      rm_name: 'Amit Patel',
      rm_phone_display: 'XXXXXX1122',
      status: 'APPROVED',
      agreement_signed: 1,
    },
    {
      retailer_id: 2,
      retailer_code: 'NDP-R-2001',
      shop_name: 'Bharat Telecom Demo',
      owner_name: 'Suresh Desai',
      mobile_hash: sha256('9876549999'),
      mobile_masked: 'XXXXXX9999',
      email: 'bharat.demo@example.com',
      has_gst: 1,
      gstin: '24XYZAB5678G1Z9',
      pan: 'XYZAB5678G',
      aadhaar_last4: '4321',
      city: 'Surat',
      state: 'Gujarat',
      bank_name: 'HDFC Bank',
      bank_ifsc: 'HDFC0001234',
      bank_account_last4: '8822',
      rm_name: 'Priya Nair',
      rm_phone_display: 'XXXXXX3344',
      status: 'APPROVED',
      agreement_signed: 1,
    },
  ];

  state.auths = [
    {
      auth_id: 1,
      retailer_id: 1,
      login_id: 'NDP-R-1045',
      password_hash: PASSWORD_HASH,
      mpin_hash: MPIN_HASH_A,
      device_id: 'pwa-web',
      token_version: 0,
      failed_attempts: 0,
      locked_until: null,
      is_active: 1,
    },
    {
      auth_id: 2,
      retailer_id: 2,
      login_id: 'NDP-R-2001',
      password_hash: PASSWORD_HASH,
      mpin_hash: null,
      device_id: null,
      token_version: 0,
      failed_attempts: 0,
      locked_until: null,
      is_active: 1,
    },
  ];

  state.files = [
    {
      file_no: 'NDP-4821',
      retailer_id: 1,
      customer_name: 'Rajesh Kumar',
      mobile_masked: 'XXXXXX1024',
      product_name: 'Samsung Galaxy A15 5G',
      price: 17999,
      loan_amount: 14399,
      status: 'pending',
      status_label: 'IMEI pending',
      next_action: 'Scan & verify IMEI',
      current_step: 6,
      created_at: new Date(),
      updated_at: new Date(),
    },
    {
      file_no: 'NDP-4808',
      retailer_id: 1,
      customer_name: 'Kavita Patel',
      mobile_masked: 'XXXXXX6420',
      product_name: 'Samsung Galaxy M35 5G',
      price: 19999,
      loan_amount: 15999,
      status: 'approved',
      status_label: 'Paid',
      next_action: 'View payout details',
      current_step: 15,
      created_at: new Date(),
      updated_at: new Date(),
    },
    {
      file_no: 'NDP-9001',
      retailer_id: 2,
      customer_name: 'Vikram Solanki',
      mobile_masked: 'XXXXXX9001',
      product_name: 'OnePlus Nord CE4 Lite 5G',
      price: 20999,
      loan_amount: 16799,
      status: 'pending',
      status_label: 'IMEI pending',
      next_action: 'Scan & verify IMEI',
      current_step: 6,
      created_at: new Date(),
      updated_at: new Date(),
    },
  ];

  state.notifications = [
    { notification_id: 1, retailer_id: 1, title: 'N1', body: 'Body 1', link: '/files/NDP-4821', is_read: 0, created_at: new Date() },
    { notification_id: 2, retailer_id: 1, title: 'N2', body: 'Body 2', link: null, is_read: 1, created_at: new Date() },
    { notification_id: 3, retailer_id: 2, title: 'B1', body: 'Secret B', link: null, is_read: 0, created_at: new Date() },
  ];

  state.products = [
    {
      product_id: 'prod-1',
      brand: 'Samsung',
      model: 'Galaxy A15 5G',
      variant: '6 GB / 128 GB',
      device_type: '5G smartphone',
      ram: '6 GB',
      storage: '128 GB',
      camera: '50 MP',
      battery: '5000 mAh',
      display_spec: '6.5" AMOLED',
      processor: 'Dimensity 6100+',
      is_5g: 1,
      price: 17999,
      mrp: 19499,
      colors_json: '["Blue Black"]',
      price_updated_at: new Date(),
    },
  ];

  state.schemes = [
    {
      scheme_id: 'sch-9',
      label: '9 Months',
      tenure_months: 9,
      min_down_pct: 20,
      interest_rate_pa: 19,
      processing_fee: 499,
    },
  ];
});

describe('Phase 10 auth, retailer, dashboard, files, notifications, products', () => {
  it('password login, session, refresh rotation, and logout revocation work end-to-end', async () => {
    const missing = await request(app).post('/api/v1/auth/login').send({ identifier: 'NDP-R-1045' });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('CREDENTIALS_REQUIRED');

    const bad = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'NDP-R-1045', password: 'wrong' });
    expect(bad.status).toBe(401);
    expect(bad.body.code).toBe('CREDENTIALS_INVALID');

    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'NDP-R-1045', password: 'DemoPass@123' });
    expect(login.status).toBe(200);
    expect(login.body.ok).toBe(true);
    expect(login.body.data.accessToken).toBeTruthy();
    expect(login.body.data.retailer.code).toBe('NDP-R-1045');
    expect(login.body.data.retailer.mobileMasked).toBe('XXXXXX4321');
    const cookie1 = extractCookieValue(login.headers['set-cookie'], 'ndp_refresh');
    expect(cookie1).toBeTruthy();

    const sess = await request(app)
      .get('/api/v1/auth/session')
      .set('Authorization', `Bearer ${login.body.data.accessToken}`);
    expect(sess.status).toBe(200);
    expect(sess.body.data.authenticated).toBe(true);
    expect(sess.body.data.method).toBe('password');

    const refresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie1);
    expect(refresh.status).toBe(200);
    expect(refresh.body.data.accessToken).toBeTruthy();
    const cookie2 = extractCookieValue(refresh.headers['set-cookie'], 'ndp_refresh');
    expect(cookie2).toBeTruthy();
    expect(cookie2).not.toBe(cookie1);

    // Reusing rotated cookie must fail
    const reuse = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie1);
    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe('TOKEN_EXPIRED');

    // Logout revokes cookie2
    const out = await request(app).post('/api/v1/auth/logout').set('Cookie', cookie2);
    expect(out.status).toBe(200);
    expect(out.body.data.loggedOut).toBe(true);

    const afterLogout = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie2);
    expect(afterLogout.status).toBe(401);
  });

  it('locks password login after 5 failed attempts', async () => {
    for (let i = 0; i < 4; i += 1) {
      const r = await request(app)
        .post('/api/v1/auth/login')
        .send({ identifier: 'NDP-R-1045', password: 'wrong' });
      expect(r.status).toBe(401);
    }
    const fifth = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'NDP-R-1045', password: 'wrong' });
    expect(fifth.status).toBe(422);
    expect(fifth.body.code).toBe('ACCOUNT_LOCKED');
  });

  it('MPIN login works only on the registered device', async () => {
    const wrongDevice = await request(app)
      .post('/api/v1/auth/login/mpin')
      .send({ mpin: '1234', deviceId: 'other-phone' });
    expect(wrongDevice.status).toBe(422);
    expect(wrongDevice.body.code).toBe('DEVICE_NOT_REGISTERED');

    const badMpin = await request(app)
      .post('/api/v1/auth/login/mpin')
      .send({ mpin: '9999', deviceId: 'pwa-web' });
    expect(badMpin.status).toBe(422);
    expect(badMpin.body.code).toBe('MPIN_INVALID');

    const okMpin = await request(app)
      .post('/api/v1/auth/login/mpin')
      .send({ mpin: '1234', deviceId: 'pwa-web' });
    expect(okMpin.status).toBe(200);
    expect(okMpin.body.data.session.method).toBe('mpin');
  });

  it('OTP send/verify enforces no demoOtp, idempotency, 3-per-10min rate limit, and 5-wrong lockout', async () => {
    const send1 = await request(app)
      .post('/api/v1/auth/otp/send')
      .set('Idempotency-Key', 'otp-idem-1')
      .send({ mobile: '9876544321', purpose: 'LOGIN' });
    expect(send1.status).toBe(200);
    expect(send1.body.data.sent).toBe(true);
    expect(send1.body.data.expiresInSec).toBe(300);
    expect(send1.body.data.demoOtp).toBeUndefined();
    const firstRef = send1.body.data.otpRef;
    const firstOtp = state.lastOtpPlain;

    // Idempotent replay returns same otpRef without incrementing OTP count
    const replay = await request(app)
      .post('/api/v1/auth/otp/send')
      .set('Idempotency-Key', 'otp-idem-1')
      .send({ mobile: '9876544321', purpose: 'LOGIN' });
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.body.data.otpRef).toBe(firstRef);
    expect(state.otps.length).toBe(1);

    // Send 2 and 3 allowed
    const send2 = await request(app)
      .post('/api/v1/auth/otp/send')
      .set('Idempotency-Key', 'otp-idem-2')
      .send({ mobile: '9876544321', purpose: 'RESET' });
    expect(send2.status).toBe(200);
    const resetOtp = state.lastOtpPlain;
    const resetRef = send2.body.data.otpRef;

    const send3 = await request(app)
      .post('/api/v1/auth/otp/send')
      .set('Idempotency-Key', 'otp-idem-3')
      .send({ mobile: '9876544321', purpose: 'LOGIN' });
    expect(send3.status).toBe(200);

    // 4th send in 10 min -> 429 RATE_LIMITED
    const send4 = await request(app)
      .post('/api/v1/auth/otp/send')
      .set('Idempotency-Key', 'otp-idem-4')
      .send({ mobile: '9876544321', purpose: 'LOGIN' });
    expect(send4.status).toBe(429);
    expect(send4.body.code).toBe('RATE_LIMITED');

    // 5 wrong attempts on firstRef -> OTP_LOCKED
    for (let i = 0; i < 4; i += 1) {
      const wrong = await request(app)
        .post('/api/v1/auth/otp/verify')
        .send({ otpRef: firstRef, otp: firstOtp === '000000' ? '111111' : '000000' });
      expect(wrong.status).toBe(422);
      expect(wrong.body.code).toBe('OTP_INVALID');
    }
    const locked = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ otpRef: firstRef, otp: firstOtp === '000000' ? '111111' : '000000' });
    expect(locked.status).toBe(422);
    expect(locked.body.code).toBe('OTP_LOCKED');

    // Valid verify on resetRef + password reset invalidates old access tokens
    const oldLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'NDP-R-1045', password: 'DemoPass@123' });
    const oldToken = oldLogin.body.data.accessToken;

    const verified = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ otpRef: resetRef, otp: resetOtp });
    expect(verified.status).toBe(200);
    expect(verified.body.data.verified).toBe(true);
    const vToken = verified.body.data.verificationToken;

    const resetRes = await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ verificationToken: vToken, password: 'NewStrongPassword1!' });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.data.reset).toBe(true);
    expect(resetRes.body.data.mobileMasked).toBe('XXXXXX4321');

    // Old access token must be rejected because token_version incremented
    const stale = await request(app)
      .get('/api/v1/retailer/profile')
      .set('Authorization', `Bearer ${oldToken}`);
    expect(stale.status).toBe(401);
    expect(stale.body.code).toBe('TOKEN_EXPIRED');

    // Reusing verification token fails
    const reuseToken = await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ verificationToken: vToken, password: 'AnotherPassword1!' });
    expect(reuseToken.status).toBe(422);
    expect(reuseToken.body.code).toBe('TOKEN_INVALID');

    // Login with new password succeeds
    const newLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'NDP-R-1045', password: 'NewStrongPassword1!' });
    expect(newLogin.status).toBe(200);
  });

  it('scopes files, dashboard, and notifications strictly to the logged-in retailer', async () => {
    const loginA = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'NDP-R-1045', password: 'DemoPass@123' });
    const tokenA = loginA.body.data.accessToken;

    // Dashboard
    const dash = await request(app)
      .get('/api/v1/dashboard')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(dash.status).toBe(200);
    expect(dash.body.data.metrics.totalFiles).toBe(2);
    expect(dash.body.data.metrics.disbursedTotal).toBe(15999);
    expect(dash.body.data.unreadCount).toBe(1);
    expect(dash.body.data.activeFiles).toHaveLength(1);

    // Retailer A lists only own files (plain array per §14.7)
    const filesA = await request(app)
      .get('/api/v1/files')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(filesA.status).toBe(200);
    expect(Array.isArray(filesA.body.data)).toBe(true);
    expect(filesA.body.data.map((f) => f.fileNo)).not.toContain('NDP-9001');

    // Retailer A cannot read Retailer B's file
    const forbiddenFile = await request(app)
      .get('/api/v1/files/NDP-9001')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(forbiddenFile.status).toBe(404);
    expect(forbiddenFile.body.code).toBe('FILE_NOT_FOUND');

    // Retailer A reads own file detail
    const ownFile = await request(app)
      .get('/api/v1/files/NDP-4821')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(ownFile.status).toBe(200);
    expect(ownFile.body.data.customerName).toBe('Rajesh Kumar');

    // Notifications scoping + mark read
    const notifs = await request(app)
      .get('/api/v1/notifications')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(notifs.body.data).toHaveLength(2);
    expect(notifs.body.data.some((n) => n.title === 'B1')).toBe(false);

    // Attempting to mark B's notification read does not change B's notification
    await request(app)
      .post('/api/v1/notifications/3/read')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(state.notifications.find((n) => n.notification_id === 3).is_read).toBe(0);

    // Mark all read for A
    const readAll = await request(app)
      .post('/api/v1/notifications/read-all')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(readAll.status).toBe(200);
    expect(readAll.body.data.every((n) => n.read === true)).toBe(true);
    expect(state.notifications.find((n) => n.notification_id === 3).is_read).toBe(0);
  });

  it('serves retailer profile, products, and schemes matching PWA shapes', async () => {
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'NDP-R-1045', password: 'DemoPass@123' });
    const token = login.body.data.accessToken;

    const prof = await request(app)
      .get('/api/v1/retailer/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(prof.status).toBe(200);
    expect(prof.body.data.code).toBe('NDP-R-1045');
    expect(prof.body.data.bank.accountLast4).toBe('4521');
    expect(prof.body.data.rm.initials).toBe('AP');

    const prods = await request(app)
      .get('/api/v1/products?brand=Samsung')
      .set('Authorization', `Bearer ${token}`);
    expect(prods.status).toBe(200);
    expect(prods.body.data[0].id).toBe('prod-1');
    expect(prods.body.data[0].price).toBe(17999);
    expect(Array.isArray(prods.body.data[0].colors)).toBe(true);

    const missingProd = await request(app)
      .get('/api/v1/products/nope')
      .set('Authorization', `Bearer ${token}`);
    expect(missingProd.status).toBe(404);
    expect(missingProd.body.code).toBe('PRODUCT_NOT_FOUND');

    const schemes = await request(app)
      .get('/api/v1/schemes?productId=prod-1')
      .set('Authorization', `Bearer ${token}`);
    expect(schemes.status).toBe(200);
    expect(schemes.body.data[0].id).toBe('sch-9');
    expect(schemes.body.data[0].tenureMonths).toBe(9);
  });
});

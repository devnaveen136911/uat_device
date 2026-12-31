import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { env } from '../config/env.js';
import { resolveOtpMode } from '../integrations/adapters/smartflo.adapter.js';
import { callVendor } from '../integrations/gateway.js';
import { authenticate, signAccessToken } from '../middleware/auth.js';
import { idempotency } from '../middleware/idempotency.js';
import { otpSendLimit } from '../middleware/rateLimit.js';
import {
  countRecentOtps,
  createRefreshToken,
  findAuthByDeviceId,
  findAuthByIdentifier,
  findAuthByMobileHash,
  findOtpByRef,
  findRefreshToken,
  findValidVerificationToken,
  insertOtpRequest,
  markOtpVerified,
  recordFailedLogin,
  recordFailedOtpAttempt,
  recordSuccessfulLogin,
  resetPasswordAndInvalidateSessions,
  revokeRefreshToken,
  rotateRefreshToken,
} from '../repositories/authRepo.js';
import {
  clearRefreshCookie,
  getRefreshCookie,
  setRefreshCookie,
} from '../utils/cookies.js';
import {
  makeOpaqueToken,
  makeOtpCode,
  makeUuid,
  sha256,
  timingSafeEqualHex,
} from '../utils/crypto.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import {
  isValidMobile,
  mapRetailer,
  maskMobile,
  normalizeMobile,
} from '../utils/format.js';

const router = Router();

const OTP_TTL_SEC = 300; // 5 minutes
const OTP_SEND_LIMIT = env.relaxLimits ? 100 : 3; // per 10 minutes per mobile
const OTP_SEND_WINDOW_MIN = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_LOCK_MIN = 15;
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCK_MIN = 15;
const VERIFY_TOKEN_TTL_SEC = 300; // 5 minutes

// Constant-time-friendly dummy hash for unknown identifier lookups
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password-sentinel', 10);

const otpSendSchema = z.object({
  mobile: z.string().min(1, 'Enter a valid 10-digit mobile number.'),
  purpose: z.enum(['LOGIN', 'REGISTER', 'RESET', 'CUSTOMER_CONSENT']).default('CUSTOMER_CONSENT'),
  preferChannel: z.enum(['sms', 'whatsapp']).optional(),
  previousChannel: z.enum(['sms', 'whatsapp']).optional(),
});

const otpVerifySchema = z.object({
  otpRef: z.string().min(1, 'OTP reference is required.'),
  otp: z.string().regex(/^\d{6}$/, 'Enter the 6-digit OTP.'),
});

const resetPasswordSchema = z.object({
  verificationToken: z.string().min(1, 'Verification token is required.'),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(100),
});

async function issueSession({ res, authRow, method, loginId, deviceId }) {
  const loggedInAt = new Date().toISOString();
  const accessToken = signAccessToken({
    retailerId: authRow.retailer_id,
    retailerCode: authRow.retailer_code,
    loginId,
    method,
    loggedInAt,
    tv: authRow.token_version ?? 0,
  });

  const rawRefresh = makeOpaqueToken(32);
  await createRefreshToken({
    retailerId: authRow.retailer_id,
    deviceId: deviceId || authRow.device_id || null,
    tokenHash: sha256(rawRefresh),
    expiresDays: env.JWT_REFRESH_EXPIRES_DAYS,
  });
  setRefreshCookie(res, rawRefresh);

  return {
    accessToken,
    session: {
      authenticated: true,
      method,
      loginId,
      loggedInAt,
      retailerCode: authRow.retailer_code,
    },
    retailer: mapRetailer(authRow),
  };
}

/** GET /api/v1/auth/session */
router.get('/session', authenticate, (req, res) => {
  return sendOk(res, {
    authenticated: true,
    method: req.retailer.method,
    loginId: req.retailer.loginId,
    loggedInAt: req.retailer.loggedInAt,
    retailerCode: req.retailer.retailerCode,
  });
});

/** POST /api/v1/auth/login */
router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const identifier = String(req.body?.identifier || '').trim();
    const password = String(req.body?.password || '');
    if (!identifier || !password) {
      return sendFail(
        res,
        400,
        'CREDENTIALS_REQUIRED',
        'Enter your mobile number or retailer code and password.',
        req,
      );
    }

    const mobileDigits = normalizeMobile(identifier);
    const mobileHash = isValidMobile(mobileDigits) ? sha256(mobileDigits) : null;
    const authRow = await findAuthByIdentifier({ loginId: identifier, mobileHash });

    if (!authRow || !authRow.password_hash) {
      await bcrypt.compare(password, DUMMY_HASH);
      return sendFail(res, 401, 'CREDENTIALS_INVALID', 'Invalid login details.', req);
    }

    if (authRow.is_locked) {
      return sendFail(
        res,
        422,
        'ACCOUNT_LOCKED',
        'Too many failed attempts. Please try again after 15 minutes.',
        req,
      );
    }

    const matches = await bcrypt.compare(password, authRow.password_hash);
    if (!matches) {
      const updated = await recordFailedLogin(authRow.auth_id, LOGIN_MAX_ATTEMPTS, LOGIN_LOCK_MIN);
      if (updated.is_locked) {
        return sendFail(
          res,
          422,
          'ACCOUNT_LOCKED',
          'Too many failed attempts. Please try again after 15 minutes.',
          req,
        );
      }
      return sendFail(res, 401, 'CREDENTIALS_INVALID', 'Invalid login details.', req);
    }

    if (!authRow.is_active || authRow.status !== 'APPROVED') {
      return sendFail(
        res,
        403,
        'ACCOUNT_NOT_ACTIVE',
        'Your retailer account is not active. Please contact support.',
        req,
      );
    }

    await recordSuccessfulLogin(authRow.auth_id);
    const data = await issueSession({
      res,
      authRow,
      method: 'password',
      loginId: identifier,
      deviceId: req.body?.deviceId ? String(req.body.deviceId).slice(0, 100) : null,
    });
    return sendOk(res, data);
  }),
);

/** POST /api/v1/auth/login/mpin */
router.post(
  '/login/mpin',
  asyncHandler(async (req, res) => {
    const mpin = String(req.body?.mpin || '');
    const deviceId = String(req.body?.deviceId || '').trim();

    if (!deviceId) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Device identifier is required.', req);
    }
    if (!/^\d{4}$/.test(mpin)) {
      return sendFail(res, 422, 'MPIN_INVALID', 'Enter a valid 4-digit MPIN.', req);
    }

    const authRow = await findAuthByDeviceId(deviceId);
    if (!authRow || !authRow.mpin_hash) {
      await bcrypt.compare(mpin, DUMMY_HASH);
      return sendFail(
        res,
        422,
        'DEVICE_NOT_REGISTERED',
        'MPIN is not set up on this device. Please log in with password.',
        req,
      );
    }

    if (authRow.is_locked) {
      return sendFail(
        res,
        422,
        'MPIN_LOCKED',
        'Too many wrong MPIN attempts. Please try again after 15 minutes.',
        req,
      );
    }

    const matches = await bcrypt.compare(mpin, authRow.mpin_hash);
    if (!matches) {
      const updated = await recordFailedLogin(authRow.auth_id, LOGIN_MAX_ATTEMPTS, LOGIN_LOCK_MIN);
      if (updated.is_locked) {
        return sendFail(
          res,
          422,
          'MPIN_LOCKED',
          'Too many wrong MPIN attempts. Please try again after 15 minutes.',
          req,
        );
      }
      return sendFail(res, 422, 'MPIN_INVALID', 'Incorrect MPIN.', req);
    }

    if (!authRow.is_active || authRow.status !== 'APPROVED') {
      return sendFail(
        res,
        403,
        'ACCOUNT_NOT_ACTIVE',
        'Your retailer account is not active. Please contact support.',
        req,
      );
    }

    await recordSuccessfulLogin(authRow.auth_id);
    const data = await issueSession({
      res,
      authRow,
      method: 'mpin',
      loginId: authRow.retailer_code,
      deviceId,
    });
    return sendOk(res, data);
  }),
);

/** Chooses a fixed FAKE_OTP_CODE only when OTP mode is fake AND not in production. */
export function generateOtpForEnv(cfg = env) {
  const mode = resolveOtpMode(cfg);
  const fixed = String(cfg.FAKE_OTP_CODE || '').trim();
  if (cfg.NODE_ENV !== 'production' && !cfg.isProd && mode === 'fake' && /^\d{6}$/.test(fixed)) {
    return fixed;
  }
  return makeOtpCode();
}

/** POST /api/v1/auth/otp/send */
router.post(
  '/otp/send',
  otpSendLimit,
  idempotency({ required: true }),
  asyncHandler(async (req, res) => {
    const parsed = otpSendSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return sendFail(res, 400, 'MOBILE_INVALID', 'Enter a valid 10-digit mobile number.', req);
    }

    const mobileDigits = normalizeMobile(parsed.data.mobile);
    if (!isValidMobile(mobileDigits)) {
      return sendFail(res, 400, 'MOBILE_INVALID', 'Enter a valid 10-digit mobile number.', req);
    }

    const mobileHash = sha256(mobileDigits);
    const mobileMasked = maskMobile(mobileDigits);

    const recentCount = await countRecentOtps(mobileHash, OTP_SEND_WINDOW_MIN);
    if (recentCount >= OTP_SEND_LIMIT) {
      return sendFail(
        res,
        429,
        'RATE_LIMITED',
        'Too many OTP requests for this number. Please try again after 10 minutes.',
        req,
      );
    }

    const otp = generateOtpForEnv(env);
    const otpRef = `otp_${makeUuid()}`;
    const otpHash = sha256(otp);

    const delivery = await callVendor(
      'otp',
      { mobile: mobileDigits, mobileMasked, purpose: parsed.data.purpose, otp },
      {
        requestId: req.id,
        idempotencyKey: req.get('Idempotency-Key')?.trim() || otpRef,
        preferChannel: parsed.data.preferChannel,
        previousChannel: parsed.data.previousChannel,
      },
    );

    if (!delivery.ok) {
      return sendFail(
        res,
        delivery.status || 503,
        delivery.code || 'SERVICE_BUSY',
        delivery.message || 'Unable to send OTP right now. Please try again shortly.',
        req,
      );
    }

    const channel = String(delivery.data?.channel || 'sms').toLowerCase();
    await insertOtpRequest({
      otpRef,
      mobileHash,
      mobileMasked,
      purpose: parsed.data.purpose,
      otpHash,
      channel: channel.toUpperCase(),
      expiresSec: OTP_TTL_SEC,
    });

    return sendOk(res, {
      sent: true,
      otpRef,
      expiresInSec: OTP_TTL_SEC,
      channel,
    });
  }),
);

/** POST /api/v1/auth/otp/verify */
router.post(
  '/otp/verify',
  asyncHandler(async (req, res) => {
    const parsed = otpVerifySchema.safeParse(req.body || {});
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const code = first?.path?.[0] === 'otp' ? 'OTP_INVALID' : 'VALIDATION_ERROR';
      const status = code === 'OTP_INVALID' ? 422 : 400;
      return sendFail(res, status, code, first?.message || 'Invalid OTP request.', req);
    }

    const row = await findOtpByRef(parsed.data.otpRef);
    if (!row) {
      return sendFail(res, 422, 'OTP_INVALID', 'Invalid or unknown OTP reference.', req);
    }
    if (row.verified_at) {
      return sendFail(res, 422, 'OTP_EXPIRED', 'This OTP has already been used. Request a new one.', req);
    }
    if (row.is_locked) {
      return sendFail(
        res,
        422,
        'OTP_LOCKED',
        'Too many wrong OTP attempts. Please wait 15 minutes or request a new OTP.',
        req,
      );
    }
    if (row.is_expired) {
      return sendFail(res, 422, 'OTP_EXPIRED', 'OTP has expired. Please request a new one.', req);
    }

    const candidateHash = sha256(parsed.data.otp);
    if (!timingSafeEqualHex(candidateHash, row.otp_hash)) {
      const updated = await recordFailedOtpAttempt(row.otp_id, OTP_MAX_ATTEMPTS, OTP_LOCK_MIN);
      if (updated.is_locked) {
        return sendFail(
          res,
          422,
          'OTP_LOCKED',
          'Too many wrong OTP attempts. Please wait 15 minutes before trying again.',
          req,
        );
      }
      return sendFail(res, 422, 'OTP_INVALID', 'Incorrect OTP.', req);
    }

    const verificationToken = makeOpaqueToken(32);
    const tokenTtlSec = row.purpose === 'REGISTER' ? 2 * 3600 : VERIFY_TOKEN_TTL_SEC;
    await markOtpVerified({
      otpId: row.otp_id,
      verificationTokenHash: sha256(verificationToken),
      tokenTtlSec,
    });

    return sendOk(res, {
      verified: true,
      verificationToken,
    });
  }),
);

/** POST /api/v1/auth/password/reset */
router.post(
  '/password/reset',
  asyncHandler(async (req, res) => {
    const parsed = resetPasswordSchema.safeParse(req.body || {});
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const code = first?.path?.[0] === 'password' ? 'PASSWORD_WEAK' : 'TOKEN_INVALID';
      return sendFail(res, 400, code, first?.message || 'Invalid password reset request.', req);
    }

    const tokenRow = await findValidVerificationToken(sha256(parsed.data.verificationToken), 'RESET');
    if (!tokenRow) {
      return sendFail(
        res,
        422,
        'TOKEN_INVALID',
        'Reset session expired or invalid. Please verify your mobile again.',
        req,
      );
    }

    const authRow = await findAuthByMobileHash(tokenRow.mobile_hash);
    if (!authRow) {
      return sendFail(
        res,
        422,
        'TOKEN_INVALID',
        'Reset session expired or invalid. Please verify your mobile again.',
        req,
      );
    }

    const passwordHash = await bcrypt.hash(parsed.data.password, 10);
    await resetPasswordAndInvalidateSessions({
      otpId: tokenRow.otp_id,
      retailerId: authRow.retailer_id,
      passwordHash,
    });

    clearRefreshCookie(res);
    return sendOk(res, {
      reset: true,
      mobileMasked: authRow.mobile_masked,
    });
  }),
);

/** POST /api/v1/auth/refresh */
router.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    const rawRefresh = getRefreshCookie(req);
    if (!rawRefresh) {
      return sendFail(res, 401, 'UNAUTHENTICATED', 'Refresh token missing.', req);
    }

    const oldTokenHash = sha256(rawRefresh);
    const tokenRow = await findRefreshToken(oldTokenHash);

    if (
      !tokenRow ||
      tokenRow.revoked_at ||
      tokenRow.is_expired ||
      !tokenRow.is_active ||
      tokenRow.status !== 'APPROVED'
    ) {
      clearRefreshCookie(res);
      return sendFail(res, 401, 'TOKEN_EXPIRED', 'Session expired, please log in again.', req);
    }

    const newRawRefresh = makeOpaqueToken(32);
    const newTokenHash = sha256(newRawRefresh);
    const rotated = await rotateRefreshToken({
      oldTokenHash,
      newTokenHash,
      retailerId: tokenRow.retailer_id,
      deviceId: tokenRow.device_id,
      expiresDays: env.JWT_REFRESH_EXPIRES_DAYS,
    });

    if (!rotated) {
      clearRefreshCookie(res);
      return sendFail(res, 401, 'TOKEN_EXPIRED', 'Session expired, please log in again.', req);
    }

    setRefreshCookie(res, newRawRefresh);
    const accessToken = signAccessToken({
      retailerId: tokenRow.retailer_id,
      retailerCode: tokenRow.retailer_code,
      loginId: tokenRow.login_id,
      method: 'refresh',
      loggedInAt: new Date().toISOString(),
      tv: tokenRow.token_version ?? 0,
    });

    return sendOk(res, { accessToken });
  }),
);

/** POST /api/v1/auth/logout */
router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const rawRefresh = getRefreshCookie(req);
    if (rawRefresh) {
      await revokeRefreshToken(sha256(rawRefresh));
    }
    clearRefreshCookie(res);
    return sendOk(res, { loggedOut: true });
  }),
);

export default router;

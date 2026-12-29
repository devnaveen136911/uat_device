import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { findValidVerificationToken, getTokenState } from '../repositories/authRepo.js';
import { sha256 } from '../utils/crypto.js';
import { sendFail } from '../utils/envelope.js';

function extractBearer(req) {
  const header = req.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

export function signAccessToken(payload) {
  return jwt.sign({ ...payload, typ: 'access' }, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: env.JWT_ACCESS_EXPIRES,
  });
}

export function signOnboardingToken(payload) {
  return jwt.sign({ ...payload, typ: 'onboarding' }, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: env.ONBOARDING_JWT_EXPIRES,
  });
}

let customTokenStateChecker = null;

/** Optional hook for automated tests to override DB revocation lookup. */
export function setTokenStateChecker(fn) {
  customTokenStateChecker = fn || null;
}

/** Requires a valid retailer access Bearer token. */
export async function authenticate(req, res, next) {
  const token = extractBearer(req);
  if (!token) {
    return sendFail(res, 401, 'UNAUTHENTICATED', 'Authentication required.', req);
  }
  let decoded;
  try {
    decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (decoded.typ && decoded.typ !== 'access') {
      return sendFail(res, 401, 'TOKEN_EXPIRED', 'Invalid access token.', req);
    }
  } catch {
    return sendFail(res, 401, 'TOKEN_EXPIRED', 'Session expired, please log in again.', req);
  }

  const customChecker = req.app?.locals?.tokenStateChecker || customTokenStateChecker;
  const checkDb = Boolean(customChecker) || (!env.isTest && env.DB_USER && env.DB_PASSWORD);
  if (checkDb) {
    try {
      const checker = customChecker || getTokenState;
      const state = await checker(decoded.retailerId);
      if (
        !state ||
        !state.is_active ||
        state.status !== 'APPROVED' ||
        Number(state.token_version ?? 0) !== Number(decoded.tv ?? 0)
      ) {
        return sendFail(res, 401, 'TOKEN_EXPIRED', 'Session expired, please log in again.', req);
      }
    } catch (err) {
      return next(err);
    }
  }

  req.retailer = {
    retailerId: decoded.retailerId,
    retailerCode: decoded.retailerCode,
    loginId: decoded.loginId || decoded.retailerCode,
    method: decoded.method || 'password',
    loggedInAt: decoded.loggedInAt || null,
    tokenVersion: decoded.tv ?? 0,
  };
  return next();
}

/**
 * Requires a valid onboarding Bearer token:
 * - Either a signed onboarding JWT, OR
 * - A valid verificationToken issued by POST /auth/otp/verify with purpose='REGISTER'.
 */
export async function authenticateOnboarding(req, res, next) {
  const token = extractBearer(req);
  if (!token) {
    return sendFail(res, 401, 'UNAUTHENTICATED', 'Onboarding session token required.', req);
  }
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (decoded.typ === 'onboarding') {
      req.onboarding = {
        draftId: decoded.draftId,
        mobileHash: decoded.mobileHash,
        mobileMasked: decoded.mobileMasked,
      };
      return next();
    }
    return sendFail(res, 401, 'TOKEN_EXPIRED', 'Invalid onboarding token.', req);
  } catch {
    // Fall through to check REGISTER verificationToken stored in dbo.otp_request
  }

  try {
    const row = await findValidVerificationToken(sha256(token), 'REGISTER');
    if (!row) {
      return sendFail(
        res,
        401,
        'TOKEN_EXPIRED',
        'Onboarding session expired. Verify mobile again.',
        req,
      );
    }
    req.onboarding = {
      draftId: null,
      mobileHash: row.mobile_hash,
      mobileMasked: row.mobile_masked,
    };
    return next();
  } catch (err) {
    return next(err);
  }
}

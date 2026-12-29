import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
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

/** Requires a valid retailer access Bearer token. */
export function authenticate(req, res, next) {
  const token = extractBearer(req);
  if (!token) {
    return sendFail(res, 401, 'UNAUTHENTICATED', 'Authentication required.', req);
  }
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (decoded.typ && decoded.typ !== 'access') {
      return sendFail(res, 401, 'TOKEN_EXPIRED', 'Invalid access token.', req);
    }
    req.retailer = {
      retailerId: decoded.retailerId,
      retailerCode: decoded.retailerCode,
      loginId: decoded.loginId || decoded.retailerCode,
      tokenVersion: decoded.tv ?? 0,
    };
    return next();
  } catch {
    return sendFail(res, 401, 'TOKEN_EXPIRED', 'Session expired, please log in again.', req);
  }
}

/** Requires a valid onboarding Bearer token (issued after mobile OTP with purpose REGISTER). */
export function authenticateOnboarding(req, res, next) {
  const token = extractBearer(req);
  if (!token) {
    return sendFail(res, 401, 'UNAUTHENTICATED', 'Onboarding session token required.', req);
  }
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (decoded.typ !== 'onboarding') {
      return sendFail(res, 401, 'TOKEN_EXPIRED', 'Invalid onboarding token.', req);
    }
    req.onboarding = {
      draftId: decoded.draftId,
      mobileHash: decoded.mobileHash,
      mobileMasked: decoded.mobileMasked,
    };
    return next();
  } catch {
    return sendFail(res, 401, 'TOKEN_EXPIRED', 'Onboarding session expired. Verify mobile again.', req);
  }
}

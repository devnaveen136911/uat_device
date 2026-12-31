import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';
import { sendFail } from '../utils/envelope.js';

function makeLimiter({ windowMs, max, message }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => sendFail(res, 429, 'RATE_LIMITED', message, req),
  });
}

export const apiRateLimit = makeLimiter({
  windowMs: 60 * 1000,
  max: 120,
  message: 'Too many requests. Please slow down and try again.',
});

export const otpSendLimit = makeLimiter({
  windowMs: 10 * 60 * 1000,
  max: env.relaxLimits ? 200 : 10,
  message: 'Too many OTP requests. Please wait a few minutes.',
});

export const kycRateLimit = makeLimiter({
  windowMs: 60 * 60 * 1000,
  max: env.relaxLimits ? 200 : 30,
  message: 'Verification limit reached for this hour. Please try again later.',
});

/** Asking whether DigiLocker is finished; the app may ask a few times for one check. */
export const kycStatusLimit = makeLimiter({
  windowMs: 60 * 60 * 1000,
  max: 150,
  message: 'Too many checks. Please wait a few minutes and try again.',
});

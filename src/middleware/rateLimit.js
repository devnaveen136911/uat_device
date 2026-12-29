import rateLimit from 'express-rate-limit';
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
  max: 10,
  message: 'Too many OTP requests. Please wait a few minutes.',
});

export const kycRateLimit = makeLimiter({
  windowMs: 60 * 60 * 1000,
  max: 30,
  message: 'Verification limit reached for this hour. Please try again later.',
});

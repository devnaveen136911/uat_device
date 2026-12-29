import pino from 'pino';
import { env } from './env.js';

/**
 * Structured logger. Redacts sensitive fields so Aadhaar, OTPs, photos,
 * bureau reports, passwords, MPINs and tokens never enter logs.
 */
export const logger = pino({
  level: env.isTest ? 'silent' : env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'password',
      'mpin',
      'otp',
      'aadhaar',
      'token',
      'accessToken',
      'refreshToken',
      'verificationToken',
      'photo',
      'rawReport',
      '*.password',
      '*.mpin',
      '*.otp',
      '*.aadhaar',
      '*.accessToken',
      '*.rawReport',
    ],
    censor: '[REDACTED]',
  },
});

import 'dotenv/config';
import { z } from 'zod';
import os from 'node:os';
import path from 'node:path';

const bool = (fallback) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return fallback;
      return v.toLowerCase() === 'true' || v === '1';
    });

const int = (fallback) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    });

const serviceMode = z.enum(['', 'fake', 'real']).optional().default('');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(5100),
  CORS_ORIGIN: z.string().default('http://localhost:5173,http://127.0.0.1:5173'),
  TRUST_PROXY: int(0),
  LOG_LEVEL: z.string().default('info'),

  DB_SERVER: z.string().default('localhost'),
  DB_INSTANCE: z.string().optional().default(''),
  DB_PORT: int(1433),
  DB_NAME: z.string().default('DeviceFinance'),
  DB_USER: z.string().default(''),
  DB_PASSWORD: z.string().default(''),
  DB_ENCRYPT: bool(true),
  DB_TRUST_CERT: bool(true),

  JWT_SECRET: z.string().optional().default(''),
  JWT_ACCESS_EXPIRES: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_DAYS: int(30),
  ONBOARDING_JWT_EXPIRES: z.string().default('2h'),
  PHOTO_URL_SECRET: z.string().optional().default(''),
  PHOTO_URL_TTL_SEC: int(300),

  UPLOAD_DIR: z.string().optional().default(''),
  VENDOR_MODE: z.enum(['fake', 'real']).default('fake'),
  VENDOR_ROUTE_CACHE_MS: int(30000),
  // One switch per KYC service; empty = use VENDOR_MODE (see integrations/modes.js)
  VENDOR_MODE_PAN: serviceMode,
  VENDOR_MODE_GST: serviceMode,
  VENDOR_MODE_BANK: serviceMode,
  VENDOR_MODE_BUSINESS: serviceMode,
  VENDOR_MODE_DIGILOCKER: serviceMode,
  VENDOR_MODE_AADHAAR: serviceMode,
  VENDOR_MODE_FACE: serviceMode,
  VENDOR_MODE_LIVENESS: serviceMode,
  VENDOR_MODE_LOCATION: serviceMode,
  VENDOR_MODE_AGREEMENT: serviceMode,
  // Which vendor opens DigiLocker; empty = the normal order
  DIGILOCKER_VENDOR: z.enum(['', 'gridlines', 'digio']).optional().default(''),
  // Which vendor checks the bank account; empty = gridlines. Never both: each check can send money
  BANK_VENDOR: z.enum(['', 'gridlines', 'digio']).optional().default(''),
  // Which vendor does these checks in real mode; empty = gridlines
  PAN_VENDOR: z.enum(['', 'gridlines', 'digio']).optional().default(''),
  GST_VENDOR: z.enum(['', 'gridlines', 'digio']).optional().default(''),
  FACE_VENDOR: z.enum(['', 'gridlines', 'digio']).optional().default(''),
  LIVENESS_VENDOR: z.enum(['', 'gridlines', 'digio']).optional().default(''),

  // OTP (Smartflo SMS primary, WhatsApp backup)
  OTP_MODE: z.enum(['', 'fake', 'real']).optional().default(''),
  FAKE_OTP_CODE: z.string().optional().default(''),
  SMARTFLO_BASE_URL: z.string().optional().default(''),
  SMARTFLO_API_TOKEN: z.string().optional().default(''),
  SMARTFLO_AUTH_SCHEME: z.string().optional().default(''),
  SMARTFLO_SMS_SEND_PATH: z.string().optional().default(''),
  SMARTFLO_SMS_SENDER_ID: z.string().optional().default(''),
  SMARTFLO_SMS_DLT_ENTITY_ID: z.string().optional().default(''),
  SMARTFLO_SMS_DLT_TEMPLATE_ID: z.string().optional().default(''),
  SMARTFLO_WA_OTP_TEMPLATE: z.string().optional().default(''),
  SMARTFLO_WA_OTP_LANG: z.string().optional().default(''),

  // Gridlines
  GRIDLINES_ENV: z.enum(['TEST', 'LIVE']).optional().default('TEST'),
  GRIDLINES_API_KEY: z.string().optional().default(''),
  GRIDLINES_PAN_PATH: z.string().optional().default(''),
  GRIDLINES_GST_PATH: z.string().optional().default(''),
  GRIDLINES_UDYAM_PAN_PATH: z.string().optional().default(''),
  GRIDLINES_UDYAM_PATH: z.string().optional().default(''),
  GRIDLINES_SHOP_PATH: z.string().optional().default(''),
  GRIDLINES_DIGILOCKER_PATH: z.string().optional().default(''),
  GRIDLINES_DIGILOCKER_AADHAAR_PATH: z.string().optional().default(''),
  GRIDLINES_AADHAAR_OTP_PATH: z.string().optional().default(''), // not used: Gridlines has no Aadhaar OTP API
  GRIDLINES_BANK_PATH: z.string().optional().default(''),
  GRIDLINES_LOCATION_PATH: z.string().optional().default('profile-api/address/reverse-geocode'),
  GRIDLINES_FACE_PATH: z.string().optional().default(''),
  GRIDLINES_LIVENESS_PATH: z.string().optional().default('liveness/passive-check'),
  // Lowest accepted scores, 0 to 100
  FACE_MATCH_MIN_SCORE: int(70),
  LIVENESS_MIN_SCORE: int(50),

  // Digio
  DIGIO_BASE_URL: z.string().optional().default(''),
  DIGIO_CLIENT_ID: z.string().optional().default(''),
  DIGIO_CLIENT_SECRET: z.string().optional().default(''),
  DIGIO_BANK_MODE: z.enum(['', 'PENNY_DROP', 'PENNY_LESS', 'AUTO']).optional().default(''),
  // DigiCollect: one config for bank mandates, one for UPI AutoPay
  DIGIO_NACH_CONFIG_ID: z.string().optional().default(''),
  DIGIO_UPI_CONFIG_ID: z.string().optional().default(''),
  DIGIO_KYC_TEMPLATE: z.string().optional().default('DIGILOCKER_AADHAAR_PAN'),

  // CERSAI CKYCRR 2.0
  CERSAI_BASE_URL: z.string().optional().default(''),
  CERSAI_CLIENT_ID: z.string().optional().default(''),
  CERSAI_API_KEY: z.string().optional().default(''),

  // Credit bureaus
  CRIF_BASE_URL: z.string().optional().default(''),
  CRIF_API_KEY: z.string().optional().default(''),
  CRIF_USER_ID: z.string().optional().default(''),
  CRIF_PASSWORD: z.string().optional().default(''),
  CIBIL_BASE_URL: z.string().optional().default(''),
  CIBIL_API_KEY: z.string().optional().default(''),
  CIBIL_MEMBER_CODE: z.string().optional().default(''),

  // RocketPay
  ROCKETPAY_BASE_URL: z.string().optional().default(''),
  ROCKETPAY_API_TOKEN: z.string().optional().default(''),

  // Optional SMTP alerting when a circuit opens
  ALERT_EMAIL_TO: z.string().optional().default(''),
  SMTP_HOST: z.string().optional().default(''),
  SMTP_PORT: int(587),
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASS: z.string().optional().default(''),
  SMTP_FROM: z.string().optional().default(''),

  // Webhook HMAC verification
  WEBHOOK_SECRET: z.string().optional().default(''),
});

const parsed = schema.parse(process.env);

const isProd = parsed.NODE_ENV === 'production';
if (isProd && (!parsed.JWT_SECRET || !parsed.PHOTO_URL_SECRET)) {
  throw new Error('JWT_SECRET and PHOTO_URL_SECRET must be set in production.');
}
if (isProd && String(parsed.FAKE_OTP_CODE || '').trim() !== '') {
  throw new Error('FAKE_OTP_CODE must NOT be set when NODE_ENV=production.');
}
if (parsed.FAKE_OTP_CODE && !/^\d{6}$/.test(parsed.FAKE_OTP_CODE.trim())) {
  throw new Error('FAKE_OTP_CODE must be exactly 6 digits.');
}

export const env = {
  ...parsed,
  isProd,
  isTest: parsed.NODE_ENV === 'test',
  // Developer laptop with the fixed OTP: no SMS is sent, so the request limits are higher. FAKE_OTP_CODE cannot be set in production.
  relaxLimits: parsed.NODE_ENV === 'development' && Boolean(String(parsed.FAKE_OTP_CODE || '').trim()),
  CORS_ORIGINS: parsed.CORS_ORIGIN.split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Safe dev/test fallbacks only — production requires explicit env vars above
  JWT_SECRET: parsed.JWT_SECRET || 'dev-only-jwt-secret-change-me',
  PHOTO_URL_SECRET: parsed.PHOTO_URL_SECRET || 'dev-only-photo-secret-change-me',
  // Local upload directory OUTSIDE the git repo by default
  UPLOAD_DIR: parsed.UPLOAD_DIR || path.join(os.tmpdir(), 'device-finance-uploads'),
};

export const APP_VERSION = '1.0.0';

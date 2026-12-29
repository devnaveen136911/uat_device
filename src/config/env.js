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
});

const parsed = schema.parse(process.env);

const isProd = parsed.NODE_ENV === 'production';
if (isProd && (!parsed.JWT_SECRET || !parsed.PHOTO_URL_SECRET)) {
  throw new Error('JWT_SECRET and PHOTO_URL_SECRET must be set in production.');
}

export const env = {
  ...parsed,
  isProd,
  isTest: parsed.NODE_ENV === 'test',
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

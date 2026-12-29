import crypto from 'node:crypto';
import { env } from '../config/env.js';

export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
export const AADHAAR_RE = /^\d{12}$/;
export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

export function isValidPan(pan) {
  return PAN_RE.test(String(pan || '').trim().toUpperCase());
}

export function isValidGstin(gstin) {
  return GSTIN_RE.test(String(gstin || '').trim().toUpperCase());
}

export function isValidAadhaar(aadhaar) {
  return AADHAAR_RE.test(String(aadhaar || '').replace(/\D/g, ''));
}

export function isValidIfsc(ifsc) {
  return IFSC_RE.test(String(ifsc || '').trim().toUpperCase());
}

/** 15-digit IMEI Luhn check. */
export function isValidImei(raw) {
  const s = String(raw || '').replace(/\D/g, '');
  if (!/^\d{15}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i += 1) {
    let digit = Number(s[i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** Exact reducing-balance EMI formula matching pwa/src/utils/emi.js. */
export function emiFor(principal, ratePa, months) {
  const p = Number(principal) || 0;
  const n = Number(months) || 1;
  const r = (Number(ratePa) || 0) / 12 / 100;
  if (p <= 0) return 0;
  if (r === 0) return Math.round(p / n);
  const f = (1 + r) ** n;
  return Math.round((p * r * f) / (f - 1));
}

function tokenizeName(name) {
  return String(name || '')
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .sort();
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

/**
 * Fuzzy name match score (0–100), tolerant to word order and minor spelling drift.
 * Onboarding rule: Aadhaar vs PAN/GST >= 80 else manual_review_flag = 1.
 */
export function fuzzyNameScore(nameA, nameB) {
  const aTokens = tokenizeName(nameA);
  const bTokens = tokenizeName(nameB);
  if (!aTokens.length || !bTokens.length) return 0;

  const aNorm = aTokens.join(' ');
  const bNorm = bTokens.join(' ');
  if (aNorm === bNorm) return 100;

  const maxLen = Math.max(aNorm.length, bNorm.length);
  const dist = levenshtein(aNorm, bNorm);
  const charScore = Math.round(((maxLen - dist) / maxLen) * 100);

  const [short, long] = aTokens.length <= bTokens.length ? [aTokens, bTokens] : [bTokens, aTokens];
  const overlap = short.filter((t) => long.includes(t)).length;
  const tokenScore = Math.round((overlap / long.length) * 100);

  return Math.max(0, Math.min(100, Math.max(charScore, tokenScore)));
}

function encryptionKey() {
  return crypto.createHash('sha256').update(env.JWT_SECRET, 'utf8').digest();
}

/** Encrypts sensitive JSON (e.g. raw bureau report) at rest with AES-256-GCM. */
export function encryptAtRest(value) {
  if (value === null || value === undefined) return null;
  const plain = typeof value === 'string' ? value : JSON.stringify(value);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
}

export function decryptAtRest(payload) {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split('.');
  if (parts.length !== 3) return null;
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey(),
    Buffer.from(ivB64, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

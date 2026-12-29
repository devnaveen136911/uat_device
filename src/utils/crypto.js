import crypto from 'node:crypto';
import { env } from '../config/env.js';

export function makeUuid() {
  return crypto.randomUUID();
}

export function makeOpaqueToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function makeOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

export function timingSafeEqualHex(aHex, bHex) {
  if (!aHex || !bHex || typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  const a = Buffer.from(aHex, 'utf8');
  const b = Buffer.from(bHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex');
}

export function stableRequestHash(body) {
  const normalized = JSON.stringify(body ?? {}, Object.keys(body ?? {}).sort());
  return sha256(normalized);
}

/** HMAC-signed short-lived URL token for private photo serving. */
export function signPhotoToken(photoId, expUnixSec) {
  return crypto
    .createHmac('sha256', env.PHOTO_URL_SECRET)
    .update(`${photoId}.${expUnixSec}`)
    .digest('hex');
}

export function buildSignedPhotoUrl(photoId, baseUrl = '/api/v1') {
  const exp = Math.floor(Date.now() / 1000) + env.PHOTO_URL_TTL_SEC;
  const sig = signPhotoToken(photoId, exp);
  return `${baseUrl}/photos/${encodeURIComponent(photoId)}?exp=${exp}&sig=${sig}`;
}

export function verifyPhotoSignature(photoId, expUnixSec, sigHex) {
  const exp = Number(expUnixSec);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  if (!sigHex || typeof sigHex !== 'string') return false;
  const expected = signPhotoToken(photoId, exp);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sigHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

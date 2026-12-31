/**
 * Shared steps for DigiLocker KYC and the live selfie check, used by shop registration and customer loans.
 */
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { callVendor } from '../integrations/gateway.js';
import { getServiceMode } from '../integrations/modes.js';
import { getLatestDoneKycSession, savePhotoMetadata } from '../repositories/onboardingRepo.js';
import { safeJsonParse } from '../utils/format.js';
import { isPhoneTestOrigin } from '../utils/origin.js';
import { readPhotoById, savePhotoBuffer } from './photoStore.js';

/** The customer may only be sent back to our own app after DigiLocker. */
export function isAllowedRedirect(redirectUrl, { cfg = env, host } = {}) {
  if (!redirectUrl) return getServiceMode('digilocker.start', cfg) === 'fake';
  try {
    const { origin } = new URL(String(redirectUrl));
    return cfg.CORS_ORIGINS.includes(origin) || isPhoneTestOrigin(origin, host, cfg);
  } catch {
    return false;
  }
}

/** Saves the Aadhaar photo for the later face match. Returns null when there is no usable photo. */
export async function saveKycPhoto({ photoBase64, ownerType, ownerRef, retailerId = null, requestId }) {
  if (!photoBase64) return null;
  const buffer = Buffer.from(String(photoBase64).replace(/^data:[^,]*,/, ''), 'base64');
  const isJpeg = buffer.length > 100 && buffer[0] === 0xff && buffer[1] === 0xd8;
  const isPng = buffer.length > 100 && buffer.subarray(0, 4).toString('hex') === '89504e47';
  if (!isJpeg && !isPng) {
    logger.warn({ msg: 'KYC photo is not JPEG or PNG, face match will not be possible', requestId });
    return null;
  }
  const saved = await savePhotoBuffer({ buffer, mimeType: isPng ? 'image/png' : 'image/jpeg', kind: 'kyc_photo' });
  await savePhotoMetadata({
    photoId: saved.photoId,
    ownerType,
    ownerRef,
    kind: 'kyc_photo',
    retailerId,
    fileName: saved.fileName,
    mimeType: saved.mimeType,
    sizeBytes: saved.sizeBytes,
    capturedLive: false,
  });
  return saved.photoId;
}

const fail = (status, code, message) => ({ ok: false, status, code, message });

/**
 * Live face check, then face match. Each part follows its own switch (LIVENESS and FACE).
 * Returns { ok: true, faceScore, matched, livenessPassed } or { ok: false, status, code, message }.
 */
export async function checkSelfie({ selfieBuffer, ownerType, ownerRef, meta = {} }) {
  const imageBase64 = selfieBuffer.toString('base64');
  let livenessPassed;

  if (getServiceMode('liveness.check') === 'real') {
    const live = await callVendor('liveness.check', { imageBase64 }, meta);
    if (!live.ok) return live;
    livenessPassed = live.data?.passed === true;
    if (!livenessPassed) return fail(422, 'LIVENESS_FAILED', 'Live face check failed. Please retake.');
  }

  let referenceBase64;
  if (getServiceMode('face.match') === 'real') {
    const session = await getLatestDoneKycSession({ ownerType, ownerRef, step: 'DIGILOCKER' });
    const photoId = safeJsonParse(session?.result_summary_json, {})?.kycPhotoId;
    const photo = photoId ? await readPhotoById(photoId) : null;
    if (!photo) {
      return fail(409, 'STEP_NOT_ALLOWED', 'Complete DigiLocker KYC first. The selfie is compared with the photo in it.');
    }
    referenceBase64 = photo.buffer.toString('base64');
  }

  const match = await callVendor('face.match', { imageBase64, referenceBase64 }, meta);
  if (!match.ok) return match;
  const matched = Boolean(match.data?.matched);
  return {
    ok: true,
    faceScore: Number(match.data?.faceScore ?? 0),
    matched,
    livenessPassed: livenessPassed ?? Boolean(match.data?.livenessPassed ?? matched),
  };
}

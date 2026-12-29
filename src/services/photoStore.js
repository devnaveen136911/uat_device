import fs from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env.js';
import { buildSignedPhotoUrl, makeUuid } from '../utils/crypto.js';

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const EXT_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

export async function ensureUploadDir() {
  await fs.mkdir(env.UPLOAD_DIR, { recursive: true });
}

/** Saves a validated live photo buffer into UPLOAD_DIR (outside repo) and returns metadata + signed URL. */
export async function savePhotoBuffer({ buffer, mimeType, kind = 'photo' }) {
  await ensureUploadDir();
  const ext = MIME_EXT[mimeType] || 'jpg';
  const photoId = `ph_${makeUuid().replace(/-/g, '')}`;
  const fileName = `${photoId}.${ext}`;
  const fullPath = path.join(env.UPLOAD_DIR, fileName);
  await fs.writeFile(fullPath, buffer);
  return {
    photoId,
    fileName,
    kind,
    mimeType,
    sizeBytes: buffer.length,
    url: buildSignedPhotoUrl(photoId),
  };
}

/** Finds a stored photo file safely by photoId (no path traversal possible). */
export async function readPhotoById(photoId) {
  if (!/^ph_[a-f0-9]{32}$/.test(String(photoId || ''))) return null;
  await ensureUploadDir();
  for (const ext of Object.keys(EXT_MIME)) {
    const candidate = path.join(env.UPLOAD_DIR, `${photoId}${ext}`);
    try {
      const buffer = await fs.readFile(candidate);
      return { buffer, mimeType: EXT_MIME[ext] };
    } catch {
      // try next extension
    }
  }
  return null;
}

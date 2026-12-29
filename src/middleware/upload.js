import multer from 'multer';
import { sendFail } from '../utils/envelope.js';

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const storage = multer.memoryStorage();

export const photoUpload = multer({
  storage,
  limits: { fileSize: 1 * 1024 * 1024 }, // 1 MB max per API_CONTRACT §0
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIMES.has(file.mimetype)) {
      const err = new Error('Only JPEG, PNG or WEBP photos are allowed.');
      err.name = 'MulterError';
      err.code = 'INVALID_MIME';
      return cb(err);
    }
    return cb(null, true);
  },
});

/** Enforces the live-camera-only rule (capturedLive=true) per API_CONTRACT §0. */
export function requireLivePhoto(req, res, next) {
  if (!req.file) {
    return sendFail(res, 400, 'VALIDATION_ERROR', 'Photo file is required.', req);
  }
  const isLive = String(req.body?.capturedLive || '').toLowerCase() === 'true';
  if (!isLive) {
    return sendFail(
      res,
      400,
      'VALIDATION_ERROR',
      'Only live camera photos are accepted. Gallery uploads are not allowed.',
      req,
    );
  }
  return next();
}

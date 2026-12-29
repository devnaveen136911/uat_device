import { Router } from 'express';
import { readPhotoById } from '../services/photoStore.js';
import { verifyPhotoSignature } from '../utils/crypto.js';
import { asyncHandler, sendFail } from '../utils/envelope.js';

const router = Router();

/** Serves private stored photos only via short-lived HMAC-signed URLs. */
router.get(
  '/:photoId',
  asyncHandler(async (req, res) => {
    const { photoId } = req.params;
    const { exp, sig } = req.query;

    if (!verifyPhotoSignature(photoId, exp, sig)) {
      return sendFail(res, 403, 'FORBIDDEN', 'Photo link is invalid or has expired.', req);
    }

    const file = await readPhotoById(photoId);
    if (!file) {
      return sendFail(res, 404, 'NOT_FOUND', 'Photo not found.', req);
    }

    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return res.send(file.buffer);
  }),
);

export default router;

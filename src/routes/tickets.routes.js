import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { idempotency } from '../middleware/idempotency.js';
import { photoUpload } from '../middleware/upload.js';
import { savePhotoMetadata } from '../repositories/onboardingRepo.js';
import {
  addTicketMessageRow,
  createTicketRow,
  getTicketForRetailer,
  listTicketsForRetailer,
  updateTicketStatusRow,
} from '../repositories/phase13Repo.js';
import { savePhotoBuffer } from '../services/photoStore.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';

const router = Router();
router.use(authenticate);

const VALID_STATUSES = new Set(['pending', 'process', 'approved']);
const RETAILER_ALLOWED_STATUSES = new Set(['pending', 'approved']);

/** Handles optional multipart upload (if content-type is multipart/form-data). */
function optionalPhotoUpload(req, res, next) {
  const ct = String(req.get('content-type') || '');
  if (ct.includes('multipart/form-data')) {
    return photoUpload.single('photo')(req, res, next);
  }
  return next();
}

/** GET /api/v1/tickets?status= */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const raw = req.query.status ? String(req.query.status).trim().toLowerCase() : '';
    const status = raw && VALID_STATUSES.has(raw) ? raw : null;
    if (raw && !status) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Invalid ticket status filter.', req);
    }
    const list = await listTicketsForRetailer({ retailerId: req.retailer.retailerId, status });
    return sendOk(res, list);
  }),
);

/** GET /api/v1/tickets/:id */
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const ticket = await getTicketForRetailer({
      retailerId: req.retailer.retailerId,
      ticketId: String(req.params.id || '').trim(),
    });
    if (!ticket) {
      return sendFail(res, 404, 'NOT_FOUND', 'Support ticket not found.', req);
    }
    return sendOk(res, ticket);
  }),
);

/** POST /api/v1/tickets (JSON or multipart with optional live photo) */
router.post(
  '/',
  optionalPhotoUpload,
  idempotency({ required: false }),
  asyncHandler(async (req, res) => {
    const category = String(req.body?.category || 'General').trim().slice(0, 60);
    const subject = String(req.body?.subject || '').trim().slice(0, 180);
    const description = String(req.body?.description || subject).trim().slice(0, 1000);
    const fileNo = req.body?.fileNo ? String(req.body.fileNo).trim().slice(0, 30) : null;

    if (!subject) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Ticket subject is required.', req);
    }

    let photoId = null;
    if (req.file) {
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
      const saved = await savePhotoBuffer({
        buffer: req.file.buffer,
        mimeType: req.file.mimetype,
        kind: 'ticket',
      });
      photoId = saved.photoId;
    }

    const ticketId = `TKT-${Date.now().toString().slice(-6)}`;
    if (photoId) {
      await savePhotoMetadata({
        photoId,
        ownerType: 'TICKET',
        ownerRef: ticketId,
        kind: 'ticket',
        retailerId: req.retailer.retailerId,
        fileName: `${photoId}.jpg`,
        mimeType: req.file.mimetype,
        sizeBytes: req.file.size,
        capturedLive: true,
        capturedAt: req.body?.capturedAt,
      });
    }

    const ticket = await createTicketRow({
      ticketId,
      retailerId: req.retailer.retailerId,
      fileNo,
      category,
      subject,
      description,
      photoId,
    });
    return sendOk(res, ticket, 201);
  }),
);

/** POST /api/v1/tickets/:id/messages */
router.post(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 1500);
    if (!text) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Message text is required.', req);
    }
    const updated = await addTicketMessageRow({
      retailerId: req.retailer.retailerId,
      ticketId: String(req.params.id || '').trim(),
      text,
    });
    if (!updated) {
      return sendFail(res, 404, 'NOT_FOUND', 'Support ticket not found.', req);
    }
    return sendOk(res, updated);
  }),
);

/** POST /api/v1/tickets/:id/status (retailer may only close 'approved' or reopen 'pending') */
router.post(
  '/:id/status',
  asyncHandler(async (req, res) => {
    const status = String(req.body?.status || '').trim().toLowerCase();
    if (!RETAILER_ALLOWED_STATUSES.has(status)) {
      return sendFail(
        res,
        400,
        'VALIDATION_ERROR',
        'Retailer may only close (approved) or reopen (pending) a ticket.',
        req,
      );
    }
    const updated = await updateTicketStatusRow({
      retailerId: req.retailer.retailerId,
      ticketId: String(req.params.id || '').trim(),
      status,
    });
    if (!updated) {
      return sendFail(res, 404, 'NOT_FOUND', 'Support ticket not found.', req);
    }
    return sendOk(res, updated);
  }),
);

export default router;

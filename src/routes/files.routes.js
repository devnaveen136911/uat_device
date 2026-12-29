import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import {
  getFileForRetailer,
  listFilesForRetailer,
} from '../repositories/workspaceRepo.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import { mapFileDetail, mapFileSummary } from '../utils/format.js';

const router = Router();
const VALID_STATUSES = new Set(['pending', 'process', 'approved', 'cancelled', 'rejected']);

/** GET /api/v1/files?status=&q= */
router.get(
  '/',
  authenticate,
  asyncHandler(async (req, res) => {
    const rawStatus = req.query.status ? String(req.query.status).trim().toLowerCase() : '';
    const status = rawStatus && VALID_STATUSES.has(rawStatus) ? rawStatus : null;
    if (rawStatus && !status) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Invalid status filter.', req);
    }
    const q = req.query.q ? String(req.query.q).trim().slice(0, 100) : null;

    const rows = await listFilesForRetailer({
      retailerId: req.retailer.retailerId,
      status,
      q,
    });
    return sendOk(res, rows.map(mapFileSummary));
  }),
);

/** GET /api/v1/files/:fileNo */
router.get(
  '/:fileNo',
  authenticate,
  asyncHandler(async (req, res) => {
    const fileNo = String(req.params.fileNo || '').trim();
    if (!fileNo || fileNo.length > 30) {
      return sendFail(res, 404, 'FILE_NOT_FOUND', 'Customer file not found.', req);
    }

    const row = await getFileForRetailer({
      retailerId: req.retailer.retailerId,
      fileNo,
    });
    if (!row) {
      return sendFail(res, 404, 'FILE_NOT_FOUND', 'Customer file not found.', req);
    }
    return sendOk(res, mapFileDetail(row));
  }),
);

export default router;

import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { getRetailerById } from '../repositories/authRepo.js';
import { getDashboardData } from '../repositories/workspaceRepo.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import { mapFileSummary, mapRetailer } from '../utils/format.js';

const router = Router();

/** GET /api/v1/dashboard */
router.get(
  '/',
  authenticate,
  asyncHandler(async (req, res) => {
    const [retailerRow, summary] = await Promise.all([
      getRetailerById(req.retailer.retailerId),
      getDashboardData(req.retailer.retailerId),
    ]);
    if (!retailerRow) {
      return sendFail(res, 404, 'NOT_FOUND', 'Retailer profile not found.', req);
    }
    return sendOk(res, {
      retailer: mapRetailer(retailerRow),
      activeFiles: summary.activeFiles.map(mapFileSummary),
      unreadCount: summary.unreadCount,
      metrics: summary.metrics,
    });
  }),
);

export default router;

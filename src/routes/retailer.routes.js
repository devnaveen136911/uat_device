import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { getRetailerById } from '../repositories/authRepo.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import { mapRetailer } from '../utils/format.js';

const router = Router();

/** GET /api/v1/retailer/profile */
router.get(
  '/profile',
  authenticate,
  asyncHandler(async (req, res) => {
    const row = await getRetailerById(req.retailer.retailerId);
    if (!row) {
      return sendFail(res, 404, 'NOT_FOUND', 'Retailer profile not found.', req);
    }
    return sendOk(res, mapRetailer(row));
  }),
);

export default router;

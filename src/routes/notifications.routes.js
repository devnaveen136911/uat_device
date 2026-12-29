import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import {
  listNotificationsForRetailer,
  markAllNotificationsReadForRetailer,
  markNotificationReadForRetailer,
} from '../repositories/workspaceRepo.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import { mapNotification } from '../utils/format.js';

const router = Router();

/** GET /api/v1/notifications?unread= */
router.get(
  '/',
  authenticate,
  asyncHandler(async (req, res) => {
    const rawUnread = String(req.query.unread || '').toLowerCase();
    const unreadOnly = rawUnread === 'true' || rawUnread === '1';
    const rows = await listNotificationsForRetailer({
      retailerId: req.retailer.retailerId,
      unreadOnly,
    });
    return sendOk(res, rows.map(mapNotification));
  }),
);

/** POST /api/v1/notifications/read-all */
router.post(
  '/read-all',
  authenticate,
  asyncHandler(async (req, res) => {
    const rows = await markAllNotificationsReadForRetailer(req.retailer.retailerId);
    return sendOk(res, rows.map(mapNotification));
  }),
);

/** POST /api/v1/notifications/:id/read */
router.post(
  '/:id/read',
  authenticate,
  asyncHandler(async (req, res) => {
    const rawId = String(req.params.id || '').trim();
    if (!/^\d+$/.test(rawId)) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Invalid notification ID.', req);
    }
    const rows = await markNotificationReadForRetailer({
      retailerId: req.retailer.retailerId,
      notificationId: rawId,
    });
    return sendOk(res, rows.map(mapNotification));
  }),
);

export default router;

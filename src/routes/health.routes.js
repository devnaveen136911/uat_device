import { Router } from 'express';
import { APP_VERSION, env } from '../config/env.js';
import { getKycModes } from '../integrations/modes.js';
import { pingDb } from '../db/pool.js';
import { asyncHandler, sendOk } from '../utils/envelope.js';

const router = Router();

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const dbUp = await pingDb();
    return sendOk(res, {
      db: dbUp ? 'up' : 'down',
      version: APP_VERSION,
      vendorMode: env.VENDOR_MODE,
      kycModes: getKycModes(),
      testMode: env.relaxLimits,
    });
  }),
);

export default router;

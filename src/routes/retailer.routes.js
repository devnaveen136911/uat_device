import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { getRetailerById } from '../repositories/authRepo.js';
import { getSignedAgreementSession } from '../repositories/onboardingRepo.js';
import { readSignedAgreement } from '../services/dealerAgreement.js';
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

/** GET /api/v1/retailer/agreement: the logged-in retailer's own signed agreement as a PDF */
router.get(
  '/agreement',
  authenticate,
  asyncHandler(async (req, res) => {
    const session = await getSignedAgreementSession(req.retailer.retailerId);
    const pdf = session && (await readSignedAgreement(session.esign_session_id));
    if (!pdf) return sendFail(res, 404, 'NOT_FOUND', 'There is no signed PDF for this shop. Agreements signed in practice mode have none.', req);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="Dealer-Agreement.pdf"', 'Cache-Control': 'no-store' });
    return res.send(pdf);
  }),
);

export default router;

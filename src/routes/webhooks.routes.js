import crypto from 'node:crypto';
import { Router } from 'express';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { writeVendorCallLog } from '../integrations/routeStore.js';
import { updateKycSessionStatus } from '../repositories/onboardingRepo.js';
import {
  getActiveOrPendingMandates,
  getMandateRow,
  markLockEnrolled,
  updateLoanEsignSigned,
  updateMandateStatusRow,
} from '../repositories/phase13Repo.js';
import { sha256 } from '../utils/crypto.js';
import { sendFail, sendOk } from '../utils/envelope.js';

const router = Router();

// In-memory 24h webhook event dedupe set (backed by vendor_call_log for audit)
const seenEvents = new Map();
const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;

export function clearWebhookDedupeForTest() {
  seenEvents.clear();
}

function verifySignature(req, res, next) {
  const secret = String(req.app?.locals?.webhookSecret ?? env.WEBHOOK_SECRET ?? '').trim();
  if (!secret) {
    if (env.isProd) {
      return sendFail(res, 401, 'UNAUTHENTICATED', 'Webhook signature secret is not configured.', req);
    }
    return next();
  }

  const sig = String(
    req.get('X-Webhook-Signature') || req.get('X-Digio-Checksum') || '',
  ).trim();
  if (!sig) {
    return sendFail(res, 401, 'UNAUTHENTICATED', 'Missing webhook signature.', req);
  }

  const raw = req.rawBody !== undefined ? req.rawBody : JSON.stringify(req.body || {});
  const expected = crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return sendFail(res, 401, 'UNAUTHENTICATED', 'Invalid webhook signature.', req);
  }
  return next();
}

function dedupeKey(source, body) {
  const explicit = body?.eventId || body?.event_id || body?.id;
  if (explicit) return `${source}:${explicit}`;
  return `${source}:${sha256(JSON.stringify(body || {}))}`;
}

function isDuplicate(key) {
  const now = Date.now();
  const exp = seenEvents.get(key);
  if (exp && exp > now) return true;
  seenEvents.set(key, now + DEDUPE_TTL_MS);
  return false;
}

function ackAndProcess(source, service, vendor, req, res, handler) {
  const key = dedupeKey(source, req.body);
  if (isDuplicate(key)) {
    return sendOk(res, { received: true, duplicate: true });
  }

  // Fast 200 per API_CONTRACT §12; background processing via setImmediate
  const payload = req.body || {};
  const requestId = req.id;
  sendOk(res, { received: true });

  setImmediate(async () => {
    const started = Date.now();
    try {
      await handler(payload);
      await writeVendorCallLog({
        requestId,
        applicationId: payload.fileNo || payload.sessionId || null,
        service: `webhook.${service}`,
        vendor,
        durationMs: Date.now() - started,
        httpStatus: 200,
        resultClass: 'OK',
      });
    } catch (err) {
      logger.error({
        msg: 'Webhook background processing error',
        source,
        vendor,
        requestId,
        errMessage: err?.message,
      });
      await writeVendorCallLog({
        requestId,
        applicationId: payload.fileNo || null,
        service: `webhook.${service}`,
        vendor,
        durationMs: Date.now() - started,
        httpStatus: 500,
        resultClass: 'TECHNICAL',
      });
    }
  });
}

router.use(verifySignature);

/** POST /api/v1/webhooks/digilocker/:vendor */
router.post('/digilocker/:vendor', (req, res) => {
  const vendor = String(req.params.vendor || 'unknown').slice(0, 30);
  return ackAndProcess(`digilocker:${vendor}`, 'digilocker', vendor, req, res, async (p) => {
    if (p.kycSessionId && p.status) {
      await updateKycSessionStatus({
        kycSessionId: String(p.kycSessionId),
        status: String(p.status).toUpperCase(),
      });
    }
  });
});

/** POST /api/v1/webhooks/esign/digio */
router.post('/esign/digio', (req, res) => {
  return ackAndProcess('esign:digio', 'esign', 'digio', req, res, async (p) => {
    if (p.fileNo && p.esignSessionId && String(p.status || '').toUpperCase() === 'SIGNED') {
      await updateLoanEsignSigned({
        fileNo: String(p.fileNo),
        esignSessionId: String(p.esignSessionId),
        refId: p.refId ? String(p.refId) : null,
      });
    }
  });
});

/** POST /api/v1/webhooks/mandate/digio (includes late-event protection!) */
router.post('/mandate/digio', (req, res) => {
  return ackAndProcess('mandate:digio', 'mandate', 'digio', req, res, async (p) => {
    const mandateId = p.mandateId ? String(p.mandateId) : null;
    if (!mandateId) return;
    const row = await getMandateRow(mandateId);
    if (!row) return;

    const status = String(p.status || '').toUpperCase();
    // Late event arriving for a mandate that was already replaced/cancelled
    if (row.status === 'CANCELLED' && status === 'ACTIVE') {
      const others = await getActiveOrPendingMandates(row.file_no);
      logger.warn({
        msg: 'Late ACTIVE webhook received for cancelled mandate; keeping current mandate',
        mandateId,
        fileNo: row.file_no,
        activeMandateCount: others.length,
      });
      await updateMandateStatusRow({
        mandateId,
        fileNo: null, // do NOT overwrite the newer mandate on loan_file
        status: 'CANCELLED',
        reason: 'Late success ignored; newer mandate kept',
      });
      return;
    }

    if (status === 'ACTIVE' || status === 'FAILED') {
      await updateMandateStatusRow({
        mandateId,
        fileNo: row.file_no,
        status,
        umrn: p.umrn ? String(p.umrn) : null,
        reason: p.reason ? String(p.reason) : null,
      });
    }
  });
});

/** POST /api/v1/webhooks/lock/rocketpay */
router.post('/lock/rocketpay', (req, res) => {
  return ackAndProcess('lock:rocketpay', 'lock', 'rocketpay', req, res, async (p) => {
    if (p.fileNo && String(p.stage || '').toUpperCase() === 'ENROLLED') {
      await markLockEnrolled({ fileNo: String(p.fileNo), stage: 'ENROLLED' });
    }
  });
});

/** POST /api/v1/webhooks/sms/:vendor */
router.post('/sms/:vendor', (req, res) => {
  const vendor = String(req.params.vendor || 'smartflo').slice(0, 30);
  return ackAndProcess(`sms:${vendor}`, 'sms', vendor, req, res, async (p) => {
    // Log delivery status without ever logging OTP or raw mobile
    logger.info({
      msg: 'SMS delivery status received',
      vendor,
      status: p.status ? String(p.status).slice(0, 30) : 'UNKNOWN',
      callbackData: p.callbackData ? String(p.callbackData).slice(0, 64) : null,
    });
  });
});

export default router;

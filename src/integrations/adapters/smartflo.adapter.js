/**
 * Tata Tele Business Services - Smartflo OTP adapter (SMS primary, WhatsApp backup).
 * WhatsApp call pattern copied from backend/src/services/whatsapp.smartflo.js:
 *   POST {SMARTFLO_BASE_URL}/whatsapp-cloud/messages
 *   Header: Authorization: [scheme ]<SMARTFLO_API_TOKEN>
 *
 * API reference: https://help.omni.tatatelebusiness.com/api-reference
 * TODO(Smartflo SMS): The public Omni API reference does not expose the exact SMS send
 * endpoint/payload without portal login. Do NOT guess. Once confirmed from Smartflo
 * Admin -> Channels -> SMS -> Developers, set SMARTFLO_SMS_SEND_PATH (and adjust the
 * SMS payload fields below if your tenant expects different keys). Until then, SMS
 * stays in fake mode even if OTP_MODE=real.
 */
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { ERROR_CLASS, VendorError, getErrorClass } from '../errors.js';
import { vendorFetch } from '../httpClient.js';

const VENDOR = 'smartflo';

const REQUIRED_OTP_KEYS = [
  'SMARTFLO_BASE_URL',
  'SMARTFLO_API_TOKEN',
  'SMARTFLO_SMS_SENDER_ID',
  'SMARTFLO_SMS_DLT_ENTITY_ID',
  'SMARTFLO_SMS_DLT_TEMPLATE_ID',
  'SMARTFLO_WA_OTP_TEMPLATE',
  'SMARTFLO_WA_OTP_LANG',
];

let warnedFallback = false;

export function getMissingOtpEnvKeys(cfg = env) {
  return REQUIRED_OTP_KEYS.filter((k) => !String(cfg[k] || '').trim());
}

/** Resolves effective OTP mode ('fake' | 'real'). Falls back to 'fake' when env values are missing. */
export function resolveOtpMode(cfg = env) {
  const requested = (cfg.OTP_MODE || cfg.VENDOR_MODE || 'fake').toLowerCase();
  if (requested !== 'real') return 'fake';
  const missing = getMissingOtpEnvKeys(cfg);
  if (missing.length > 0) {
    if (!warnedFallback) {
      warnedFallback = true;
      logger.warn({
        msg: 'OTP_MODE=real requested but Smartflo env values are missing; falling back to fake mode',
        missingKeys: missing,
      });
    }
    return 'fake';
  }
  return 'real';
}

export function resetOtpWarningForTest() {
  warnedFallback = false;
}

function authHeader(cfg) {
  const token = String(cfg.SMARTFLO_API_TOKEN || '').trim();
  const scheme = String(cfg.SMARTFLO_AUTH_SCHEME || '').trim();
  return scheme ? `${scheme} ${token}` : token;
}

function formatE164India(mobileDigits) {
  const digits = String(mobileDigits || '').replace(/\D/g, '').slice(-10);
  return `+91${digits}`;
}

/** DLT-approved OTP message text (only the OTP is a variable). */
function buildSmsOtpText(otp) {
  return `Your Arman Device Partner OTP is ${otp}. Do not share it with anyone.`;
}

async function sendSms({ mobile, otp, callbackData, timeoutMs, cfg, fetchFn }) {
  const smsPath = String(cfg.SMARTFLO_SMS_SEND_PATH || '').trim();
  if (!smsPath) {
    // TODO: confirm exact Smartflo SMS endpoint & field names from Smartflo Admin > SMS > Developers.
    logger.warn({
      msg: 'OTP SMS sent (fake fallback: SMARTFLO_SMS_SEND_PATH not configured)',
      vendor: VENDOR,
      channel: 'sms',
    });
    return { sent: true, channel: 'sms', vendor: VENDOR, vendorRef: `fake_sms_${callbackData}` };
  }

  const base = String(cfg.SMARTFLO_BASE_URL).replace(/\/+$/, '');
  const path = smsPath.startsWith('/') ? smsPath : `/${smsPath}`;
  const res = await vendorFetch(`${base}${path}`, {
    method: 'POST',
    vendor: VENDOR,
    timeoutMs,
    fetchFn,
    headers: {
      Authorization: authHeader(cfg),
      'Content-Type': 'application/json',
    },
    body: {
      senderId: cfg.SMARTFLO_SMS_SENDER_ID,
      entityId: cfg.SMARTFLO_SMS_DLT_ENTITY_ID,
      templateId: cfg.SMARTFLO_SMS_DLT_TEMPLATE_ID,
      mobileNumber: `91${String(mobile).replace(/\D/g, '').slice(-10)}`,
      message: buildSmsOtpText(otp),
      callbackData: String(callbackData),
    },
  });

  return {
    sent: true,
    channel: 'sms',
    vendor: VENDOR,
    vendorRef: res.data?.id ? String(res.data.id) : null,
  };
}

async function sendWhatsApp({ mobile, otp, callbackData, timeoutMs, cfg, fetchFn }) {
  const base = String(cfg.SMARTFLO_BASE_URL).replace(/\/+$/, '');
  const payload = {
    to: formatE164India(mobile),
    type: 'template',
    source: 'external',
    template: {
      name: cfg.SMARTFLO_WA_OTP_TEMPLATE,
      language: { code: cfg.SMARTFLO_WA_OTP_LANG },
      components: [
        {
          type: 'body',
          parameters: [{ type: 'text', text: String(otp) }],
        },
      ],
    },
    metaData: { custom_callback_data: String(callbackData) },
  };

  const res = await vendorFetch(`${base}/whatsapp-cloud/messages`, {
    method: 'POST',
    vendor: VENDOR,
    timeoutMs,
    fetchFn,
    headers: {
      Authorization: authHeader(cfg),
      'Content-Type': 'application/json',
    },
    body: payload,
  });

  return {
    sent: true,
    channel: 'whatsapp',
    vendor: VENDOR,
    vendorRef: res.data?.id ? String(res.data.id) : null,
  };
}

function chooseChannelOrder(meta = {}) {
  const preferred = String(meta.preferChannel || meta.channel || '').toLowerCase();
  if (preferred === 'whatsapp') return ['whatsapp', 'sms'];
  const prev = String(meta.previousChannel || '').toLowerCase();
  if (prev === 'sms') return ['whatsapp', 'sms'];
  if (prev === 'whatsapp') return ['sms', 'whatsapp'];
  return ['sms', 'whatsapp'];
}

export async function callSmartflo(service, payload, ctx = {}) {
  if (service !== 'otp') {
    throw new VendorError(`Smartflo does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const cfg = ctx.envConfig || env;
  const fetchFn = ctx.fetchFn || fetch;
  const timeoutMs = ctx.timeoutMs || 8000;
  const order = chooseChannelOrder(ctx);
  const mode = resolveOtpMode(cfg);

  if (mode === 'fake') {
    const channel = order[0];
    logger.info({
      msg: 'OTP sent',
      service: 'otp',
      vendor: VENDOR,
      mode: 'fake',
      channel,
      purpose: payload?.purpose,
      requestId: ctx.requestId,
    });
    return {
      ok: true,
      vendor: VENDOR,
      vendorRef: `fake_${channel}_${ctx.requestId || 'otp'}`,
      data: { sent: true, channel, vendor: VENDOR },
    };
  }

  const callbackData = ctx.idempotencyKey || ctx.requestId || 'otp';
  let lastErr = null;

  for (const ch of order) {
    try {
      const result =
        ch === 'sms'
          ? await sendSms({ mobile: payload.mobile, otp: payload.otp, callbackData, timeoutMs, cfg, fetchFn })
          : await sendWhatsApp({ mobile: payload.mobile, otp: payload.otp, callbackData, timeoutMs, cfg, fetchFn });

      logger.info({
        msg: 'OTP sent',
        service: 'otp',
        vendor: VENDOR,
        mode: 'real',
        channel: result.channel,
        purpose: payload?.purpose,
        requestId: ctx.requestId,
      });

      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: result.vendorRef,
        data: { sent: true, channel: result.channel, vendor: VENDOR },
      };
    } catch (err) {
      lastErr = err;
      // Non-retryable / business / bug errors (e.g. bad template, bad number) -> NO retry and NO channel switch
      if (getErrorClass(err) !== ERROR_CLASS.TECHNICAL) {
        throw err;
      }
      logger.warn({
        msg: 'Smartflo OTP channel failed technically; trying backup channel',
        vendor: VENDOR,
        channel: ch,
        status: err?.httpStatus || null,
        requestId: ctx.requestId,
      });
    }
  }

  throw lastErr || new VendorError('All Smartflo OTP channels failed', {
    errorClass: ERROR_CLASS.TECHNICAL,
    code: 'SERVICE_BUSY',
    vendor: VENDOR,
    retryable: true,
  });
}

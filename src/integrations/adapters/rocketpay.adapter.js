/**
 * RocketPay device lock adapter (lock.register, lock.status).
 */
import { env } from '../../config/env.js';
import { ERROR_CLASS, VendorError } from '../errors.js';
import { vendorFetch } from '../httpClient.js';
import { makeUuid } from '../../utils/crypto.js';

const VENDOR = 'rocketpay';

function isReal(cfg) {
  return (
    cfg.VENDOR_MODE === 'real' &&
    Boolean(String(cfg.ROCKETPAY_BASE_URL || '').trim()) &&
    Boolean(String(cfg.ROCKETPAY_API_TOKEN || '').trim())
  );
}

export async function callRocketpay(service, payload, ctx = {}) {
  const cfg = ctx.envConfig || env;
  if (!isReal(cfg)) {
    const ref = `rp_fake_${makeUuid().slice(0, 8)}`;
    if (service === 'lock.register') {
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          deviceId: ref,
          imei1: payload?.imei1 || null,
          stage: 'REGISTERED',
          enrolQrUrl: `https://example.invalid/rocketpay/qr/${ref}`,
        },
      };
    }
    if (service === 'lock.status') {
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: payload?.deviceId || ref,
        data: {
          stage: 'ENROLLED',
          enrolledAt: new Date().toISOString(),
          policy: 'Arman Standard EMI Lock',
        },
      };
    }
    throw new VendorError(`RocketPay does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const base = String(cfg.ROCKETPAY_BASE_URL).replace(/\/+$/, '');
  const fetchFn = ctx.fetchFn || fetch;
  const timeoutMs = ctx.timeoutMs || 8000;

  if (service === 'lock.register') {
    const res = await vendorFetch(`${base}/devices/register`, {
      method: 'POST',
      vendor: VENDOR,
      timeoutMs,
      fetchFn,
      headers: { Authorization: `Bearer ${cfg.ROCKETPAY_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: { imei1: payload?.imei1, fileNo: payload?.fileNo },
    });
    return { ok: true, vendor: VENDOR, vendorRef: res.data?.deviceId || null, data: res.data || {} };
  }
  if (service === 'lock.status') {
    const res = await vendorFetch(`${base}/devices/${encodeURIComponent(payload?.deviceId || '')}/status`, {
      method: 'GET',
      vendor: VENDOR,
      timeoutMs,
      fetchFn,
      headers: { Authorization: `Bearer ${cfg.ROCKETPAY_API_TOKEN}` },
    });
    return { ok: true, vendor: VENDOR, vendorRef: payload?.deviceId || null, data: res.data || {} };
  }

  throw new VendorError(`RocketPay does not support service "${service}"`, {
    errorClass: ERROR_CLASS.BUG,
    code: 'VALIDATION_ERROR',
    vendor: VENDOR,
    retryable: false,
  });
}

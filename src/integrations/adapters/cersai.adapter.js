/**
 * CERSAI CKYCRR 2.0 adapter (ckyc.search, ckyc.download).
 * Not found -> BUSINESS result (caller moves to DigiLocker path).
 */
import { env } from '../../config/env.js';
import { ERROR_CLASS, VendorError } from '../errors.js';
import { vendorFetch } from '../httpClient.js';
import { makeUuid } from '../../utils/crypto.js';

const VENDOR = 'cersai';

function isReal(cfg) {
  return (
    cfg.VENDOR_MODE === 'real' &&
    Boolean(String(cfg.CERSAI_BASE_URL || '').trim()) &&
    Boolean(String(cfg.CERSAI_API_KEY || '').trim())
  );
}

export async function callCersai(service, payload, ctx = {}) {
  const cfg = ctx.envConfig || env;
  if (!isReal(cfg)) {
    const ref = `ckyc_fake_${makeUuid().slice(0, 8)}`;
    if (service === 'ckyc.search') {
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { found: true, ckycRef: ref } };
    }
    if (service === 'ckyc.download') {
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: payload?.ckycRef || ref,
        data: { name: 'Ramesh Sharma', dob: '1990-05-14', gender: 'M', addressMasked: 'Ahmedabad, Gujarat', photoAvailable: true },
      };
    }
    throw new VendorError(`CERSAI does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const base = String(cfg.CERSAI_BASE_URL).replace(/\/+$/, '');
  const fetchFn = ctx.fetchFn || fetch;
  const timeoutMs = ctx.timeoutMs || 8000;
  const path = service === 'ckyc.search' ? '/ckyc/search' : service === 'ckyc.download' ? '/ckyc/download' : null;
  if (!path) {
    throw new VendorError(`CERSAI does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const res = await vendorFetch(`${base}${path}`, {
    method: 'POST',
    vendor: VENDOR,
    timeoutMs,
    fetchFn,
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': cfg.CERSAI_API_KEY,
      ...(cfg.CERSAI_CLIENT_ID ? { 'X-Client-Id': cfg.CERSAI_CLIENT_ID } : {}),
    },
    body: payload,
  });

  return {
    ok: true,
    vendor: VENDOR,
    vendorRef: res.data?.ckycRef || res.data?.requestId || null,
    data: res.data || {},
  };
}

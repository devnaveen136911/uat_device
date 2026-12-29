/**
 * TransUnion CIBIL credit bureau adapter (backup for credit.pull).
 */
import { env } from '../../config/env.js';
import { ERROR_CLASS, VendorError } from '../errors.js';
import { vendorFetch } from '../httpClient.js';
import { makeUuid } from '../../utils/crypto.js';

const VENDOR = 'cibil';

function isReal(cfg) {
  return (
    cfg.VENDOR_MODE === 'real' &&
    Boolean(String(cfg.CIBIL_BASE_URL || '').trim()) &&
    Boolean(String(cfg.CIBIL_API_KEY || '').trim())
  );
}

export async function callCibil(service, payload, ctx = {}) {
  if (service !== 'credit.pull') {
    throw new VendorError(`CIBIL does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const cfg = ctx.envConfig || env;
  if (!isReal(cfg)) {
    const ref = `cibil_fake_${makeUuid().slice(0, 8)}`;
    return {
      ok: true,
      vendor: VENDOR,
      vendorRef: ref,
      data: {
        bureau: 'CIBIL',
        score: payload?.simulateNoHistory ? null : 736,
        noHistory: Boolean(payload?.simulateNoHistory),
        rawReport: { fake: true, ref },
      },
    };
  }

  const base = String(cfg.CIBIL_BASE_URL).replace(/\/+$/, '');
  const res = await vendorFetch(`${base}/credit/pull`, {
    method: 'POST',
    vendor: VENDOR,
    timeoutMs: ctx.timeoutMs || 10000,
    fetchFn: ctx.fetchFn || fetch,
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': cfg.CIBIL_API_KEY,
    },
    body: {
      memberCode: cfg.CIBIL_MEMBER_CODE,
      pan: payload?.pan,
      name: payload?.name,
      dob: payload?.dob,
      mobile: payload?.mobile,
      consent: 'Y',
    },
  });

  return {
    ok: true,
    vendor: VENDOR,
    vendorRef: res.data?.reportId || null,
    data: {
      bureau: 'CIBIL',
      score: res.data?.score ?? null,
      noHistory: Boolean(res.data?.noHistory || res.data?.score == null),
      rawReport: res.data || null,
    },
  };
}

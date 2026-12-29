/**
 * CRIF High Mark credit bureau adapter (primary for credit.pull).
 */
import { env } from '../../config/env.js';
import { ERROR_CLASS, VendorError } from '../errors.js';
import { vendorFetch } from '../httpClient.js';
import { makeUuid } from '../../utils/crypto.js';

const VENDOR = 'crif';

function isReal(cfg) {
  return (
    cfg.VENDOR_MODE === 'real' &&
    Boolean(String(cfg.CRIF_BASE_URL || '').trim()) &&
    Boolean(String(cfg.CRIF_API_KEY || '').trim())
  );
}

export async function callCrif(service, payload, ctx = {}) {
  if (service !== 'credit.pull') {
    throw new VendorError(`CRIF does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const cfg = ctx.envConfig || env;
  if (!isReal(cfg)) {
    const ref = `crif_fake_${makeUuid().slice(0, 8)}`;
    return {
      ok: true,
      vendor: VENDOR,
      vendorRef: ref,
      data: {
        bureau: 'CRIF',
        score: payload?.simulateNoHistory ? null : 742,
        noHistory: Boolean(payload?.simulateNoHistory),
        rawReport: { fake: true, ref },
      },
    };
  }

  const base = String(cfg.CRIF_BASE_URL).replace(/\/+$/, '');
  const res = await vendorFetch(`${base}/credit/pull`, {
    method: 'POST',
    vendor: VENDOR,
    timeoutMs: ctx.timeoutMs || 10000,
    fetchFn: ctx.fetchFn || fetch,
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': cfg.CRIF_API_KEY,
    },
    body: {
      userId: cfg.CRIF_USER_ID,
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
      bureau: 'CRIF',
      score: res.data?.score ?? null,
      noHistory: Boolean(res.data?.noHistory || res.data?.score == null),
      rawReport: res.data || null,
    },
  };
}

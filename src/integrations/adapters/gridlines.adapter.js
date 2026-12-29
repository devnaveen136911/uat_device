/**
 * Gridlines KYC adapter (PAN, GST, DigiLocker, Aadhaar OTP, bank penny drop, face match).
 * Request patterns copied from backend/src/controllers/pan.controller.js and liveness.controller.js:
 *   Header: X-API-Key, X-Auth-Type: API-Key
 *   Base: TEST -> https://api-dev.gridlines.io | LIVE -> https://api.gridlines.io
 *   Success code: data.code === '1000'
 */
import { env } from '../../config/env.js';
import { ERROR_CLASS, VendorError } from '../errors.js';
import { vendorFetch } from '../httpClient.js';
import { makeUuid } from '../../utils/crypto.js';

const VENDOR = 'gridlines';
const BASES = { TEST: 'https://api-dev.gridlines.io', LIVE: 'https://api.gridlines.io' };

function isReal(cfg) {
  return cfg.VENDOR_MODE === 'real' && Boolean(String(cfg.GRIDLINES_API_KEY || '').trim());
}

function baseUrl(cfg) {
  return BASES[cfg.GRIDLINES_ENV] || BASES.TEST;
}

function headers(cfg) {
  return {
    'X-API-Key': cfg.GRIDLINES_API_KEY,
    'X-Auth-Type': 'API-Key',
    'Content-Type': 'application/json',
  };
}

function fakeResponse(service, payload) {
  const ref = `gl_fake_${makeUuid().slice(0, 8)}`;
  switch (service) {
    case 'pan.verify':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          pan: String(payload?.pan || 'ABCDE1234F').toUpperCase(),
          panName: payload?.name || 'RAMESH SHARMA',
          status: 'VALID',
        },
      };
    case 'gst.verify': {
      const gstin = String(payload?.gstin || '24ABCDE1234F1Z5').toUpperCase();
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          gstin,
          tradeName: 'Shree Sai Mobile Point',
          legalName: 'Ramesh Sharma',
          address: 'CG Road, Ahmedabad, Gujarat 380009',
          status: 'ACTIVE',
          pan: gstin.slice(2, 12),
        },
      };
    }
    case 'digilocker.start':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          kycSessionId: ref,
          consentUrl: `https://example.invalid/digilocker/${ref}`,
          status: 'PENDING',
        },
      };
    case 'digilocker.status':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: payload?.kycSessionId || ref,
        data: {
          status: 'DONE',
          name: 'Ramesh Sharma',
          dob: '1990-05-14',
          gender: 'M',
          address: 'Ahmedabad, Gujarat',
        },
      };
    case 'aadhaar.otp': {
      const last4 = String(payload?.aadhaar || '').replace(/\D/g, '').slice(-4) || '7890';
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: { sent: true, last4, kycSessionId: ref },
      };
    }
    case 'aadhaar.verify':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: payload?.kycSessionId || ref,
        data: {
          verified: true,
          name: payload?.name || 'Ramesh Sharma',
          dob: '1990-05-14',
          gender: 'M',
          addressMasked: 'Ahmedabad, Gujarat',
        },
      };
    case 'bank.verify': {
      const acct = String(payload?.accountNo || '').replace(/\D/g, '');
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          accountLast4: acct.slice(-4) || '4521',
          nameAtBank: payload?.holder || 'RAMESH SHARMA',
          nameMatchScore: 95,
        },
      };
    }
    case 'face.match':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          faceScore: 92,
          matched: true,
          livenessPassed: true,
        },
      };
    default:
      throw new VendorError(`Gridlines does not support service "${service}"`, {
        errorClass: ERROR_CLASS.BUG,
        code: 'VALIDATION_ERROR',
        vendor: VENDOR,
        retryable: false,
      });
  }
}

export async function callGridlines(service, payload, ctx = {}) {
  const cfg = ctx.envConfig || env;
  if (!isReal(cfg)) {
    return fakeResponse(service, payload);
  }

  const fetchFn = ctx.fetchFn || fetch;
  const timeoutMs = ctx.timeoutMs || 8000;
  const base = baseUrl(cfg).replace(/\/+$/, '');

  const pathMap = {
    'pan.verify': { path: cfg.GRIDLINES_PAN_PATH, body: { pan_id: payload?.pan, consent: 'Y' } },
    'gst.verify': { path: cfg.GRIDLINES_GST_PATH, body: { gstin: payload?.gstin, consent: 'Y' } },
    'digilocker.start': { path: cfg.GRIDLINES_DIGILOCKER_PATH, body: { redirect_url: payload?.redirectUrl, consent: 'Y' } },
    'digilocker.status': { path: cfg.GRIDLINES_DIGILOCKER_PATH, body: { transaction_id: payload?.kycSessionId } },
    'aadhaar.otp': { path: cfg.GRIDLINES_AADHAAR_OTP_PATH, body: { aadhaar_number: payload?.aadhaar, consent: 'Y' } },
    'aadhaar.verify': { path: cfg.GRIDLINES_AADHAAR_OTP_PATH, body: { transaction_id: payload?.kycSessionId, otp: payload?.otp } },
    'bank.verify': { path: cfg.GRIDLINES_BANK_PATH, body: { account_number: payload?.accountNo, ifsc: payload?.ifsc, consent: 'Y' } },
    'face.match': { path: cfg.GRIDLINES_LIVENESS_PATH, body: { base64_data: payload?.imageBase64, consent: 'Y' } },
  };

  const spec = pathMap[service];
  if (!spec) {
    throw new VendorError(`Gridlines does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }
  if (!spec.path) {
    throw new VendorError(`Gridlines endpoint path missing for ${service}`, {
      errorClass: ERROR_CLASS.TECHNICAL,
      code: 'VENDOR_NOT_CONFIGURED',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const p = spec.path.startsWith('/') ? spec.path : `/${spec.path}`;
  const res = await vendorFetch(`${base}${p}`, {
    method: 'POST',
    vendor: VENDOR,
    timeoutMs,
    fetchFn,
    headers: headers(cfg),
    body: spec.body,
  });

  const d = res.data?.data ?? res.data ?? {};
  const code = d.code != null ? String(d.code) : null;
  if (!code) {
    throw new VendorError('Gridlines returned unexpected response shape', {
      errorClass: ERROR_CLASS.TECHNICAL,
      code: 'VENDOR_BAD_RESPONSE',
      httpStatus: res.status,
      vendor: VENDOR,
      retryable: true,
    });
  }

  if (code !== '1000') {
    throw new VendorError(String(d.message || 'Verification failed'), {
      errorClass: ERROR_CLASS.BUSINESS,
      code: service === 'pan.verify' ? 'PAN_NOT_FOUND' : service === 'gst.verify' ? 'GSTIN_NOT_FOUND' : 'BUSINESS_REJECTED',
      httpStatus: 422,
      vendor: VENDOR,
      retryable: false,
    });
  }

  const ref = res.data?.request_id || d.transaction_id || null;
  if (service === 'pan.verify') {
    const panData = d.pan_data || {};
    const panName =
      panData.name || [panData.first_name, panData.middle_name, panData.last_name].filter(Boolean).join(' ') || null;
    return { ok: true, vendor: VENDOR, vendorRef: ref, data: { pan: payload?.pan, panName, status: 'VALID' } };
  }
  if (service === 'gst.verify') {
    const g = d.gstin_data || d;
    return {
      ok: true,
      vendor: VENDOR,
      vendorRef: ref,
      data: {
        gstin: payload?.gstin,
        tradeName: g.trade_name || null,
        legalName: g.legal_name || null,
        address: g.principal_address?.address || g.address || null,
        status: g.status || 'ACTIVE',
        pan: String(payload?.gstin || '').slice(2, 12),
      },
    };
  }
  if (service === 'face.match') {
    const rawScore = Number(d.confidence);
    const faceScore = Number.isFinite(rawScore) ? Math.round(rawScore <= 1 ? rawScore * 100 : rawScore) : 0;
    return { ok: true, vendor: VENDOR, vendorRef: ref, data: { faceScore, matched: faceScore >= 70, livenessPassed: true } };
  }
  return { ok: true, vendor: VENDOR, vendorRef: ref, data: d };
}

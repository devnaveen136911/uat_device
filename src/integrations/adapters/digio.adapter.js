/**
 * Digio adapter (DigiLocker, GST, PAN-via-DigiLocker, Aadhaar OTP, e-Sign, e-Mandate).
 * Supports fake mode (default) and real mode (Basic auth with DIGIO_CLIENT_ID / DIGIO_CLIENT_SECRET).
 */
import { env } from '../../config/env.js';
import { ERROR_CLASS, VendorError } from '../errors.js';
import { vendorFetch } from '../httpClient.js';
import { makeUuid } from '../../utils/crypto.js';

const VENDOR = 'digio';

function isReal(cfg) {
  return (
    cfg.VENDOR_MODE === 'real' &&
    Boolean(String(cfg.DIGIO_BASE_URL || '').trim()) &&
    Boolean(String(cfg.DIGIO_CLIENT_ID || '').trim()) &&
    Boolean(String(cfg.DIGIO_CLIENT_SECRET || '').trim())
  );
}

function authHeader(cfg) {
  const pair = `${cfg.DIGIO_CLIENT_ID}:${cfg.DIGIO_CLIENT_SECRET}`;
  return `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`;
}

function fakeResponse(service, payload) {
  const ref = `dg_fake_${makeUuid().slice(0, 8)}`;
  switch (service) {
    case 'digilocker.start':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { kycSessionId: ref, consentUrl: `https://example.invalid/digio/digilocker/${ref}`, status: 'PENDING' } };
    case 'digilocker.status':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.kycSessionId || ref, data: { status: 'DONE', name: 'Ramesh Sharma', dob: '1990-05-14', gender: 'M', address: 'Ahmedabad, Gujarat' } };
    case 'pan.verify':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { pan: String(payload?.pan || 'ABCDE1234F').toUpperCase(), panName: payload?.name || 'RAMESH SHARMA', status: 'VALID' } };
    case 'gst.verify': {
      const gstin = String(payload?.gstin || '24ABCDE1234F1Z5').toUpperCase();
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { gstin, tradeName: 'Shree Sai Mobile Point', legalName: 'Ramesh Sharma', address: 'CG Road, Ahmedabad, Gujarat 380009', status: 'ACTIVE', pan: gstin.slice(2, 12) } };
    }
    case 'aadhaar.otp': {
      const last4 = String(payload?.aadhaar || '').replace(/\D/g, '').slice(-4) || '7890';
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { sent: true, last4, kycSessionId: ref } };
    }
    case 'aadhaar.verify':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.kycSessionId || ref, data: { verified: true, name: payload?.name || 'Ramesh Sharma', dob: '1990-05-14', gender: 'M', addressMasked: 'Ahmedabad, Gujarat' } };
    case 'esign.start':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { esignSessionId: ref, status: 'OTP_SENT' } };
    case 'esign.verify':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.esignSessionId || ref, data: { signed: true, signedAt: new Date().toISOString(), refId: `ESIGN_${ref}` } };
    case 'esign.status':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.esignSessionId || ref, data: { status: 'SIGNED' } };
    case 'mandate.initiate':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { mandateId: ref, method: payload?.method || 'UPI_AUTOPAY', status: 'PENDING', authUrl: `https://example.invalid/digio/mandate/${ref}` } };
    case 'mandate.status':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.mandateId || ref, data: { method: payload?.method || 'UPI_AUTOPAY', status: 'ACTIVE', umrn: `UMRN${Date.now()}`, registeredAt: new Date().toISOString() } };
    default:
      throw new VendorError(`Digio does not support service "${service}"`, {
        errorClass: ERROR_CLASS.BUG,
        code: 'VALIDATION_ERROR',
        vendor: VENDOR,
        retryable: false,
      });
  }
}

export async function callDigio(service, payload, ctx = {}) {
  const cfg = ctx.envConfig || env;
  if (!isReal(cfg)) return fakeResponse(service, payload);

  const base = String(cfg.DIGIO_BASE_URL).replace(/\/+$/, '');
  const fetchFn = ctx.fetchFn || fetch;
  const timeoutMs = ctx.timeoutMs || 8000;

  const pathMap = {
    'digilocker.start': { method: 'POST', path: '/client/kyc/v2/request/with_template', body: payload },
    'digilocker.status': { method: 'POST', path: `/client/kyc/v2/${encodeURIComponent(payload?.kycSessionId || '')}/response`, body: {} },
    'pan.verify': { method: 'POST', path: '/v3/client/kyc/fetch_id_data/PAN', body: { id_no: payload?.pan } },
    'gst.verify': { method: 'POST', path: '/v3/client/kyc/fetch_id_data/GSTIN', body: { id_no: payload?.gstin } },
    'aadhaar.otp': { method: 'POST', path: '/client/kyc/v2/request/aadhaar/otp', body: { aadhaar: payload?.aadhaar } },
    'aadhaar.verify': { method: 'POST', path: '/client/kyc/v2/request/aadhaar/verify', body: { session_id: payload?.kycSessionId, otp: payload?.otp } },
    'esign.start': { method: 'POST', path: '/v2/client/document/uploadpdf', body: payload },
    'esign.verify': { method: 'POST', path: '/v2/client/document/sign', body: payload },
    'esign.status': { method: 'GET', path: `/v2/client/document/${encodeURIComponent(payload?.esignSessionId || '')}` },
    'mandate.initiate': { method: 'POST', path: '/v3/client/mandate/create_form', body: payload },
    'mandate.status': { method: 'GET', path: `/v3/client/mandate/${encodeURIComponent(payload?.mandateId || '')}` },
  };

  const spec = pathMap[service];
  if (!spec) {
    throw new VendorError(`Digio does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const res = await vendorFetch(`${base}${spec.path}`, {
    method: spec.method,
    vendor: VENDOR,
    timeoutMs,
    fetchFn,
    headers: {
      Authorization: authHeader(cfg),
      'Content-Type': 'application/json',
    },
    body: spec.method === 'GET' ? undefined : spec.body,
  });

  return {
    ok: true,
    vendor: VENDOR,
    vendorRef: res.data?.id || res.data?.request_id || null,
    data: res.data || {},
  };
}

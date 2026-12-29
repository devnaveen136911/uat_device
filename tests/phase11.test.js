import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  callSmartflo,
  resetOtpWarningForTest,
  resolveOtpMode,
} from '../src/integrations/adapters/smartflo.adapter.js';
import { ADAPTERS } from '../src/integrations/adapters/index.js';
import { ERROR_CLASS, VendorError } from '../src/integrations/errors.js';
import {
  callVendor,
  getCircuitSnapshot,
  resetGateway,
  setGatewayDeps,
} from '../src/integrations/gateway.js';
import { vendorFetch } from '../src/integrations/httpClient.js';

const FULL_SMARTFLO_ENV = {
  VENDOR_MODE: 'fake',
  OTP_MODE: 'real',
  SMARTFLO_BASE_URL: 'https://omni.example.invalid/v1',
  SMARTFLO_API_TOKEN: 'test-token-not-real',
  SMARTFLO_AUTH_SCHEME: '',
  SMARTFLO_SMS_SEND_PATH: '/sms/send',
  SMARTFLO_SMS_SENDER_ID: 'NMRFIN',
  SMARTFLO_SMS_DLT_ENTITY_ID: '1234567890123456789',
  SMARTFLO_SMS_DLT_TEMPLATE_ID: '9876543210987654321',
  SMARTFLO_WA_OTP_TEMPLATE: 'otp_login_auth',
  SMARTFLO_WA_OTP_LANG: 'en',
};

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

beforeEach(() => {
  resetGateway();
  resetOtpWarningForTest();
});

afterEach(() => {
  resetGateway();
});

describe('Smartflo OTP adapter (Phase 10 completion)', () => {
  it('falls back to fake mode when Smartflo env values are missing', async () => {
    const partial = { ...FULL_SMARTFLO_ENV, SMARTFLO_API_TOKEN: '' };
    expect(resolveOtpMode(partial)).toBe('fake');

    const fetchFn = vi.fn();
    const res = await callSmartflo(
      'otp',
      { mobile: '9876544321', purpose: 'LOGIN', otp: '123456' },
      { envConfig: partial, fetchFn, requestId: 'req-fake-1' },
    );
    expect(res.ok).toBe(true);
    expect(res.data.channel).toBe('sms');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('keeps SMS in fake mode when SMARTFLO_SMS_SEND_PATH is blank (no guessed endpoint)', async () => {
    const noSmsPath = { ...FULL_SMARTFLO_ENV, SMARTFLO_SMS_SEND_PATH: '' };
    const fetchFn = vi.fn();
    const res = await callSmartflo(
      'otp',
      { mobile: '9876544321', purpose: 'LOGIN', otp: '654321' },
      { envConfig: noSmsPath, fetchFn, requestId: 'req-no-sms-path' },
    );
    expect(res.ok).toBe(true);
    expect(res.data.channel).toBe('sms');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('SMS ok returns channel=sms', async () => {
    const fetchFn = vi.fn(async (url) => {
      expect(url).toBe('https://omni.example.invalid/v1/sms/send');
      return makeJsonResponse(200, { id: 'sms-req-1' });
    });

    const res = await callSmartflo(
      'otp',
      { mobile: '9876544321', purpose: 'LOGIN', otp: '123456' },
      { envConfig: FULL_SMARTFLO_ENV, fetchFn, requestId: 'req-sms-ok' },
    );
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ sent: true, channel: 'sms', vendor: 'smartflo' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('SMS 5xx fails over to WhatsApp in the same request', async () => {
    const calls = [];
    const fetchFn = vi.fn(async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith('/sms/send')) return makeJsonResponse(503, { error: 'down' });
      return makeJsonResponse(200, { id: 'wa-req-1' });
    });

    const res = await callSmartflo(
      'otp',
      { mobile: '9876544321', purpose: 'LOGIN', otp: '246810' },
      { envConfig: FULL_SMARTFLO_ENV, fetchFn, requestId: 'req-sms-5xx', idempotencyKey: 'idem-otp-1' },
    );
    expect(res.ok).toBe(true);
    expect(res.data.channel).toBe('whatsapp');
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe('https://omni.example.invalid/v1/whatsapp-cloud/messages');
    expect(calls[1].body.to).toBe('+919876544321');
    expect(calls[1].body.template.name).toBe('otp_login_auth');
    expect(calls[1].body.metaData.custom_callback_data).toBe('idem-otp-1');
  });

  it('both SMS and WhatsApp down returns 503 SERVICE_BUSY through gateway', async () => {
    const fetchFn = vi.fn(async () => makeJsonResponse(502, { message: 'bad gateway' }));
    setGatewayDeps({
      backoffMs: 0,
      getRoutesForService: async () => [
        { service: 'otp', vendor: 'smartflo', priority: 1, enabled: true, timeout_ms: 2000, max_retries: 0 },
      ],
      readVendorHealth: async () => null,
      writeVendorHealth: async () => {},
      writeVendorCallLog: async () => {},
    });

    const res = await callVendor(
      'otp',
      { mobile: '9876544321', purpose: 'LOGIN', otp: '111222' },
      { envConfig: FULL_SMARTFLO_ENV, fetchFn, requestId: 'req-both-down' },
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe(503);
    expect(res.code).toBe('SERVICE_BUSY');
    expect(res.message.toLowerCase()).not.toContain('smartflo');
  });

  it('bad template (HTTP 400) does NOT retry and does NOT switch channel', async () => {
    const fetchFn = vi.fn(async () => makeJsonResponse(400, { message: 'template not found' }));
    setGatewayDeps({
      backoffMs: 0,
      getRoutesForService: async () => [
        { service: 'otp', vendor: 'smartflo', priority: 1, enabled: true, timeout_ms: 2000, max_retries: 1 },
      ],
      readVendorHealth: async () => null,
      writeVendorHealth: async () => {},
      writeVendorCallLog: async () => {},
    });

    const res = await callVendor(
      'otp',
      { mobile: '9876544321', purpose: 'LOGIN', otp: '111222' },
      { envConfig: FULL_SMARTFLO_ENV, fetchFn, requestId: 'req-bad-tpl' },
    );
    expect(res.ok).toBe(false);
    expect(res.errorClass).toBe(ERROR_CLASS.BUG);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('resend with previousChannel=sms tries WhatsApp first', async () => {
    const fetchFn = vi.fn(async (url) => {
      expect(url.endsWith('/whatsapp-cloud/messages')).toBe(true);
      return makeJsonResponse(200, { id: 'wa-resend-1' });
    });

    const res = await callSmartflo(
      'otp',
      { mobile: '9876544321', purpose: 'LOGIN', otp: '999888' },
      { envConfig: FULL_SMARTFLO_ENV, fetchFn, previousChannel: 'sms', requestId: 'req-resend' },
    );
    expect(res.ok).toBe(true);
    expect(res.data.channel).toBe('whatsapp');
  });
});

describe('Phase 11 integration gateway & failover (task 3.11)', () => {
  it('switches to backup when primary vendor is fully down (retries once first)', async () => {
    const logs = [];
    let primaryCalls = 0;
    let backupCalls = 0;

    setGatewayDeps({
      backoffMs: 0,
      getRoutesForService: async () => [
        { service: 'pan.verify', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 2000, max_retries: 1 },
        { service: 'pan.verify', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 2000, max_retries: 1 },
      ],
      adapters: {
        gridlines: async () => {
          primaryCalls += 1;
          throw new VendorError('network down', { errorClass: ERROR_CLASS.TECHNICAL, vendor: 'gridlines' });
        },
        digio: async () => {
          backupCalls += 1;
          return { ok: true, vendor: 'digio', vendorRef: 'dg-1', data: { pan: 'ABCDE1234F', panName: 'TEST USER' } };
        },
      },
      readVendorHealth: async () => null,
      writeVendorHealth: async () => {},
      writeVendorCallLog: async (entry) => logs.push(entry),
    });

    const res = await callVendor('pan.verify', { pan: 'ABCDE1234F' }, { requestId: 'r-down' });
    expect(res.ok).toBe(true);
    expect(res.vendor).toBe('digio');
    expect(primaryCalls).toBe(2); // 1 attempt + 1 retry
    expect(backupCalls).toBe(1);
    expect(logs).toHaveLength(3);
    expect(logs[2].resultClass).toBe('OK');
  });

  it('isolates failures per (vendor, service): gst down does not block pan', async () => {
    setGatewayDeps({
      backoffMs: 0,
      consecutiveFailThreshold: 2,
      getRoutesForService: async (svc) => [
        { service: svc, vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 2000, max_retries: 0 },
        { service: svc, vendor: 'digio', priority: 2, enabled: true, timeout_ms: 2000, max_retries: 0 },
      ],
      adapters: {
        gridlines: async (svc) => {
          if (svc === 'gst.verify') {
            throw new VendorError('gst down', { errorClass: ERROR_CLASS.TECHNICAL, httpStatus: 503, vendor: 'gridlines' });
          }
          return { ok: true, vendor: 'gridlines', vendorRef: 'gl-pan', data: { pan: 'ABCDE1234F' } };
        },
        digio: async () => ({ ok: true, vendor: 'digio', vendorRef: 'dg-gst', data: { gstin: '24ABCDE1234F1Z5' } }),
      },
      readVendorHealth: async () => null,
      writeVendorHealth: async () => {},
      writeVendorCallLog: async () => {},
      alertCircuitOpen: async () => {},
    });

    await callVendor('gst.verify', { gstin: '24ABCDE1234F1Z5' });
    await callVendor('gst.verify', { gstin: '24ABCDE1234F1Z5' });
    const snap = getCircuitSnapshot();
    expect(snap['gridlines:gst.verify'].state).toBe('OPEN');

    // Gridlines PAN still succeeds because circuit is per (vendor, service)
    const panRes = await callVendor('pan.verify', { pan: 'ABCDE1234F' });
    expect(panRes.ok).toBe(true);
    expect(panRes.vendor).toBe('gridlines');
  });

  it('handles slow response (timeout), garbled JSON, and HTTP 429 as TECHNICAL', async () => {
    const slowFetch = async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });

    await expect(
      vendorFetch('https://slow.example.invalid', { timeoutMs: 30, vendor: 'gridlines', fetchFn: slowFetch }),
    ).rejects.toMatchObject({ errorClass: ERROR_CLASS.TECHNICAL, code: 'VENDOR_TIMEOUT' });

    await expect(
      vendorFetch('https://garbled.example.invalid', {
        vendor: 'gridlines',
        fetchFn: async () => makeJsonResponse(200, '<<<not json>>>'),
      }),
    ).rejects.toMatchObject({ errorClass: ERROR_CLASS.TECHNICAL, code: 'VENDOR_BAD_RESPONSE' });

    await expect(
      vendorFetch('https://limit.example.invalid', {
        vendor: 'gridlines',
        fetchFn: async () => makeJsonResponse(429, { message: 'rate limit' }),
      }),
    ).rejects.toMatchObject({ errorClass: ERROR_CLASS.TECHNICAL, httpStatus: 429 });
  });

  it('never retries, switches, or opens circuit on BUSINESS errors', async () => {
    let primaryCalls = 0;
    let backupCalls = 0;
    const alerts = [];

    setGatewayDeps({
      backoffMs: 0,
      consecutiveFailThreshold: 2,
      getRoutesForService: async () => [
        { service: 'pan.verify', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 2000, max_retries: 1 },
        { service: 'pan.verify', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 2000, max_retries: 1 },
      ],
      adapters: {
        gridlines: async () => {
          primaryCalls += 1;
          throw new VendorError('PAN not found', {
            errorClass: ERROR_CLASS.BUSINESS,
            code: 'PAN_NOT_FOUND',
            httpStatus: 422,
            vendor: 'gridlines',
            retryable: false,
          });
        },
        digio: async () => {
          backupCalls += 1;
          return { ok: true, vendor: 'digio', data: {} };
        },
      },
      readVendorHealth: async () => null,
      writeVendorHealth: async () => {},
      writeVendorCallLog: async () => {},
      alertCircuitOpen: async (a) => alerts.push(a),
    });

    for (let i = 0; i < 3; i += 1) {
      const res = await callVendor('pan.verify', { pan: 'ZZZZZ9999Z' });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('PAN_NOT_FOUND');
      expect(res.errorClass).toBe(ERROR_CLASS.BUSINESS);
    }

    expect(primaryCalls).toBe(3);
    expect(backupCalls).toBe(0);
    expect(alerts).toHaveLength(0);
    expect(getCircuitSnapshot()['gridlines:pan.verify'].state).toBe('CLOSED');
  });

  it('opens circuit after consecutive failures, mirrors health, fires alert, and skips open vendor', async () => {
    const healthWrites = [];
    const alerts = [];
    let primaryCalls = 0;

    setGatewayDeps({
      backoffMs: 0,
      consecutiveFailThreshold: 5,
      getRoutesForService: async () => [
        { service: 'credit.pull', vendor: 'crif', priority: 1, enabled: true, timeout_ms: 2000, max_retries: 0 },
        { service: 'credit.pull', vendor: 'cibil', priority: 2, enabled: true, timeout_ms: 2000, max_retries: 0 },
      ],
      adapters: {
        crif: async () => {
          primaryCalls += 1;
          throw new VendorError('CRIF 500', { errorClass: ERROR_CLASS.TECHNICAL, httpStatus: 500, vendor: 'crif' });
        },
        cibil: async () => ({ ok: true, vendor: 'cibil', vendorRef: 'cb-1', data: { bureau: 'CIBIL', score: 735 } }),
      },
      readVendorHealth: async () => null,
      writeVendorHealth: async (h) => healthWrites.push(h),
      writeVendorCallLog: async () => {},
      alertCircuitOpen: async (a) => alerts.push(a),
    });

    for (let i = 0; i < 6; i += 1) {
      const res = await callVendor('credit.pull', { pan: 'ABCDE1234F' });
      expect(res.ok).toBe(true);
      expect(res.vendor).toBe('cibil');
    }

    expect(primaryCalls).toBe(5); // 6th call skipped CRIF because circuit opened on 5th
    expect(healthWrites.some((h) => h.vendor === 'crif' && h.state === 'OPEN')).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ service: 'credit.pull', vendor: 'crif' });
  });

  it('skips vendor marked OPEN in shared vendor_health table (cross-server sync)', async () => {
    let primaryCalls = 0;
    setGatewayDeps({
      backoffMs: 0,
      getRoutesForService: async () => [
        { service: 'credit.pull', vendor: 'crif', priority: 1, enabled: true, timeout_ms: 2000, max_retries: 0 },
        { service: 'credit.pull', vendor: 'cibil', priority: 2, enabled: true, timeout_ms: 2000, max_retries: 0 },
      ],
      adapters: {
        crif: async () => {
          primaryCalls += 1;
          return { ok: true, vendor: 'crif', data: { score: 750 } };
        },
        cibil: async () => ({ ok: true, vendor: 'cibil', vendorRef: 'cb-2', data: { bureau: 'CIBIL', score: 730 } }),
      },
      readVendorHealth: async (_svc, vendor) =>
        vendor === 'crif' ? { state: 'OPEN', opened_at: new Date().toISOString() } : null,
      writeVendorHealth: async () => {},
      writeVendorCallLog: async () => {},
    });

    const res = await callVendor('credit.pull', { pan: 'ABCDE1234F' });
    expect(res.ok).toBe(true);
    expect(res.vendor).toBe('cibil');
    expect(primaryCalls).toBe(0);
  });

  it('all adapters work in fake mode with unified response shape', async () => {
    expect(await ADAPTERS.smartflo('otp', { mobile: '9876544321', otp: '123456' }, { envConfig: { VENDOR_MODE: 'fake', OTP_MODE: 'fake' } }))
      .toMatchObject({ ok: true, vendor: 'smartflo', data: { sent: true, channel: 'sms' } });
    expect(await ADAPTERS.gridlines('pan.verify', { pan: 'ABCDE1234F' }, { envConfig: { VENDOR_MODE: 'fake' } }))
      .toMatchObject({ ok: true, vendor: 'gridlines', data: { pan: 'ABCDE1234F' } });
    expect(await ADAPTERS.digio('esign.start', {}, { envConfig: { VENDOR_MODE: 'fake' } }))
      .toMatchObject({ ok: true, vendor: 'digio', data: { status: 'OTP_SENT' } });
    expect(await ADAPTERS.cersai('ckyc.search', { pan: 'ABCDE1234F' }, { envConfig: { VENDOR_MODE: 'fake' } }))
      .toMatchObject({ ok: true, vendor: 'cersai', data: { found: true } });
    expect(await ADAPTERS.crif('credit.pull', { pan: 'ABCDE1234F' }, { envConfig: { VENDOR_MODE: 'fake' } }))
      .toMatchObject({ ok: true, vendor: 'crif', data: { bureau: 'CRIF' } });
    expect(await ADAPTERS.cibil('credit.pull', { pan: 'ABCDE1234F' }, { envConfig: { VENDOR_MODE: 'fake' } }))
      .toMatchObject({ ok: true, vendor: 'cibil', data: { bureau: 'CIBIL' } });
    expect(await ADAPTERS.rocketpay('lock.register', { imei1: '860000000000017' }, { envConfig: { VENDOR_MODE: 'fake' } }))
      .toMatchObject({ ok: true, vendor: 'rocketpay', data: { stage: 'REGISTERED' } });
  });
});

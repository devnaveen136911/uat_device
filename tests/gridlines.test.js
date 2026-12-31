import { afterEach, describe, expect, it, vi } from 'vitest';
import { callGridlines } from '../src/integrations/adapters/gridlines.adapter.js';
import { callVendor, resetGateway, setGatewayDeps } from '../src/integrations/gateway.js';
import { getKycModes, getMissingConfig, getServiceMode } from '../src/integrations/modes.js';
import { DEFAULT_ROUTES } from '../src/integrations/routeStore.js';
import { runCheck } from '../src/scripts/gridlinesCheck.js';

const KEY = 'test-key-not-real';
const CFG = {
  VENDOR_MODE: 'fake',
  GRIDLINES_ENV: 'TEST',
  GRIDLINES_API_KEY: KEY,
  GRIDLINES_PAN_PATH: 'pan-path',
  GRIDLINES_GST_PATH: 'gst-path',
  GRIDLINES_BANK_PATH: 'bank-path',
  GRIDLINES_DIGILOCKER_PATH: 'dl/init',
  GRIDLINES_DIGILOCKER_AADHAAR_PATH: 'dl/eaadhaar',
  GRIDLINES_FACE_PATH: 'face-path',
  GRIDLINES_LIVENESS_PATH: 'live-path',
  VENDOR_MODE_PAN: 'real',
  VENDOR_MODE_GST: 'real',
  VENDOR_MODE_BANK: 'real',
  VENDOR_MODE_DIGILOCKER: 'real',
  VENDOR_MODE_FACE: 'real',
  VENDOR_MODE_LIVENESS: 'real',
};

const reply = (data, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(status === 200 ? { request_id: 'r1', transaction_id: 't1', data } : data), { status }));
const run = (service, payload, fetchFn, cfg = CFG) => callGridlines(service, payload, { envConfig: cfg, fetchFn });
const sent = (fetchFn) => {
  const [url, init] = fetchFn.mock.calls[0];
  return { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
};

describe('per-service modes', () => {
  it('each service follows its own switch, then VENDOR_MODE', () => {
    const cfg = { VENDOR_MODE: 'fake', VENDOR_MODE_PAN: 'real', VENDOR_MODE_GST: '' };
    expect(getServiceMode('pan.verify', cfg)).toBe('real');
    expect(getServiceMode('gst.verify', cfg)).toBe('fake');
    expect(getServiceMode('gst.verify', { ...cfg, VENDOR_MODE: 'real' })).toBe('real');
    expect(getServiceMode('pan.verify', { VENDOR_MODE: 'real', VENDOR_MODE_PAN: 'fake' })).toBe('fake');
    expect(getServiceMode('lock.register', cfg)).toBe('fake');
    expect(getKycModes(cfg)).toMatchObject({ pan: 'real', gst: 'fake', face: 'fake' });
  });

  it('never lists Aadhaar OTP or Digio KYC as ready', () => {
    expect(getMissingConfig('gridlines', 'aadhaar.otp', CFG)).not.toHaveLength(0);
    expect(getMissingConfig('digio', 'pan.verify', { ...CFG, DIGIO_BASE_URL: 'x', DIGIO_CLIENT_ID: 'x', DIGIO_CLIENT_SECRET: 'x' })).not.toHaveLength(0);
    expect(getMissingConfig('gridlines', 'pan.verify', CFG)).toEqual([]);
  });
});

describe('gateway in real mode', () => {
  afterEach(() => resetGateway());
  const setup = () => {
    const logs = [];
    setGatewayDeps({
      getRoutesForService: async (s) => DEFAULT_ROUTES.filter((r) => r.service === s),
      readVendorHealth: async () => null,
      writeVendorHealth: async () => {},
      writeVendorCallLog: async (l) => logs.push(l),
      alertCircuitOpen: async () => {},
      backoffMs: 0,
    });
    return logs;
  };

  it.each(['pan.verify', 'gst.verify', 'bank.verify', 'digilocker.start', 'digilocker.status', 'aadhaar.otp', 'aadhaar.verify', 'face.match', 'liveness.check'])(
    '%s without settings gives 503, never a pass',
    async (service) => {
      const logs = setup();
      const fetchFn = vi.fn();
      const res = await callVendor(service, {}, { envConfig: { VENDOR_MODE: 'real' }, fetchFn });
      expect(res).toMatchObject({ ok: false, status: 503, code: 'SERVICE_BUSY', reason: 'CONFIG_MISSING' });
      expect(JSON.stringify(res)).not.toMatch(/GRIDLINES|digio/i);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.every((l) => l.resultClass === 'CONFIG_MISSING')).toBe(true);
    },
  );

  it('Gridlines down does not become a Digio fake pass', async () => {
    setup();
    const fetchFn = vi.fn(async () => new Response('{}', { status: 500 }));
    const res = await callVendor('pan.verify', { pan: 'ABCDE1234F' }, { envConfig: CFG, fetchFn });
    expect(res).toMatchObject({ ok: false, status: 503, code: 'SERVICE_BUSY' });
  });

  it('a failed bank check is never repeated by itself', async () => {
    setup();
    const fetchFn = vi.fn(async () => new Response('{}', { status: 500 }));
    const res = await callVendor('bank.verify', { accountNo: '123456789012', ifsc: 'ABCD0123456' }, { envConfig: CFG, fetchFn });
    expect(res).toMatchObject({ ok: false, status: 503, code: 'SERVICE_BUSY' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('one service real, another fake, at the same time', async () => {
    setup();
    const cfg = { ...CFG, VENDOR_MODE_GST: 'fake' };
    const fetchFn = reply({ code: '1000', pan_data: { name: 'TEST NAME' } });
    expect(await callVendor('pan.verify', { pan: 'ABCDE1234F' }, { envConfig: cfg, fetchFn })).toMatchObject({ ok: true, mode: 'real', data: { panName: 'TEST NAME' } });
    expect(await callVendor('gst.verify', { gstin: '24ABCDE1234F1Z5' }, { envConfig: cfg, fetchFn })).toMatchObject({ ok: true, mode: 'fake' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('PAN', () => {
  it('sends the right request and reads the name', async () => {
    const f = reply({ code: 1000, pan_data: { first_name: 'TEST', middle_name: '', last_name: 'PERSON' } });
    const res = await run('pan.verify', { pan: 'ABCDE1234F' }, f);
    expect(res).toMatchObject({ ok: true, vendorRef: 't1', data: { pan: 'ABCDE1234F', panName: 'TEST PERSON', status: 'VALID' } });
    expect(sent(f)).toMatchObject({
      url: 'https://api.gridlines.io/pan-path',
      method: 'POST',
      headers: { 'X-API-Key': KEY, 'X-Auth-Type': 'API-Key' },
      body: { pan_id: 'ABCDE1234F', consent: 'Y' },
    });
  });
  it('not found is a business answer; no name or no code is an error', async () => {
    await expect(run('pan.verify', { pan: 'X' }, reply({ code: '1001' }))).rejects.toMatchObject({ errorClass: 'BUSINESS', code: 'PAN_NOT_FOUND' });
    await expect(run('pan.verify', { pan: 'X' }, reply({ code: '1000' }))).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
    await expect(run('pan.verify', { pan: 'X' }, reply({}))).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
  });
});

describe('Verify PAN (PAN, name and date of birth)', () => {
  const V = { ...CFG, GRIDLINES_PAN_PATH: 'pan-api/v2/verify' };
  const input = { pan: 'ABCDE1234F', name: 'Test User', dob: '1990-01-31' };
  const answer = (code, name, dob) => reply({ code, pan_data: { document_type: 'PAN', name_match_status: name, dob_match_status: dob } });
  it('sends all details and passes only when both match', async () => {
    const f = answer('1001', 'MATCH', 'MATCH');
    expect((await run('pan.verify', input, f, V)).data).toEqual({ pan: 'ABCDE1234F', panName: 'Test User', dob: '1990-01-31', status: 'VALID' });
    expect(sent(f)).toMatchObject({ url: 'https://api.gridlines.io/pan-api/v2/verify', body: { pan_id: 'ABCDE1234F', name: 'Test User', date_of_birth: '1990-01-31', consent: 'Y' } });
  });
  it('asks for missing details without using a call', async () => {
    const f = vi.fn();
    await expect(run('pan.verify', { pan: 'ABCDE1234F', name: 'Test User' }, f, V)).rejects.toMatchObject({ errorClass: 'BUSINESS', code: 'PAN_DETAILS_REQUIRED' });
    expect(f).not.toHaveBeenCalled();
  });
  it('says what is wrong, and never passes a partial or strange answer', async () => {
    await expect(run('pan.verify', input, answer('1002', 'NO_MATCH', 'MATCH'), V)).rejects.toMatchObject({ code: 'PAN_DETAILS_MISMATCH', message: expect.stringMatching(/^Name does not match/) });
    await expect(run('pan.verify', input, answer('1002', 'MATCH', 'NO_MATCH'), V)).rejects.toMatchObject({ message: expect.stringMatching(/^Date of birth does not/) });
    await expect(run('pan.verify', input, answer('1002', 'PARTIAL', 'NO_MATCH'), V)).rejects.toMatchObject({ message: expect.stringMatching(/^Name and date of birth do not/) });
    await expect(run('pan.verify', input, answer('1003'), V)).rejects.toMatchObject({ code: 'PAN_NOT_FOUND' });
    await expect(run('pan.verify', input, answer('1000', 'MATCH', 'MATCH'), V)).rejects.toMatchObject({ errorClass: 'BUSINESS' });
    await expect(run('pan.verify', input, answer('1002', 'MATCH', 'MATCH'), V)).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
    await expect(run('pan.verify', input, reply({ code: '1001' }), V)).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
  });
  it('the check command needs name and date of birth, and prints neither', async () => {
    const out = [];
    const f = answer('1001', 'MATCH', 'MATCH');
    const go = (args) => runCheck(args, { cfg: V, fetchFn: f, print: (l) => out.push(l) });
    expect(await go(['pan', 'ABCDE1234F'])).toBe(1);
    expect(await go(['pan', 'ABCDE1234F', 'Test User', '31-01-1990'])).toBe(1);
    expect(f).not.toHaveBeenCalled();
    expect(await go(['pan', 'ABCDE1234F', 'Test User', '1985-07-09'])).toBe(0);
    expect(f).toHaveBeenCalledTimes(1);
    expect(out.join()).not.toMatch(/Test User|1985-07-09|ABCDE1234F|31-01-1990/);
  });
});

describe('GST', () => {
  const gst = (over) => reply({ code: '1000', gstin_data: { status: 'Active', legal_name: 'L', trade_name: 'T', constitution_of_business: 'C', principal_address: { address: 'A' }, ...over } });
  it('maps the reply and asks for no extra data', async () => {
    const f = gst();
    expect((await run('gst.verify', { gstin: '24ABCDE1234F1Z5' }, f)).data).toEqual({
      gstin: '24ABCDE1234F1Z5', tradeName: 'T', legalName: 'L', address: 'A', constitution: 'C', status: 'ACTIVE', pan: 'ABCDE1234F',
    });
    expect(sent(f).body).toEqual({ gstin: '24ABCDE1234F1Z5', consent: 'Y', include_hsn_data: false, include_filing_data: false });
  });
  it('keeps cancelled and suspended apart from active; missing status is an error', async () => {
    expect((await run('gst.verify', {}, gst({ status: 'Cancelled suo-moto' }))).data.status).toBe('CANCELLED');
    expect((await run('gst.verify', {}, gst({ status: 'Suspended' }))).data.status).toBe('SUSPENDED');
    await expect(run('gst.verify', {}, gst({ status: '' }))).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
  });
});

describe('bank account', () => {
  it('reads hybrid and V2 replies, and leaves the name score to our server', async () => {
    const f = reply({ code: '1000', bank_account_data: { name: 'TEST', bank_name: 'B', branch: 'R', account_status: 'ACTIVE' } });
    const { data } = await run('bank.verify', { accountNo: '123456789012', ifsc: 'ABCD0123456', holder: 'X' }, f);
    expect(data).toEqual({ accountLast4: '9012', nameAtBank: 'TEST', bankName: 'B', branch: 'R' });
    expect(sent(f).body).toEqual({ account_number: '123456789012', ifsc: 'ABCD0123456', consent: 'Y' });
    const v2 = await run('bank.verify', { accountNo: '123456789012' }, reply({ code: '1000', bank_account_verification_data: { name: 'TEST2', utr: '1' } }));
    expect(v2.data.nameAtBank).toBe('TEST2');
  });
  it('refuses closed accounts and replies without a name', async () => {
    await expect(run('bank.verify', {}, reply({ code: '1000', bank_account_data: { name: 'T', account_status: 'CLOSED' } }))).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
    await expect(run('bank.verify', {}, reply({ code: '1000', bank_account_data: { account_status: 'ACTIVE' } }))).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
    await expect(run('bank.verify', {}, reply({ code: '1002' }))).rejects.toMatchObject({ errorClass: 'BUSINESS' });
  });
});

describe('DigiLocker', () => {
  it('starts with redirect_uri', async () => {
    const f = reply({ code: '1000', transaction_id: 'tx', authorization_url: 'https://dl.test/x' });
    expect((await run('digilocker.start', { redirectUrl: 'https://app.test/back' }, f)).data).toEqual({ kycSessionId: 'tx', consentUrl: 'https://dl.test/x', status: 'PENDING' });
    expect(sent(f)).toMatchObject({ url: 'https://api.gridlines.io/dl/init', body: { redirect_uri: 'https://app.test/back', consent: 'Y' } });
  });
  it('reads Aadhaar with GET, keeps only the last 4 digits', async () => {
    const f = reply({
      code: '1011',
      eaadhaar: { UidData: { uid: '999988887777', LData: { name: 'LOCAL' }, Poi: { name: 'Test Person', dob: '14-05-1990', gender: 'M' }, Poa: { house: '1', vtc: 'Ahmedabad', state: 'Gujarat', pc: '380009' }, Pht: 'abc' } },
    });
    const { data } = await run('digilocker.status', { kycSessionId: 'tx' }, f);
    expect(data).toMatchObject({ status: 'DONE', name: 'Test Person', dob: '1990-05-14', gender: 'M', last4: '7777', address: '1, Ahmedabad, Gujarat, 380009', addressMasked: 'Ahmedabad, Gujarat', photoBase64: 'abc' });
    expect(JSON.stringify(data)).not.toContain('999988887777');
    expect(sent(f)).toMatchObject({ url: 'https://api.gridlines.io/dl/eaadhaar?json=true', method: 'GET', headers: { 'X-Transaction-ID': 'tx' }, body: undefined });
  });
  it('waiting, used, refused and unknown answers', async () => {
    const http400 = (code) => reply({ status: 400, error: { code, message: 'm' } }, 400);
    const go = (f) => run('digilocker.status', { kycSessionId: 'tx' }, f);
    expect((await go(http400('DIGILOCKER_AUTHORIZATION_NOT_COMPLETED'))).data).toEqual({ status: 'PENDING' });
    await expect(go(http400('TRANSACTION_ALREADY_COMPLETED'))).rejects.toMatchObject({ code: 'KYC_SESSION_EXPIRED' });
    await expect(go(http400('INVALID_PARAMETER_VALUE'))).rejects.toMatchObject({ errorClass: 'BUG' });
    await expect(go(reply({ code: '1018' }))).rejects.toMatchObject({ code: 'KYC_CONSENT_DENIED' });
    await expect(go(reply({ code: '1010' }))).rejects.toMatchObject({ code: 'AADHAAR_NOT_AVAILABLE' });
    await expect(go(reply({ code: '1011', eaadhaar: { name: 'Only Name' } }))).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
    await expect(go(reply({ code: '1011', eaadhaar_link: 'https://x.test' }))).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
  });
});

describe('face match and liveness', () => {
  const pair = { imageBase64: 'a', referenceBase64: 'b' };
  it('face match compares two photos', async () => {
    const f = reply({ code: '1000', confidence: 0.82 });
    const { data } = await run('face.match', pair, f);
    expect(data).toEqual({ faceScore: 82, matched: true });
    expect(sent(f).body).toEqual({ file_1_base64: 'a', file_2_base64: 'b', consent: 'Y' });
  });
  it('different person, low score and missing score never match', async () => {
    expect((await run('face.match', pair, reply({ code: '1001', confidence: 0.9 }))).data.matched).toBe(false);
    expect((await run('face.match', pair, reply({ code: '1000', confidence: 0.4 }))).data.matched).toBe(false);
    expect((await run('face.match', pair, reply({ code: '1000', confidence: 0.4 }), { ...CFG, FACE_MATCH_MIN_SCORE: 30 })).data.matched).toBe(true);
    await expect(run('face.match', pair, reply({ code: '1000' }))).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
    await expect(run('face.match', pair, reply({ code: '1000', confidence: null }))).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
  });
  it('liveness: live, not live, no face', async () => {
    expect((await run('liveness.check', pair, reply({ code: '1000', confidence: 0.67 }))).data).toEqual({ livenessScore: 67, passed: true });
    expect((await run('liveness.check', pair, reply({ code: '1001', confidence: 0.9 }))).data.passed).toBe(false);
    await expect(run('liveness.check', pair, reply({ error: { code: 'NO_FACE_FOUND' } }, 400))).rejects.toMatchObject({ errorClass: 'BUSINESS', code: 'LIVENESS_FAILED' });
  });
});

describe('gridlines:check', () => {
  const check = async (args, cfg = CFG, fetchFn = vi.fn()) => {
    const out = [];
    const code = await runCheck(args, { cfg, fetchFn, print: (l) => out.push(l) });
    return { code, text: out.join('\n'), fetchFn };
  };
  it('list makes no call and prints no key', async () => {
    const r = await check([], { ...CFG, GRIDLINES_GST_PATH: '' });
    expect(r.fetchFn).not.toHaveBeenCalled();
    expect(r.text).toContain('GRIDLINES_GST_PATH');
    expect(r.text).not.toContain(KEY);
  });
  it('one run is one call, and never prints the input or reply', async () => {
    const ok = await check(['pan', 'ABCDE1234F'], CFG, reply({ code: '1000', pan_data: { name: 'SECRET NAME' } }));
    expect(ok.code).toBe(0);
    expect(ok.fetchFn).toHaveBeenCalledTimes(1);
    expect(ok.text).not.toMatch(/ABCDE1234F|SECRET|test-key/);
    const down = await check(['pan', 'ABCDE1234F'], CFG, vi.fn(async () => new Response('', { status: 500 })));
    expect(down.code).toBe(1);
    expect(down.fetchFn).toHaveBeenCalledTimes(1);
    const denied = await check(['pan', 'ABCDE1234F'], CFG, reply({ error: { code: 'UNAUTHORIZED', message: 'secret text' } }, 401));
    expect(denied.text).toContain('http=401 gridlines=UNAUTHORIZED');
    expect(denied.text).not.toContain('secret text');
  });
  it('a wrongly typed value uses no call and is not printed', async () => {
    for (const args of [['pan', 'WRONG1'], ['gst', 'WRONG1'], ['bank', '123456789012', 'WRONG1'], ['bank', 'WRONG1', 'ABCD0123456']]) {
      const r = await check(args);
      expect(r.code).toBe(1);
      expect(r.fetchFn).not.toHaveBeenCalled();
      expect(r.text).toContain('No call made');
      expect(r.text).not.toContain('WRONG1');
    }
  });
  it('stops for LIVE and for missing settings', async () => {
    expect((await check(['pan', 'X'], { ...CFG, GRIDLINES_ENV: 'LIVE' })).fetchFn).not.toHaveBeenCalled();
    expect((await check(['pan', 'X'], { ...CFG, GRIDLINES_API_KEY: '' })).text).toContain('CONFIG_MISSING');
  });
});

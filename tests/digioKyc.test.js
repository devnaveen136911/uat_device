import { describe, expect, it } from 'vitest';
import { callDigio } from '../src/integrations/adapters/digio.adapter.js';
import { callGridlines } from '../src/integrations/adapters/gridlines.adapter.js';
import { getMissingConfig, getServiceMode } from '../src/integrations/modes.js';
import { withDefaultRoutes } from '../src/integrations/routeStore.js';

const cfg = { VENDOR_MODE: 'fake', VENDOR_MODE_DIGILOCKER: 'real', DIGIO_BASE_URL: 'https://ext.digio.in:444', DIGIO_CLIENT_ID: 'id', DIGIO_CLIENT_SECRET: 'sec' };
const calls = [];
const run = (service, payload, reply, c = cfg) => {
  calls.length = 0;
  return callDigio(service, payload, {
    envConfig: c,
    fetchFn: async (url, init) => { calls.push({ url: String(url), init }); return new Response(JSON.stringify(reply), { status: 200 }); },
  });
};
const aadhaar = { document_type: 'AADHAAR', id_number: 'XXXXXXXX7859', name: 'Test Owner', dob: '31/01/1990', gender: 'MALE', image: 'QUJD', current_address: '1 Main Road', current_address_details: { district_or_city: 'Rajkot', state: 'Gujarat' } };
const pan = { document_type: 'PAN', id_number: 'ABCPE1234F', name: 'TEST OWNER' };
const reply = (action, status = 'approved') => ({ id: 'KID1', status, actions: action ? [{ type: 'digilocker', status: 'success', ...action }] : [] });

describe('Digio DigiLocker', () => {
  it('creates the request and opens the sandbox page', async () => {
    const r = await run('digilocker.start', { identifier: 'a@b.in', redirectUrl: 'http://localhost:5173/kyc-return' }, { id: 'KID231003', access_token: { id: 'GWT1' } });
    expect(calls[0].url).toBe('https://ext.digio.in:444/client/kyc/v2/request/with_template');
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ customer_identifier: 'a@b.in', notify_customer: false, template_name: 'DIGILOCKER_AADHAAR_PAN', generate_access_token: true });
    expect(r.data.kycSessionId).toBe('KID231003');
    expect(r.data.consentUrl).toMatch(/^https:\/\/ext\.digio\.in\/#\/gateway\/login\/KID231003\/NDP\w+\/a%40b\.in\?token_id=GWT1&sdkver=11\.0&redirect_url=http%3A%2F%2Flocalhost%3A5173%2Fkyc-return&theme=/);
    expect(r.data.consentUrl).not.toContain('is_iframe');

  });
  it('needs a verified email and full settings, and makes no call otherwise', async () => {
    await expect(run('digilocker.start', { redirectUrl: 'x' }, {})).rejects.toMatchObject({ code: 'EMAIL_REQUIRED' });
    await expect(run('digilocker.start', { identifier: 'a@b.in' }, {}, { ...cfg, DIGIO_CLIENT_SECRET: '' })).rejects.toMatchObject({ code: 'VENDOR_NOT_CONFIGURED' });
    expect(calls).toHaveLength(0);
    expect(getMissingConfig('digio', 'digilocker.start', cfg)).toEqual([]);
    expect(getMissingConfig('digio', 'pan.verify', cfg)).not.toEqual([]);
  });
  it('reads Aadhaar and PAN, with only the last 4 Aadhaar digits', async () => {
    const r = await run('digilocker.status', { kycSessionId: 'KID1' }, reply({ details: { aadhaar: { ...aadhaar, id_number: '234567897859' }, pan } }));
    expect(calls[0].url).toMatch(/\/client\/kyc\/v2\/KID1\/response$/);
    expect(r.data).toEqual({
      status: 'DONE', name: 'Test Owner', dob: '1990-01-31', gender: 'M', address: '1 Main Road', addressMasked: 'Rajkot, Gujarat',
      last4: '7859', photoBase64: 'QUJD', pan: 'ABCPE1234F', panName: 'TEST OWNER',
    });
    expect(JSON.stringify(r)).not.toContain('234567897859');
  });
  it('waits, stops or refuses; never passes without details', async () => {
    const status = (body) => run('digilocker.status', { kycSessionId: 'KID1' }, body);
    expect((await status(reply(null, 'requested'))).data).toEqual({ status: 'PENDING' });
    expect((await status(reply({ status: 'requested' }))).data).toEqual({ status: 'PENDING' });
    await expect(status(reply(null, 'expired'))).rejects.toMatchObject({ code: 'KYC_SESSION_EXPIRED' });
    await expect(status(reply({ details: { x: 1 } }))).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(status(reply({ details: { aadhaar: { ...aadhaar, dob: '' } } }))).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(status({})).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
  });
});

describe('Digio Udyam', () => {
  const c = { ...cfg, VENDOR_MODE_BUSINESS: 'real' };
  const N = 'UDYAM-GJ-01-9999999';
  const good = {
    'Udyam Registration Number': N, 'Name of Enterprise': 'TEST SHOP ', 'Flat/Door/Block No.': '12', 'Name of Premises/ Building': '-', 'Road/Street/Lane': 'Main Road',
    'Village/Town': 'Rajkot', City: 'RAJKOT', District: 'RAJKOT', State: 'GUJARAT', Mobile: '98*****210', Email: 'x@y.in', Gender: 'M', 'Social Category': 'PRIVATE',
    'Unit(s) Details': [{ City: 'Rajkot', District: 'Rajkot', Pin: '360001' }],
  };
  it('returns only number, name and address', async () => {
    const r = await run('business.verify', { docType: 'UDYAM', number: N }, good, c);
    expect(calls[0].url).toBe('https://ext.digio.in:444/v3/client/kyc/fetch_id_data/UDYAMAADHAAR');
    expect(JSON.parse(calls[0].init.body)).toEqual({ id_no: N, unique_request_id: expect.any(String) });
    expect(r.data).toEqual({ number: N, name: 'TEST SHOP', address: '12, Main Road, Rajkot, GUJARAT, 360001' });
    expect(JSON.stringify(r)).not.toMatch(/98\*|x@y|PRIVATE/);
  });
  it('refuses a reply without a name or for another number, and says not found', async () => {
    const ask = (body) => run('business.verify', { docType: 'UDYAM', number: N }, body, c);
    await expect(ask({ ...good, 'Name of Enterprise': '' })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(ask({ ...good, 'Udyam Registration Number': 'UDYAM-GJ-01-0000002' })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(callDigio('business.verify', { docType: 'UDYAM', number: N }, { envConfig: c, fetchFn: async () => new Response('{"message":"x"}', { status: 400 }) }))
      .rejects.toMatchObject({ code: 'BUSINESS_NOT_FOUND' });
    const fail = (body) => callDigio('business.verify', { docType: 'UDYAM', number: N }, { envConfig: c, fetchFn: async () => new Response(JSON.stringify(body), { status: 500 }) });
    await expect(fail({ code: 'SYSTEM_ERROR', message: 'Error occurred while fetching ID details for UDYAMAADHAAR' })).rejects.toMatchObject({ code: 'BUSINESS_NOT_FOUND', errorClass: 'BUSINESS' });
    await expect(fail({ code: 'OTHER' })).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
    await expect(run('business.verify', { docType: 'SHOP_ACT', number: 'AB1' }, good, c)).rejects.toMatchObject({ code: 'VENDOR_NOT_CONFIGURED' });
    expect(calls).toHaveLength(0);
  });
});

describe('Address of a location', () => {
  it('reads the address, or none', async () => {
    const ask = (data) => callGridlines('geo.reverse', { lat: 23.1, lng: 72.5 }, {
      envConfig: { VENDOR_MODE: 'fake', VENDOR_MODE_LOCATION: 'real', GRIDLINES_API_KEY: 'k', GRIDLINES_LOCATION_PATH: 'geo' },
      fetchFn: async () => new Response(JSON.stringify({ data })),
    });
    expect((await ask({ code: '1103', formatted_address: 'CG Road, Ahmedabad' })).data.address).toBe('CG Road, Ahmedabad');
    expect((await ask({ code: '1004' })).data.address).toBeNull();
  });
});

describe('Digio bank account', () => {
  const c = { ...cfg, VENDOR_MODE_BANK: 'real' };
  const ask = { accountNo: '123456789012', ifsc: 'SBIN0001234', holder: 'Test Owner' };
  const http = (status, body) => callDigio('bank.verify', ask, { envConfig: c, fetchFn: async () => new Response(JSON.stringify(body), { status }) });

  it('asks once for a penny drop and returns the name at the bank', async () => {
    const r = await run('bank.verify', ask, { id: 'BAV1', verified: true, beneficiary_name_with_bank: 'TEST OWNER ' }, c);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://ext.digio.in:444/v4/client/verify/bank_account');
    expect(JSON.parse(calls[0].init.body)).toEqual({ beneficiary_account_no: '123456789012', beneficiary_ifsc: 'SBIN0001234', validation_mode: 'PENNY_DROP', unique_request_id: expect.any(String) });
    expect(r).toMatchObject({ vendorRef: 'BAV1', data: { accountLast4: '9012', nameAtBank: 'TEST OWNER' } });
    expect(JSON.stringify(r)).not.toContain('123456789012');
  });
  it('never passes without a clear yes and a name', async () => {
    const reply200 = (body) => run('bank.verify', ask, body, c);
    await expect(reply200({ verified: false, error_code: 'M1' })).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND', errorClass: 'BUSINESS' });
    await expect(reply200({ verified: false, error_code: 'm5' })).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
    await expect(reply200({ verified: false, error_code: '91' })).rejects.toMatchObject({ code: 'BANK_NOT_CONFIRMED', errorClass: 'BUSINESS' });
    await expect(reply200({ verified: true })).rejects.toMatchObject({ code: 'BANK_NAME_MISSING' });
    for (const odd of [{}, null, { verified: 'true', beneficiary_name_with_bank: 'X' }]) await expect(reply200(odd)).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
  });
  it('tells a wrong account from a service that is not switched on', async () => {
    await expect(http(400, { code: 'BAD_REQUEST', message: 'Invalid beneficiary_ifsc' })).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
    await expect(http(400, { code: 'SERVICE_NOT_ENABLED', message: 'Not enabled' })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE', message: expect.stringContaining('SERVICE_NOT_ENABLED') });
    await expect(http(500, {})).rejects.toMatchObject({ errorClass: 'TECHNICAL' });
  });
  it('makes no call when settings are missing, and has a route even if the database does not list it', async () => {
    await expect(run('bank.verify', ask, {}, { ...c, DIGIO_CLIENT_ID: '' })).rejects.toMatchObject({ code: 'VENDOR_NOT_CONFIGURED' });
    expect(calls).toHaveLength(0);
    const rows = [{ service: 'bank.verify', vendor: 'gridlines', enabled: true }, { service: 'otp', vendor: 'smartflo', enabled: false }];
    const all = withDefaultRoutes(rows);
    expect(all.filter((r) => r.service === 'bank.verify').map((r) => r.vendor)).toEqual(['gridlines', 'digio']);
    expect(all.filter((r) => r.service === 'otp')).toEqual([rows[1]]);
  });
});

describe('Digio agreement e-Sign', () => {
  const c = { ...cfg, VENDOR_MODE_AGREEMENT: 'real' };
  const start = { identifier: 'a@b.in', name: 'Test Owner', fileName: 'A.pdf', pdfBase64: 'UERG', signPage: '1', signBox: { llx: 1, lly: 2, urx: 3, ury: 4 }, redirectUrl: 'https://uat.example/kyc-return' };
  const ID = 'DID12345';
  const status = (body) => run('agreement.status', { documentId: ID }, body, c);

  it('sends our PDF, notifies nobody and opens the page in the same window', async () => {
    const r = await run('agreement.start', start, { id: ID, access_token: { id: 'GWT9' } }, c);
    expect(calls[0].url).toBe('https://ext.digio.in:444/v2/client/document/uploadpdf');
    expect(JSON.parse(calls[0].init.body)).toMatchObject({
      signers: [{ identifier: 'a@b.in', sign_type: 'aadhaar' }], notify_signers: false, send_sign_link: false, generate_access_token: true,
      display_on_page: 'custom', sign_coordinates: { 'a@b.in': { 1: [start.signBox] } }, file_data: 'UERG',
    });
    expect(r.vendorRef).toBe(ID);
    expect(r.data.signUrl).toMatch(/^https:\/\/ext\.digio\.in\/#\/gateway\/login\/DID12345\/NDP\w+\/a%40b\.in\?token_id=GWT9&/);
    await expect(run('agreement.start', { ...start, identifier: null }, {}, c)).rejects.toMatchObject({ code: 'EMAIL_REQUIRED' });
  });
  it('is signed only when the document is complete and every signer signed', async () => {
    const doc = (agreement_status, ...s) => ({ id: ID, agreement_status, signing_parties: s.map((x) => ({ status: x })) });
    expect((await status(doc('completed', 'signed'))).data.status).toBe('SIGNED');
    for (const d of [doc('requested', 'requested'), doc('completed'), doc('completed', 'signed', 'requested'), { id: ID }]) expect((await status(d)).data.status).toBe('PENDING');
    expect((await status(doc('expired', 'expired'))).data.status).toBe('FAILED');
    await expect(status({ ...doc('completed', 'signed'), id: 'DIDOTHER1' })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
  });
  it('lets only the shop owner sign, when the owner KYC was real', async () => {
    await run('agreement.start', { ...start, owner: { name: 'Test Owner', birthYear: '1990' } }, { id: ID }, c);
    expect(JSON.parse(calls[0].init.body).signature_verification['a@b.in']).toMatchObject({
      abort_on_fail: true, max_attempt: 3, rules: [{ operation: 'AND', conditions: [{ field: 'YOB', match_type: 'EXACT', value: '1990' }, { field: 'NAME', match_type: 'FUZZY', value: 'Test Owner' }] }],
    });
    const doc = (state, signed, overallResult) => ({ id: ID, agreement_status: state, signing_parties: [{ status: signed, ...(overallResult ? { signature_verification_response: { overallResult } } : {}) }] });
    const checked = (body) => run('agreement.status', { documentId: ID, ownerChecked: true }, body, c);
    expect((await checked(doc('completed', 'signed', 'PASS'))).data.status).toBe('SIGNED');
    expect((await checked({ ...doc('completed', 'signed'), signing_parties: [{ status: 'signed', signature_verification_response: { overall_result: 'PASS' } }] })).data.status).toBe('SIGNED');
    expect((await checked(doc('completed', 'signed', 'FAIL'))).data.status).toBe('WRONG_SIGNER');
    expect((await checked(doc('requested', 'requested', 'FAIL'))).data.status).toBe('WRONG_SIGNER');
    expect((await checked(doc('requested', 'requested'))).data.status).toBe('PENDING');
    await expect(checked(doc('completed', 'signed'))).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
  });
  it('takes the owner only from a real Aadhaar', async () => {
    const { agreementOwner } = await import('../src/routes/onboarding.routes.js');
    expect(agreementOwner({ owner: { kycReal: true, name: 'A B', dob: '1990-01-31' } })).toEqual({ name: 'A B', birthYear: '1990' });
    expect(agreementOwner({ owner: { kycReal: true, name: 'A B', dob: '31/01/1990' } })).toEqual({ name: 'A B', birthYear: '1990' });
    for (const owner of [undefined, { kycReal: false, name: 'A', dob: '1990-01-31' }, { kycReal: true, name: 'A', dob: null }]) expect(agreementOwner({ owner })).toBeNull();
  });
  it('accepts only a real PDF as the signed copy', async () => {
    const get = (body, code = 200) => callDigio('agreement.download', { documentId: ID }, { envConfig: c, fetchFn: async () => new Response(body, { status: code }) });
    expect((await get(`%PDF-1.7\n${'x'.repeat(200)}`)).data.pdf.subarray(0, 5).toString()).toBe('%PDF-');
    await expect(get('{"code":"X"}')).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(get('%PDF-', 400)).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(callDigio('agreement.download', { documentId: '../x' }, { envConfig: c })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
  });
});

describe('agreement mode when its own line is missing', () => {
  const mode = (cfg) => getServiceMode('agreement.start', { VENDOR_MODE: 'fake', ...cfg });
  it('follows DigiLocker, and an explicit value still wins', () => {
    expect(mode({ VENDOR_MODE_DIGILOCKER: 'real' })).toBe('real');
    expect(mode({ VENDOR_MODE_AGREEMENT: '', VENDOR_MODE_DIGILOCKER: 'real' })).toBe('real');
    expect(mode({ VENDOR_MODE_AGREEMENT: 'fake', VENDOR_MODE_DIGILOCKER: 'real' })).toBe('fake');
    expect(mode({})).toBe('fake');
  });
});

import { describe, expect, it } from 'vitest';
import { callDigio } from '../src/integrations/adapters/digio.adapter.js';
import { callGridlines } from '../src/integrations/adapters/gridlines.adapter.js';
import { getMissingConfig } from '../src/integrations/modes.js';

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

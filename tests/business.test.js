import { describe, expect, it } from 'vitest';
import { callGridlines } from '../src/integrations/adapters/gridlines.adapter.js';
import { findMissing, isBusinessLinked } from '../src/routes/onboarding.routes.js';
import { isValidShopActNo, isValidUdyam } from '../src/utils/validation.js';

const cfg = {
  VENDOR_MODE: 'fake', VENDOR_MODE_BUSINESS: 'real', GRIDLINES_API_KEY: 'k',
  GRIDLINES_UDYAM_PAN_PATH: 'by-pan', GRIDLINES_UDYAM_PATH: 'by-number', GRIDLINES_SHOP_PATH: 'shop',
};
const calls = [];
const ask = (payload, data, c = cfg) => {
  calls.length = 0;
  return callGridlines('business.verify', payload, {
    envConfig: c,
    fetchFn: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ request_id: 'r', data }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
};
const enterprise = { document_id: 'UDYAM-GJ-01-0000001', name: 'Demo Mobile', address: { door_no: '1', city: 'RAJKOT', district: 'Rajkot', state: 'GUJARAT', pincode: '360001' } };

describe('business.verify (Gridlines)', () => {
  it('finds the shop by PAN alone', async () => {
    const r = await ask({ docType: 'UDYAM', pan: 'ABCPE1234F' }, { code: '1016', udyam_number: 'UDYAM-GJ-01-0000001', enterprise_data: enterprise });
    expect(calls[0].url).toMatch(/by-pan$/);
    expect(calls[0].body).toEqual({ pan_number: 'ABCPE1234F', detailed_response: true, consent: 'Y' });
    expect(r.data).toEqual({ number: 'UDYAM-GJ-01-0000001', name: 'Demo Mobile', address: '1, RAJKOT, GUJARAT, 360001' });
  });
  it('drops registrations found only through the mobile number', async () => {
    const r = await ask({ docType: 'UDYAM', pan: 'ABCPE1234F' }, {
      code: '1017', udyam_list: ['A', 'B'], udyam_source: [{ udyam_number: 'A', source: ['PAN'] }, { udyam_number: 'B', source: ['MOBILE'] }],
    });
    expect(r.data).toEqual({ numbers: ['A'] });
    await expect(ask({ docType: 'UDYAM', pan: 'ABCPE1234F' }, { code: '1017', udyam_list: ['B'], udyam_source: [{ udyam_number: 'B', source: ['MOBILE'] }] }))
      .rejects.toMatchObject({ code: 'BUSINESS_NOT_FOUND' });
  });
  it('reads Udyam by number and Shop Act by number and state', async () => {
    await ask({ docType: 'UDYAM', number: 'UDYAM-GJ-01-0000001' }, { code: '1010', enterprise_data: enterprise });
    expect(calls[0].body).toEqual({ udyam_reference_number: 'UDYAM-GJ-01-0000001', consent: 'Y' });
    const r = await ask({ docType: 'SHOP_ACT', number: 'AB1', state: 'Gujarat' }, { code: '1000', shop_establishment_data: { name_of_business: 'Demo', address: { line_1: 'X' } } });
    expect(calls[0].body).toEqual({ registration_number: 'AB1', state: 'Gujarat', consent: 'Y' });
    expect(r.data).toEqual({ number: 'AB1', name: 'Demo', address: 'X' });
  });
  it('never passes an empty reply or a missing path', async () => {
    await expect(ask({ docType: 'SHOP_ACT', number: 'AB1' }, { code: '1003' })).rejects.toMatchObject({ code: 'BUSINESS_NOT_FOUND' });
    await expect(ask({ docType: 'UDYAM', number: 'x' }, { code: '1010', enterprise_data: {} })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(ask({ docType: 'SHOP_ACT', number: 'AB1' }, {}, { ...cfg, GRIDLINES_SHOP_PATH: '' })).rejects.toMatchObject({ code: 'VENDOR_NOT_CONFIGURED' });
    expect(calls).toHaveLength(0);
  });
});

describe('No GST rules', () => {
  it('checks number formats', () => {
    expect(isValidUdyam('UDYAM-GJ-01-0012345')).toBe(true);
    expect(isValidUdyam('UDYAM-GJ-1-12345')).toBe(false);
    expect(isValidShopActNo('RJ/12-345')).toBe(true);
    expect(isValidShopActNo('NONUMBER')).toBe(false);
  });
  it('counts a business as linked only through the same PAN and real data', () => {
    const b = { verified: true, panMatched: true, checkedPan: 'P', practice: false };
    expect(isBusinessLinked({ noGst: { pan: 'P', business: b } })).toBe(true);
    expect(isBusinessLinked({ noGst: { pan: 'Q', business: b } })).toBe(false);
    expect(isBusinessLinked({ noGst: { pan: 'P', business: { ...b, panMatched: false } } })).toBe(false);
    expect(isBusinessLinked({ noGst: { pan: 'P', business: { ...b, practice: true } } })).toBe(false);
  });
  it('lets a waiting PAN through to review, but not a missing one', () => {
    const keys = (noGst) => findMissing({ hasGst: false, noGst }).map((m) => m.key);
    expect(keys({ pan: 'P', panPending: true })).not.toContain('pan');
    expect(keys({ pan: '', panPending: false })).toContain('pan');
  });
});

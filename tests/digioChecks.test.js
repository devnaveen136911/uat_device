import { describe, expect, it, vi } from 'vitest';
import { callDigio } from '../src/integrations/adapters/digio.adapter.js';
import { getChosenVendor, getMissingConfig } from '../src/integrations/modes.js';

const cfg = {
  VENDOR_MODE: 'fake', DIGIO_BASE_URL: 'https://ext.example:444', DIGIO_CLIENT_ID: 'i', DIGIO_CLIENT_SECRET: 's', FACE_MATCH_MIN_SCORE: 70,
  ...Object.fromEntries(['PAN', 'GST', 'FACE', 'LIVENESS'].flatMap((g) => [[`VENDOR_MODE_${g}`, 'real'], [`${g}_VENDOR`, 'digio']])),
};
let fetchFn;
const run = (service, payload, body, status = 200) => {
  fetchFn = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  return callDigio(service, payload, { envConfig: cfg, fetchFn });
};
const photo = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(200)]).toString('base64');
const GSTIN = '24ABCDE1234F1Z5';

describe('Digio PAN, GST, liveness and face match', () => {
  it('is used only when chosen and only in real mode', () => {
    expect(getChosenVendor('pan.verify', cfg)).toBe('digio');
    expect(getChosenVendor('pan.verify', { ...cfg, VENDOR_MODE_PAN: 'fake' })).toBeNull();
    expect(getChosenVendor('bank.verify', { ...cfg, VENDOR_MODE_BANK: 'real', BANK_VENDOR: 'digio' })).toBeNull();
    expect(getMissingConfig('digio', 'gst.verify', cfg)).toEqual([]);
    expect(getMissingConfig('digio', 'gst.verify', { ...cfg, GST_VENDOR: '' })).toHaveLength(1);
  });
  it('compares PAN, name and date of birth', async () => {
    const who = { pan: 'ABCDE1234F', name: 'Test User', dob: '1990-01-31' };
    const r = await run('pan.verify', who, { status: 'VALID', name_as_per_pan_match: 'Y', date_of_birth_match: 'Y' });
    expect(r.data).toMatchObject({ pan: 'ABCDE1234F', panName: 'Test User', status: 'VALID' });
    expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toMatchObject({ id_no: 'ABCDE1234F', name: 'Test User', dob: '31/01/1990' });
    await expect(run('pan.verify', { pan: 'ABCDE1234F' }, {})).rejects.toMatchObject({ code: 'PAN_DETAILS_REQUIRED' });
    expect(fetchFn).not.toHaveBeenCalled();
    await expect(run('pan.verify', who, { status: 'valid', name_as_per_pan_match: false, date_of_birth_match: true })).rejects.toMatchObject({ code: 'PAN_DETAILS_MISMATCH' });
    await expect(run('pan.verify', who, { status: 'INVALID' })).rejects.toMatchObject({ code: 'PAN_NOT_FOUND' });
    await expect(run('pan.verify', who, { status: 'VALID' })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
  });
  it('reads GST under the usual field names and never guesses', async () => {
    const a = await run('gst.verify', { gstin: GSTIN }, { gstin: GSTIN, legal_name: 'A B', trade_name: 'AB Mobiles', status: 'Active', principal_address: { address: 'Shop 1, Ahmedabad' } });
    expect(a.data).toMatchObject({ legalName: 'A B', tradeName: 'AB Mobiles', status: 'ACTIVE', address: 'Shop 1, Ahmedabad', pan: 'ABCDE1234F' });
    expect(fetchFn.mock.calls[0][0]).toBe('https://ext.example:444/v3/client/kyc/fetch_id_data/GST');
    const b = await run('gst.verify', { gstin: GSTIN }, { details: { lgnm: 'A B', sts: 'Cancelled suo-moto', pradr: { addr: { bnm: 'Shop 1', pncd: '380009' } } } });
    expect(b.data).toMatchObject({ legalName: 'A B', status: 'CANCELLED', address: 'Shop 1, 380009' });
    const err = await run('gst.verify', { gstin: GSTIN }, { status: 'success', 'Firm Name': 'SECRET SHOP' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    expect(err.message).toContain('Firm Name');
    expect(err.message).not.toContain('SECRET');
    await expect(run('gst.verify', { gstin: GSTIN }, { gstin: '27ABCDE1234F1Z5', legal_name: 'X', status: 'Active' })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(run('gst.verify', { gstin: GSTIN }, { code: 'SYSTEM_ERROR', message: 'Error while fetching ID details' }, 500)).rejects.toMatchObject({ code: 'GSTIN_NOT_FOUND' });
  });
  it('sends photos as files and passes only on PASS', async () => {
    const live = await run('liveness.check', { imageBase64: photo }, { result: 'PASS', score: 0.93 });
    expect(live.data).toEqual({ livenessScore: 93, passed: true });
    expect(fetchFn.mock.calls[0][1].body.get('image').size).toBe(202);
    for (const result of ['FAIL', 'UNKNOWN']) expect((await run('liveness.check', { imageBase64: photo }, { result, score: 99 })).data.passed).toBe(false);
    const both = { imageBase64: photo, referenceBase64: photo };
    expect((await run('face.match', both, { result: 'PASS', score: 88 })).data).toEqual({ faceScore: 88, matched: true });
    expect((await run('face.match', both, { result: 'PASS', score: 40 })).data.matched).toBe(false);
    expect((await run('face.match', both, { result: 'FAIL', score: 88 })).data.matched).toBe(false);
    // What Digio's face match really answers
    for (const yes of [true, 'true', 'YES', 'MATCH', 'matched', 'PASS']) expect((await run('face.match', both, { match_result: yes, confidence: 91.2 })).data).toEqual({ faceScore: 91, matched: true });
    for (const no of [false, 'NO', 'no_match', 'NOT MATCHED', 'FAIL']) expect((await run('face.match', both, { match_result: no, confidence: 12 })).data.matched).toBe(false);
    expect((await run('face.match', both, { match_result: 'NO', confidence: null })).data).toEqual({ faceScore: 0, matched: false });
    expect((await run('face.match', both, { match_result: 'YES', confidence: 55 })).data.matched).toBe(false);
    await expect(run('face.match', both, { match_result: 'MAYBE', confidence: 91 })).rejects.toThrow('Answer: MAYBE');
    await expect(run('face.match', both, { match_result: 'YES' })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(run('face.match', both, { ok: true })).rejects.toMatchObject({ code: 'VENDOR_BAD_RESPONSE' });
    await expect(run('face.match', { imageBase64: photo }, {})).rejects.toThrow('missing');
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('says in the log why Digio refused, for example no credits', async () => {
    const bank = callDigio('bank.verify', { accountNo: '123456789012', ifsc: 'SBIN0001234' }, {
      envConfig: { ...cfg, VENDOR_MODE_BANK: 'real' },
      fetchFn: async () => new Response(JSON.stringify({ code: 'NOT_SUFFICIENT_ENTITLEMENTS', message: 'Not enough credits for this account' }), { status: 403, headers: { 'Content-Type': 'application/json' } }),
    });
    await expect(bank).rejects.toThrow('Digio refused the bank check: http 403 NOT_SUFFICIENT_ENTITLEMENTS');
    await expect(run('liveness.check', { imageBase64: photo }, { code: 'NOT_SUFFICIENT_ENTITLEMENTS', message: 'x' }, 403)).rejects.toThrow('http 403 NOT_SUFFICIENT_ENTITLEMENTS');
  });
});

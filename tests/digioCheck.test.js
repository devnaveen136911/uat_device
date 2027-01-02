import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runDigioCheck } from '../src/scripts/digioCheck.js';

const CFG = { DIGIO_BASE_URL: 'https://sandbox.example/', DIGIO_CLIENT_ID: 'id-not-real', DIGIO_CLIENT_SECRET: 'secret-not-real' };
const answer = (body, status = 200) => vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
async function run(args, { cfg = CFG, fetchFn = vi.fn() } = {}) {
  const out = [];
  const code = await runDigioCheck(args, { cfg, fetchFn, print: (l) => out.push(l) });
  return { code, text: out.join('\n'), fetchFn };
}

describe('digio:check', () => {
  it('shows field names but no values, input or keys', async () => {
    const fetchFn = answer({ id_no: 'ABCDE1234F', name: 'SECRET PERSON', details: { dob: '31/01/1990', valid: true, list: [{ x: 5 }], none: null } });
    const r = await run(['pan', 'abcde1234f'], { fetchFn });
    expect(r.code).toBe(0);
    expect(r.text).toContain('name (text), details.dob (text), details.valid (true), details.list[].x (number), details.none (empty)');
    expect(r.text).not.toMatch(/ABCDE1234F|SECRET|1990|not-real/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://sandbox.example/v3/client/kyc/fetch_id_data/PAN');
    expect(JSON.parse(init.body)).toEqual({ id_no: 'ABCDE1234F', unique_request_id: expect.any(String) });
  });

  it('shows the error code only, and handles a reply that is not JSON', async () => {
    const r = await run(['pan', 'ABCDE1234F'], { fetchFn: answer({ code: 'AUTHENTICATION_FAILED', message: 'for ABCDE1234F' }, 401) });
    expect(r.code).toBe(1);
    expect(r.text).toContain('Digio code: AUTHENTICATION_FAILED');
    expect(r.text).not.toContain('ABCDE1234F');
    expect((await run(['pan', 'ABCDE1234F'], { fetchFn: answer('<html>', 502) })).text).toContain('not JSON');
  });

  it('shows the reason for a refused call without personal data or keys', async () => {
    const body = { code: 'BAD_REQUEST', message: 'dob is required for abcde1234f, Test User', details: 'client id-not-real ref 9876543210 PQRSX9999Z' };
    const r = await run(['pan', 'ABCDE1234F', 'Test User', '31/01/1990'], { fetchFn: answer(body, 400) });
    expect(r.text).toContain('Digio reason: dob is required for [hidden], [hidden] | client [hidden] ref [hidden] [hidden]');
    expect(r.text).not.toMatch(/abcde1234f|Test User|id-not-real|9876543210|PQRSX/i);
  });

  it('tries Udyam on the PAN path, with a second name only after a refusal', async () => {
    const N = 'UDYAM-GJ-01-0012345';
    const ok = await run(['udyam', N], { fetchFn: answer({ enterprise_name: 'SECRET SHOP' }) });
    expect(ok.code).toBe(0);
    expect(ok.fetchFn).toHaveBeenCalledTimes(1);
    expect(ok.fetchFn.mock.calls[0][0]).toMatch(/fetch_id_data\/UDYAMAADHAAR$/);
    expect(ok.text).toContain('enterprise_name (text)');
    expect(ok.text).not.toMatch(/SECRET|0012345/);
    const no = await run(['udyam', N], { fetchFn: answer({ message: `bad type for ${N}` }, 400) });
    expect(no.fetchFn).toHaveBeenCalledTimes(2);
    expect(no.text).toContain('Digio reason: bad type for [hidden]');
    expect((await run(['udyam', N], { fetchFn: answer({}, 401) })).fetchFn).toHaveBeenCalledTimes(1);
  });

  it('checks a bank account once and never shows the number, IFSC or name', async () => {
    const args = ['bank', '123456789012', 'sbin0001234'];
    const ok = await run(args, { fetchFn: answer({ id: 'BAV1', verified: true, beneficiary_name_with_bank: 'SECRET PERSON' }) });
    expect(ok.code).toBe(0);
    expect(ok.text).toContain('VERIFIED, name from the bank: yes');
    expect(ok.text).not.toMatch(/SECRET|123456789012|SBIN/i);
    const [url, init] = ok.fetchFn.mock.calls[0];
    expect(url).toBe('https://sandbox.example/v4/client/verify/bank_account');
    expect(JSON.parse(init.body)).toMatchObject({ beneficiary_account_no: '123456789012', beneficiary_ifsc: 'SBIN0001234', validation_mode: 'PENNY_DROP' });
    const no = await run(args, { fetchFn: answer({ verified: false, error_code: 'M5' }) });
    expect(no.code).toBe(1);
    expect(no.text).toContain('Digio code: M5');
    expect(no.text).toContain('NOT VERIFIED');
    for (const bad of [['bank', '123', 'SBIN0001234'], ['bank', '123456789012', 'WRONG1'], ['bank', '123456789012']]) {
      expect((await run(bad)).fetchFn).not.toHaveBeenCalled();
    }
  });

  it('makes one e-Sign request for a sample page and notifies nobody', async () => {
    const r = await run(['esign', 'owner@shop.in'], { fetchFn: answer({ id: 'DID1', agreement_status: 'requested', access_token: { id: 'SECRET-TOKEN' } }) });
    expect(r.code).toBe(0);
    expect(r.text).toContain('request MADE, access token: yes');
    expect(r.text).not.toMatch(/SECRET-TOKEN|owner@shop|DID1/);
    const [url, init] = r.fetchFn.mock.calls[0];
    expect(url).toBe('https://sandbox.example/v2/client/document/uploadpdf');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ notify_signers: false, send_sign_link: false, signers: [{ identifier: 'owner@shop.in', sign_type: 'aadhaar' }] });
    expect(Buffer.from(body.file_data, 'base64').toString('latin1')).toMatch(/^%PDF-1\.4[\s\S]*%%EOF\n$/);
    expect((await run(['esign', 'not-an-email'])).fetchFn).not.toHaveBeenCalled();
  });

  it('makes one mandate request with the right config and never shows it', async () => {
    const cfg = { ...CFG, DIGIO_UPI_CONFIG_ID: 'TSE0000000000UPI', DIGIO_NACH_CONFIG_ID: 'TSE0000000000NACH' };
    const upi = await run(['upi', 'c@d.in'], { cfg, fetchFn: answer({ id: 'ENA1', access_token: { id: 'SECRET-TOKEN' } }) });
    expect(upi.code).toBe(0);
    expect(upi.text).toContain('request MADE, access token: yes');
    expect(upi.fetchFn.mock.calls[0][0]).toBe('https://sandbox.example/v3/client/mandate/create_form');
    expect(JSON.parse(upi.fetchFn.mock.calls[0][1].body)).toMatchObject({ auth_mode: 'upi', corporate_config_id: 'TSE0000000000UPI', notify_customer: false, mandate_data: { maximum_amount: 1, frequency: 'MNTH' } });
    const nach = await run(['nach', 'c@d.in', '123456789012', 'sbin0001234'], { cfg, fetchFn: answer({ code: 'BAD', message: 'TSE0000000000NACH SBIN0001234 123456789012 wrong' }, 400) });
    expect(JSON.parse(nach.fetchFn.mock.calls[0][1].body)).toMatchObject({ auth_mode: 'API', corporate_config_id: 'TSE0000000000NACH', mandate_data: { management_category: 'L001', customer_account_number: '123456789012', destination_bank_id: 'SBIN0001234' } });
    expect(nach.text + upi.text).not.toMatch(/TSE0|SBIN|123456789012|SECRET|c@d/i);
    for (const bad of [['nach', 'c@d.in'], ['nach', 'c@d.in', '12', 'SBIN0001234'], ['upi', 'wrong']]) expect((await run(bad, { cfg })).fetchFn).not.toHaveBeenCalled();
    expect((await run(['upi', 'c@d.in'])).text).toContain('CONFIG_MISSING: DIGIO_UPI_CONFIG_ID');
  });

  it('checks PAN match and GST and shows only short answers', async () => {
    const pan = await run(['pan', 'ABCDE1234F', 'Test User', '31/01/1990'], { fetchFn: answer({ status: 'VALID', name_as_per_pan_match: 'Y', date_of_birth_match: 'SECRET' }) });
    expect(pan.text).toContain('Status: VALID, name match: Y, date of birth match: other');
    expect(pan.text).not.toContain('SECRET');
    const gst = await run(['gst', '24abcde1234f1z5'], { fetchFn: answer({ status: 'Active', legal_name: 'SECRET SHOP' }) });
    expect(gst.fetchFn.mock.calls[0][0]).toBe('https://sandbox.example/v3/client/kyc/fetch_id_data/GST');
    expect(gst.text).toContain('legal_name (text)');
    expect(gst.text).not.toMatch(/SECRET|ABCDE/i);
    expect((await run(['gst', '123'])).fetchFn).not.toHaveBeenCalled();
  });

  it('sends photo files for liveness and face match, and refuses other files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dg-'));
    const jpg = path.join(dir, 'a.jpg');
    const txt = path.join(dir, 'a.txt');
    await fs.writeFile(jpg, Buffer.from([0xff, 0xd8, 0xff, 1]));
    await fs.writeFile(txt, 'hello');
    const live = await run(['liveness', jpg], { fetchFn: answer({ result: 'PASS', score: 91.5 }) });
    const [url, init] = live.fetchFn.mock.calls[0];
    expect(url).toBe('https://sandbox.example/v3/client/kyc/analyze/file/liveness');
    expect(init.headers['Content-Type']).toBeUndefined();
    expect(init.body.get('image').size).toBe(4);
    expect(live.text).toContain('Result: PASS, score: 91.5');
    const face = await run(['face', jpg, jpg], { fetchFn: answer({ result: 'FAIL', score: 12 }) });
    expect(face.fetchFn.mock.calls[0][0]).toBe('https://sandbox.example/v3/client/kyc/facematch');
    expect([...face.fetchFn.mock.calls[0][1].body.keys()]).toEqual(['file1', 'file2', 'unique_request_id']);
    for (const bad of [['liveness', txt], ['liveness', path.join(dir, 'none.jpg')], ['face', jpg]]) expect((await run(bad)).fetchFn).not.toHaveBeenCalled();
    await fs.rm(dir, { recursive: true });
  });

  it('makes no call without settings, for the live address, or for wrong input', async () => {
    const cases = [
      [[], {}],
      [['pan', 'ABCDE1234F'], { cfg: { ...CFG, DIGIO_CLIENT_SECRET: '' } }],
      [['pan', 'ABCDE1234F'], { cfg: { ...CFG, DIGIO_BASE_URL: 'https://api.digio.in' } }],
      [['pan', 'ABCDE1234F'], { cfg: { ...CFG, DIGIO_BASE_URL: 'http://sandbox.example' } }],
      [['pan', 'WRONG1'], {}],
      [['udyam', 'WRONG1'], {}],
      [['pan', 'ABCDE1234F', 'Test', '1990-01-31'], {}],
    ];
    for (const [args, opts] of cases) {
      const r = await run(args, opts);
      expect(r.fetchFn).not.toHaveBeenCalled();
      expect(r.text).not.toContain('WRONG1');
    }
  });
});

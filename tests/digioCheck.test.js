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

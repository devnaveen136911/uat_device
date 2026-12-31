/**
 * Checks the Gridlines setup, one service at a time. Free sandbox calls are limited (100 in total).
 *
 *   npm run gridlines:check                          shows modes and missing settings, makes NO call
 *   npm run gridlines:check -- pan <PAN>             makes exactly ONE sandbox call
 *   npm run gridlines:check -- pan <PAN> "<NAME>" <YYYY-MM-DD>   the same, when GRIDLINES_PAN_PATH ends in /verify
 *   npm run gridlines:check -- gst <GSTIN>
 *   npm run gridlines:check -- udyam-pan <PAN>
 *   npm run gridlines:check -- udyam <UDYAM-NUMBER>
 *   npm run gridlines:check -- shop <REGISTRATION-NO> "<STATE>"
 *   npm run gridlines:check -- bank <ACCOUNT> <IFSC>
 *
 * Use only test values given by Gridlines, never a real person's details.
 * Prints the result class only, never the reply, the input or the key.
 */
import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { callGridlines } from '../integrations/adapters/gridlines.adapter.js';
import { ERROR_CLASS, getErrorClass } from '../integrations/errors.js';
import { getMissingConfig, getServiceMode } from '../integrations/modes.js';
import { isValidGstin, isValidIfsc, isValidPan, isValidShopActNo, isValidUdyam, parseDob } from '../utils/validation.js';

const SERVICES = ['pan.verify', 'gst.verify', 'business.verify', 'bank.verify', 'digilocker.start', 'face.match', 'liveness.check'];

const CALLS = {
  pan: { service: 'pan.verify', group: 'PAN', inputs: (cfg) => (/\/verify\/?$/.test(cfg.GRIDLINES_PAN_PATH) ? 3 : 1),
    payload: ([pan, name, dob]) => ({ pan: pan.toUpperCase(), ...(name ? { name, dob } : {}) }),
    problem: ([pan, name, dob]) =>
      (!isValidPan(pan) && 'PAN format is wrong (like ABCDE1234F)') ||
      (name !== undefined && !parseDob(dob) && 'date of birth must be like 1990-01-31') },
  gst: { service: 'gst.verify', group: 'GST', inputs: () => 1, payload: ([gstin]) => ({ gstin: gstin.toUpperCase() }), problem: ([gstin]) => !isValidGstin(gstin) && 'GSTIN format is wrong (15 characters)' },
  'udyam-pan': { service: 'business.verify', group: 'BUSINESS', path: 'GRIDLINES_UDYAM_PAN_PATH', inputs: () => 1,
    payload: ([pan]) => ({ docType: 'UDYAM', pan: pan.toUpperCase() }),
    problem: ([pan]) => !isValidPan(pan) && 'PAN format is wrong (like ABCDE1234F)' },
  udyam: { service: 'business.verify', group: 'BUSINESS', path: 'GRIDLINES_UDYAM_PATH', inputs: () => 1,
    payload: ([number]) => ({ docType: 'UDYAM', number: number.toUpperCase() }),
    problem: ([number]) => !isValidUdyam(number) && 'Udyam number must be like UDYAM-GJ-01-0012345' },
  shop: { service: 'business.verify', group: 'BUSINESS', path: 'GRIDLINES_SHOP_PATH', inputs: () => 2,
    payload: ([number, state]) => ({ docType: 'SHOP_ACT', number: number.toUpperCase(), state }),
    problem: ([number]) => !isValidShopActNo(number) && 'registration number format is wrong' },
  bank: { service: 'bank.verify', group: 'BANK', inputs: () => 2, payload: ([accountNo, ifsc]) => ({ accountNo, ifsc: ifsc.toUpperCase() }),
    problem: ([accountNo, ifsc]) =>
      (!/^\d{9,18}$/.test(accountNo) && 'account number must be 9 to 18 digits') ||
      (!isValidIfsc(ifsc) && 'IFSC format is wrong: 4 letters, a zero, then 6 characters (like ABCD0123456)') },
};

export async function runCheck(args, { cfg = env, fetchFn = fetch, print = console.log } = {}) {
  const [name, ...values] = args;
  if (!name) {
    print(`Gridlines environment: ${cfg.GRIDLINES_ENV}. No call made.`);
    for (const service of SERVICES) {
      const missing = getMissingConfig('gridlines', service, cfg);
      print(`${service.padEnd(18)} mode=${getServiceMode(service, cfg)}  ${missing.length ? `missing: ${missing.join(', ')}` : 'ready'}`);
    }
    print(`Udyam by PAN path: ${cfg.GRIDLINES_UDYAM_PAN_PATH ? 'set' : 'missing'}, Udyam path: ${cfg.GRIDLINES_UDYAM_PATH ? 'set' : 'missing'}, Shop Act path: ${cfg.GRIDLINES_SHOP_PATH ? 'set' : 'missing'}`);
    return 0;
  }

  const call = Object.hasOwn(CALLS, name) ? CALLS[name] : null;
  if (!call || values.length !== call.inputs(cfg)) {
    print('Usage: npm run gridlines:check -- [pan <PAN> | pan <PAN> "<NAME>" <YYYY-MM-DD> (Verify PAN) | gst <GSTIN> | udyam-pan <PAN> | udyam <NUMBER> | shop <NUMBER> "<STATE>" | bank <ACCOUNT> <IFSC>]');
    return 1;
  }
  if (cfg.GRIDLINES_ENV !== 'TEST') {
    print('Stopped: this check runs only with GRIDLINES_ENV=TEST.');
    return 1;
  }
  const missing = getMissingConfig('gridlines', call.service, cfg);
  if (call.path && !cfg[call.path]) missing.push(call.path);
  if (missing.length) {
    print(`CONFIG_MISSING: ${missing.join(', ')}. No call made.`);
    return 1;
  }

  const problem = call.problem(values);
  if (problem) {
    print(`Stopped: ${problem}. No call made.`);
    return 1;
  }

  const started = Date.now();
  let result = ERROR_CLASS.OK;
  let detail = '';
  try {
    const reply = await callGridlines(call.service, call.payload(values), {
      envConfig: { ...cfg, [`VENDOR_MODE_${call.group}`]: 'real' },
      fetchFn,
      timeoutMs: 20000,
    });
    if (call.group === 'BUSINESS') {
      const got = (v) => (v ? 'found' : 'not given');
      detail = ` name=${got(reply.data.name)} address=${got(reply.data.address)}${reply.data.numbers ? ` registrations=${reply.data.numbers.length}` : ''}`;
    }
  } catch (err) {
    result = getErrorClass(err);
    const vendorCode = String(err.body?.error?.code || '');
    detail = ` code=${err.code} http=${err.httpStatus ?? '-'}`;
    if (/^[A-Z0-9_]{2,60}$/.test(vendorCode)) detail += ` gridlines=${vendorCode}`;
  }
  print(`${call.service}: ${result}${detail} (${Date.now() - started} ms). 1 call used, note it in plan/GRIDLINES_SETUP.md.`);
  return result === ERROR_CLASS.OK ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCheck(process.argv.slice(2));
}

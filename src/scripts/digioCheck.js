/**
 * Tries one Digio PAN or Udyam check and shows WHICH fields come back, so we know what can be filled automatically.
 *
 *   npm run digio:check                                       shows missing settings, makes NO call
 *   npm run digio:check -- pan <PAN>                          makes exactly ONE sandbox call
 *   npm run digio:check -- pan <PAN> "<NAME>" <DD/MM/YYYY>    the same, if Digio also asks for these
 *   npm run digio:check -- udyam <UDYAM-XX-00-0000000>       one call, and a second one only if Digio refuses the first
 *
 * Digio's public docs say one API checks PAN and "Uaadhaar" (Udyog/Udyam). Their list of document types has
 * UDYAMAADHAAR and UAADHAAR, so these are tried on the PAN path, in that order.
 *
 * Prints field names and the type of each value. Never prints a value, the input or the keys.
 * For a refused call it also prints Digio's reason, with the input, keys and long numbers removed.
 */
import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { makeUuid } from '../utils/crypto.js';
import { isValidPan, isValidUdyam } from '../utils/validation.js';

const UDYAM_TYPES = ['UDYAMAADHAAR', 'UAADHAAR'];
const KEYS = ['DIGIO_BASE_URL', 'DIGIO_CLIENT_ID', 'DIGIO_CLIENT_SECRET'];

/** { a: { b: 'x' } } -> ['a.b (text)'] */
export function describeFields(value, path = '') {
  if (value === null || value === undefined) return [`${path} (empty)`];
  if (Array.isArray(value)) return value.length ? describeFields(value[0], `${path}[]`) : [`${path} (empty list)`];
  if (typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => describeFields(v, path ? `${path}.${k}` : k));
  if (typeof value === 'boolean') return [`${path} (${value})`];
  if (value === '') return [`${path} (empty)`];
  return [`${path} (${typeof value === 'number' ? 'number' : 'text'})`];
}

/** Digio's error text without anything personal or secret. */
export function safeReason(body, secrets) {
  let text = [body?.message, body?.details].filter((v) => typeof v === 'string' && v.trim()).join(' | ');
  for (const s of secrets) {
    if (s) text = text.replaceAll(new RegExp(String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[hidden]');
  }
  return text
    .replace(/[A-Z]{5}\d{4}[A-Z]/gi, '[hidden]')
    .replace(/UDYAM-[A-Z]{2}-\d{2}-\d+/gi, '[hidden]')
    .replace(/\d{6,}/g, '[hidden]')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
}

export async function runDigioCheck(args, { cfg = env, fetchFn = fetch, print = console.log } = {}) {
  const missing = KEYS.filter((k) => !String(cfg[k] || '').trim());
  const [service, id, name, dob] = args;
  if (!service) {
    print(missing.length ? `Digio missing: ${missing.join(', ')}. No call made.` : 'Digio settings: ready. No call made.');
    return missing.length ? 1 : 0;
  }
  const isUdyam = service === 'udyam';
  if (!(isUdyam ? args.length === 2 : service === 'pan' && [2, 4].includes(args.length))) {
    print('Usage: npm run digio:check -- [pan <PAN> ["<NAME>" <DD/MM/YYYY>] | udyam <UDYAM-NUMBER>]');
    return 1;
  }
  if (missing.length) {
    print(`CONFIG_MISSING: ${missing.join(', ')}. No call made.`);
    return 1;
  }
  let base;
  try {
    base = new URL(String(cfg.DIGIO_BASE_URL).trim());
  } catch {
    base = null;
  }
  if (!base || base.protocol !== 'https:') {
    print('Stopped: DIGIO_BASE_URL must be a full https address. No call made.');
    return 1;
  }
  if (base.hostname.startsWith('api.')) {
    print('Stopped: DIGIO_BASE_URL is the live address. Use the sandbox address. No call made.');
    return 1;
  }
  if (isUdyam && !isValidUdyam(id)) {
    print('Stopped: Udyam number must be like UDYAM-GJ-01-0012345. No call made.');
    return 1;
  }
  if (!isUdyam && (!isValidPan(id) || (dob !== undefined && !/^\d{2}\/\d{2}\/\d{4}$/.test(dob)))) {
    print('Stopped: PAN must be like ABCDE1234F and date of birth like 31/01/1990. No call made.');
    return 1;
  }

  const auth = Buffer.from(`${String(cfg.DIGIO_CLIENT_ID).trim()}:${String(cfg.DIGIO_CLIENT_SECRET).trim()}`, 'utf8').toString('base64');
  const ask = { base, auth, cfg, fetchFn, print, id, name, dob };
  if (!isUdyam) return (await callDigio('PAN', ask)).ok ? 0 : 1;
  for (const type of UDYAM_TYPES) {
    const { ok, status } = await callDigio(type, ask);
    if (ok) return 0;
    // Only "wrong request" or "no such path" is worth a second name; a key or server problem would repeat
    if (status !== 400 && status !== 404) return 1;
  }
  return 1;
}

async function callDigio(type, { base, auth, cfg, fetchFn, print, id, name, dob }) {
  const started = Date.now();
  let res;
  let text;
  try {
    res = await fetchFn(`${base.origin}/v3/client/kyc/fetch_id_data/${type}`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ id_no: id.toUpperCase(), ...(name ? { name, dob } : {}), unique_request_id: makeUuid() }),
      signal: AbortSignal.timeout(20000),
    });
    text = await res.text();
  } catch (err) {
    print(`Digio could not be reached (${err?.name === 'TimeoutError' ? 'no answer in 20 seconds' : 'check DIGIO_BASE_URL and internet'}).`);
    return { ok: false, status: 0 };
  }
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // shown below as "not JSON"
  }

  print(`Digio ${type}: http=${res.status} (${Date.now() - started} ms). 1 call used.`);
  const code = String(body?.code ?? body?.error_code ?? '');
  if (/^[A-Z0-9_]{2,60}$/i.test(code) && !isValidPan(code)) print(`Digio code: ${code}`);
  if (!res.ok) {
    const reason = safeReason(body, [id, name, dob, String(cfg.DIGIO_CLIENT_ID).trim(), String(cfg.DIGIO_CLIENT_SECRET).trim(), auth]);
    if (reason) print(`Digio reason: ${reason}`);
  }
  print(body && typeof body === 'object' ? `Fields: ${describeFields(body).join(', ') || 'none'}` : 'The reply was not JSON.');
  return { ok: res.ok, status: res.status };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runDigioCheck(process.argv.slice(2));
}

/**
 * Tries one Digio PAN, Udyam, bank account or e-Sign check and shows WHICH fields come back, so we know what can be filled automatically.
 *
 *   npm run digio:check                                       shows missing settings, makes NO call
 *   npm run digio:check -- pan <PAN>                          makes exactly ONE sandbox call
 *   npm run digio:check -- pan <PAN> "<NAME>" <DD/MM/YYYY>    the same, if Digio also asks for these
 *   npm run digio:check -- udyam <UDYAM-XX-00-0000000>       one call, and a second one only if Digio refuses the first
 *   npm run digio:check -- gst <GSTIN>                        makes exactly ONE sandbox call
 *   npm run digio:check -- liveness <PHOTO.jpg>               sends ONE selfie file, shows pass or fail and the score
 *   npm run digio:check -- face <PHOTO1.jpg> <PHOTO2.jpg>     sends TWO photo files, shows pass or fail and the score
 *   npm run digio:check -- bank <ACCOUNT> <IFSC>              one call; may send Rs 1 to that account
 *   npm run digio:check -- esign <EMAIL>                      makes ONE sign request for a sample page; nobody is notified
 *   npm run digio:check -- esign <EMAIL> "<NAME>" <YEAR>      the same, and asks Digio to check the signer's name and birth year
 *   npm run digio:check -- upi <EMAIL>                        makes ONE UPI AutoPay request for Rs 1; nothing is debited
 *   npm run digio:check -- nach <EMAIL> <ACCOUNT> <IFSC>      makes ONE bank mandate request for Rs 1; nothing is debited
 *
 * Digio's public docs say one API checks PAN and "Uaadhaar" (Udyog/Udyam). Their list of document types has
 * UDYAMAADHAAR and UAADHAAR, so these are tried on the PAN path, in that order.
 *
 * Prints field names and the type of each value. Never prints a value, the input or the keys.
 * For a refused call it also prints Digio's reason, with the input, keys and long numbers removed.
 */
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { signerCheck } from '../integrations/adapters/digio.adapter.js';
import { makeUuid } from '../utils/crypto.js';
import { isValidGstin, isValidIfsc, isValidPan, isValidUdyam } from '../utils/validation.js';

const UDYAM_TYPES = ['UDYAMAADHAAR', 'UAADHAAR'];
const PHOTO_PATHS = { liveness: '/v3/client/kyc/analyze/file/liveness', face: '/v3/client/kyc/facematch' };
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

/** Short answers such as Y, PASS or VALID. Anything that could be a name or a number is not shown. */
export function shortAnswer(value) {
  const text = String(value ?? '').trim();
  return /^(y|n|yes|no|true|false|e|valid|invalid|active|inactive|cancelled|suspended|provisional|pass|fail|unknown|operative|inoperative|na)$/i.test(text) ? text : text ? 'other' : 'empty';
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
  const isBank = service === 'bank';
  const isEsign = service === 'esign';
  const isMandate = service === 'upi' || service === 'nach';
  const isPhoto = Object.hasOwn(PHOTO_PATHS, service);
  const isGst = service === 'gst';
  if (!(isPhoto ? args.length === (service === 'face' ? 3 : 2) : isGst ? args.length === 2 : isBank ? args.length === 3 : service === 'nach' ? args.length === 4 : isEsign ? [2, 4].includes(args.length) : isMandate ? args.length === 2 : isUdyam ? args.length === 2 : service === 'pan' && [2, 4].includes(args.length))) {
    print('Usage: npm run digio:check -- [pan <PAN> ["<NAME>" <DD/MM/YYYY>] | udyam <UDYAM-NUMBER> | gst <GSTIN> | liveness <PHOTO> | face <PHOTO1> <PHOTO2> | bank <ACCOUNT> <IFSC> | esign <EMAIL> ["<NAME>" <YEAR>] | upi <EMAIL> | nach <EMAIL> <ACCOUNT> <IFSC>]');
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
  if (isGst && !isValidGstin(id)) {
    print('Stopped: GSTIN must have 15 characters. No call made.');
    return 1;
  }
  const photos = [];
  for (const file of isPhoto ? args.slice(1) : []) {
    const data = await fs.readFile(file).catch(() => null);
    const isImage = data && ((data[0] === 0xff && data[1] === 0xd8) || data.subarray(1, 4).toString('latin1') === 'PNG');
    if (!isImage || data.length > 5 * 1024 * 1024) {
      print(`Stopped: photo ${photos.length + 1} must be a JPG or PNG file up to 5 MB. Check the file path. No call made.`);
      return 1;
    }
    photos.push(data);
  }
  const configName = service === 'upi' ? 'DIGIO_UPI_CONFIG_ID' : 'DIGIO_NACH_CONFIG_ID';
  const configId = isMandate ? String(cfg[configName] || '').trim() : '';
  if (isMandate && !/^TSE[A-Z0-9]{10,60}$/.test(configId)) {
    print(`CONFIG_MISSING: ${configName}. No call made.`);
    return 1;
  }
  const [account, ifsc] = isBank ? [id, name] : [args[2], args[3]];
  if ((isBank || service === 'nach') && (!/^\d{9,18}$/.test(account) || !isValidIfsc(ifsc))) {
    print('Stopped: account number must be 9 to 18 digits and IFSC like SBIN0001234. No call made.');
    return 1;
  }
  if ((isEsign || isMandate) && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(id)) {
    print('Stopped: the email address is not correct. No call made.');
    return 1;
  }
  if (isEsign && dob !== undefined && !/^(19|20)\d{2}$/.test(dob)) {
    print('Stopped: birth year must be like 1990. No call made.');
    return 1;
  }
  if (!isUdyam && !isPhoto && !isGst && !isBank && !isEsign && !isMandate && (!isValidPan(id) || (dob !== undefined && !/^\d{2}\/\d{2}\/\d{4}$/.test(dob)))) {
    print('Stopped: PAN must be like ABCDE1234F and date of birth like 31/01/1990. No call made.');
    return 1;
  }

  const auth = Buffer.from(`${String(cfg.DIGIO_CLIENT_ID).trim()}:${String(cfg.DIGIO_CLIENT_SECRET).trim()}`, 'utf8').toString('base64');
  const ask = { base, auth, cfg, fetchFn, print, id, name, dob, hide: [configId, ifsc] };
  if (isPhoto) {
    const form = new FormData();
    const names = service === 'face' ? ['file1', 'file2'] : ['image'];
    photos.forEach((data, i) => form.append(names[i], new Blob([data], { type: data[0] === 0xff ? 'image/jpeg' : 'image/png' }), `photo${i + 1}.${data[0] === 0xff ? 'jpg' : 'png'}`));
    form.append('unique_request_id', makeUuid());
    const { ok, body } = await callDigio(service.toUpperCase(), { ...ask, path: PHOTO_PATHS[service], form });
    if (ok) print(`Result: ${shortAnswer(body?.result)}, score: ${typeof body?.score === 'number' ? body.score : 'not given'}`);
    return ok ? 0 : 1;
  }
  if (isGst) {
    const { ok, body } = await callDigio('GST', ask);
    if (ok) print(`Status: ${shortAnswer(body?.status)}`);
    return ok ? 0 : 1;
  }
  if (isBank) {
    const { ok, body } = await callDigio('BANK', {
      ...ask,
      path: '/v4/client/verify/bank_account',
      request: { beneficiary_account_no: id, beneficiary_ifsc: name.toUpperCase(), validation_mode: cfg.DIGIO_BANK_MODE || 'PENNY_DROP', unique_request_id: makeUuid() },
    });
    if (ok) print(`Result: ${body?.verified === true ? 'VERIFIED' : 'NOT VERIFIED'}, name from the bank: ${body?.beneficiary_name_with_bank ? 'yes' : 'no'}`);
    return ok && body?.verified === true ? 0 : 1;
  }
  if (isMandate) {
    const day = (plus) => new Date(Date.now() + plus * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const common = { maximum_amount: 1, is_recurring: true, customer_name: 'Test Customer', customer_ref_number: `NDPTEST${Date.now()}`.slice(0, 20) };
    const { ok, body } = await callDigio(service.toUpperCase(), {
      ...ask,
      path: '/v3/client/mandate/create_form',
      request: {
        customer_identifier: id,
        auth_mode: service === 'upi' ? 'upi' : 'API',
        mandate_type: service === 'upi' ? 'create' : 'CREATE',
        corporate_config_id: configId,
        notify_customer: false,
        expire_in_days: 1,
        generate_access_token: true,
        mandate_data:
          service === 'upi'
            ? { ...common, frequency: 'MNTH', first_collection_date: day(0), final_collection_date: day(180) }
            : {
                ...common,
                frequency: 'Monthly',
                management_category: 'L001', // loan instalment
                first_collection_date: day(1),
                final_collection_date: day(180),
                customer_account_number: account,
                customer_account_type: 'savings',
                destination_bank_id: ifsc.toUpperCase(),
                destination_bank_name: 'Test Bank',
              },
      },
    });
    const made = Boolean(body?.id || body?.mandate_id);
    if (ok) print(`Result: request ${made ? 'MADE' : 'NOT MADE'}, access token: ${body?.access_token?.id ? 'yes' : 'no'}`);
    return ok && made ? 0 : 1;
  }
  if (isEsign) {
    const { ok, body } = await callDigio('ESIGN', {
      ...ask,
      path: '/v2/client/document/uploadpdf',
      request: {
        signers: [{ identifier: id, name: 'Test Signer', sign_type: 'aadhaar', reason: 'Sandbox test' }],
        expire_in_days: 1,
        display_on_page: 'last',
        notify_signers: false,
        send_sign_link: false,
        generate_access_token: true,
        ...(name ? { signature_verification: signerCheck(id, { name, birthYear: dob }) } : {}),
        file_name: 'sandbox-test.pdf',
        file_data: samplePdf().toString('base64'),
      },
    });
    if (ok) print(`Result: request ${body?.id ? 'MADE' : 'NOT MADE'}, access token: ${body?.access_token?.id ? 'yes' : 'no'}`);
    return ok && body?.id ? 0 : 1;
  }
  if (!isUdyam) {
    const { ok, body } = await callDigio('PAN', ask);
    if (ok) print(`Status: ${shortAnswer(body?.status)}, name match: ${shortAnswer(body?.name_as_per_pan_match)}, date of birth match: ${shortAnswer(body?.date_of_birth_match)}`);
    return ok ? 0 : 1;
  }
  for (const type of UDYAM_TYPES) {
    const { ok, status } = await callDigio(type, ask);
    if (ok) return 0;
    // Only "wrong request" or "no such path" is worth a second name; a key or server problem would repeat
    if (status !== 400 && status !== 404) return 1;
  }
  return 1;
}

/** One page that says it is only a test. */
function samplePdf() {
  const text = 'BT /F1 16 Tf 72 720 Td (SANDBOX TEST ONLY - NOT AN AGREEMENT) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return String(at).padStart(10, '0');
  });
  const start = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${o} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function callDigio(type, { base, auth, cfg, fetchFn, print, id, name, dob, path, request, form, hide = [] }) {
  const started = Date.now();
  let res;
  let text;
  try {
    res = await fetchFn(`${base.origin}${path || `/v3/client/kyc/fetch_id_data/${type}`}`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, ...(form ? {} : { 'Content-Type': 'application/json' }), Accept: 'application/json' },
      body: form || JSON.stringify(request || { id_no: id.toUpperCase(), ...(name ? { name, dob } : {}), unique_request_id: makeUuid() }),
      signal: AbortSignal.timeout(30000),
    });
    text = await res.text();
  } catch (err) {
    print(`Digio could not be reached (${err?.name === 'TimeoutError' ? 'no answer in 30 seconds' : 'check DIGIO_BASE_URL and internet'}).`);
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
    const reason = safeReason(body, [id, name, dob, ...hide, String(cfg.DIGIO_CLIENT_ID).trim(), String(cfg.DIGIO_CLIENT_SECRET).trim(), auth]);
    if (reason) print(`Digio reason: ${reason}`);
  }
  print(body && typeof body === 'object' ? `Fields: ${describeFields(body).join(', ') || 'none'}` : 'The reply was not JSON.');
  return { ok: res.ok, status: res.status, body };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runDigioCheck(process.argv.slice(2));
}

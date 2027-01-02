/**
 * Digio adapter (DigiLocker, bank account, GST, PAN-via-DigiLocker, Aadhaar OTP, e-Sign, e-Mandate).
 * Supports fake mode (default) and real mode (Basic auth with DIGIO_CLIENT_ID / DIGIO_CLIENT_SECRET).
 */
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { ERROR_CLASS, VendorError } from '../errors.js';
import { vendorFetch } from '../httpClient.js';
import { getMissingConfig, getServiceMode, isKycService } from '../modes.js';
import { makeUuid } from '../../utils/crypto.js';

const VENDOR = 'digio';

function isReal(cfg) {
  return (
    cfg.VENDOR_MODE === 'real' &&
    Boolean(String(cfg.DIGIO_BASE_URL || '').trim()) &&
    Boolean(String(cfg.DIGIO_CLIENT_ID || '').trim()) &&
    Boolean(String(cfg.DIGIO_CLIENT_SECRET || '').trim())
  );
}

function authHeader(cfg) {
  const pair = `${cfg.DIGIO_CLIENT_ID}:${cfg.DIGIO_CLIENT_SECRET}`.replace(/\s+/g, '');
  return `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`;
}

function fakeResponse(service, payload) {
  const ref = `dg_fake_${makeUuid().slice(0, 8)}`;
  switch (service) {
    case 'digilocker.start':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { kycSessionId: ref, consentUrl: `https://example.invalid/digio/digilocker/${ref}`, status: 'PENDING' } };
    case 'digilocker.status':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.kycSessionId || ref, data: { status: 'DONE', name: 'Ramesh Sharma', dob: '1990-05-14', gender: 'M', address: 'Ahmedabad, Gujarat' } };
    case 'pan.verify':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { pan: String(payload?.pan || 'ABCDE1234F').toUpperCase(), panName: payload?.name || 'RAMESH SHARMA', status: 'VALID' } };
    case 'gst.verify': {
      const gstin = String(payload?.gstin || '24ABCDE1234F1Z5').toUpperCase();
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { gstin, tradeName: 'Shree Sai Mobile Point', legalName: 'Ramesh Sharma', address: 'CG Road, Ahmedabad, Gujarat 380009', status: 'ACTIVE', pan: gstin.slice(2, 12) } };
    }
    case 'aadhaar.otp': {
      const last4 = String(payload?.aadhaar || '').replace(/\D/g, '').slice(-4) || '7890';
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { sent: true, last4, kycSessionId: ref } };
    }
    case 'aadhaar.verify':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.kycSessionId || ref, data: { verified: true, name: payload?.name || 'Ramesh Sharma', dob: '1990-05-14', gender: 'M', addressMasked: 'Ahmedabad, Gujarat' } };
    case 'business.verify':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { number: payload?.number || 'UDYAM-GJ-01-0000001', name: 'Shree Sai Mobile Point', address: 'Shop 12, Demo Market, Ahmedabad, Gujarat 380009' } };
    case 'bank.verify':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { accountLast4: String(payload?.accountNo || '').slice(-4) || '4521', nameAtBank: payload?.holder || 'RAMESH SHARMA', nameMatchScore: 95 } };
    case 'esign.start':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { esignSessionId: ref, status: 'OTP_SENT' } };
    case 'esign.verify':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.esignSessionId || ref, data: { signed: true, signedAt: new Date().toISOString(), refId: `ESIGN_${ref}` } };
    case 'esign.status':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.esignSessionId || ref, data: { status: 'SIGNED' } };
    case 'mandate.initiate':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { mandateId: ref, method: payload?.method || 'UPI_AUTOPAY', status: 'PENDING', authUrl: `https://example.invalid/digio/mandate/${ref}` } };
    case 'mandate.status':
      return { ok: true, vendor: VENDOR, vendorRef: payload?.mandateId || ref, data: { method: payload?.method || 'UPI_AUTOPAY', status: 'ACTIVE', umrn: `UMRN${Date.now()}`, registeredAt: new Date().toISOString() } };
    default:
      throw new VendorError(`Digio does not support service "${service}"`, {
        errorClass: ERROR_CLASS.BUG,
        code: 'VALIDATION_ERROR',
        vendor: VENDOR,
        retryable: false,
      });
  }
}

const sandboxHost = 'ext.digio.in';

/**
 * The Digio page, opened in the app's own window (Digio's "redirection approach"). In a frame Digio opens the government DigiLocker page
 * as a separate popup, because that page refuses to be framed; in the same window everything stays in one screen and comes back to
 * redirectUrl. With the access token the owner is not asked to log in to Digio.
 */
function gatewayUrl(cfg, { id, txn, identifier, token, redirectUrl }) {
  const host = new URL(String(cfg.DIGIO_BASE_URL).trim()).hostname;
  const front = { [sandboxHost]: `https://${sandboxHost}`, 'api.digio.in': 'https://app.digio.in' }[host];
  if (!front) throw kycError('DIGIO_BASE_URL is not a known Digio address', 'VENDOR_NOT_CONFIGURED');
  const path = [id, txn, identifier].map(encodeURIComponent).join('/');
  const query = [
    token && `token_id=${encodeURIComponent(token)}`,
    'sdkver=11.0',
    `redirect_url=${encodeURIComponent(redirectUrl)}`,
    `theme=${encodeURIComponent(JSON.stringify({ PRIMARY_COLOR: '#D7261E' }))}`,
  ].filter(Boolean).join('&');
  return `${front}/#/gateway/login/${path}?${query}`;
}

function kycError(message, code = 'VENDOR_BAD_RESPONSE') {
  return new VendorError(message, { errorClass: ERROR_CLASS.TECHNICAL, code, vendor: VENDOR, retryable: false });
}

function kycReject(code, message) {
  return new VendorError(message, { errorClass: ERROR_CLASS.BUSINESS, code, httpStatus: 422, vendor: VENDOR, retryable: false });
}

/** Finds the document of one kind anywhere in a finished step. Digio's docs do not fix the exact place. */
function findDocument(root, types, keyName) {
  let level = [root];
  for (let depth = 0; depth < 7 && level.length; depth += 1) {
    const next = [];
    for (const node of level) {
      if (!node || typeof node !== 'object') continue;
      const kind = String(node.document_type || node.id_type || '').toUpperCase();
      if (types.includes(kind) && node.name) return node;
      for (const [key, value] of Object.entries(node)) {
        if (!value || typeof value !== 'object') continue;
        if (key.toLowerCase() === keyName && value.name) return value;
        next.push(value);
      }
    }
    level = next;
  }
  return null;
}

function isoDate(value) {
  const v = String(value || '').trim();
  let m = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[0];
  m = v.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

/** Field names only, never values, so a wrong mapping can be corrected from the log. */
function fieldNames(root) {
  const out = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    for (const [k, v] of Object.entries(node)) {
      if (!Array.isArray(node) && /^[A-Za-z_][A-Za-z0-9_]{0,50}$/.test(k)) out.add(k);
      walk(v, depth + 1);
    }
  };
  walk(root, 0);
  return [...out].slice(0, 60).join(',');
}

/** Name, date of birth, address, photo and PAN from DigiLocker. Only the last 4 Aadhaar digits leave this function. */
function readDigilocker(d) {
  const status = String(d?.status || '').toLowerCase();
  if (['failed', 'expired', 'rejected'].includes(status)) {
    throw kycReject('KYC_SESSION_EXPIRED', 'DigiLocker was not completed. Please start again.');
  }
  if (!status) throw kycError('Digio KYC status missing');
  const step = (d.actions || []).find((a) => a?.type === 'digilocker');
  if (status === 'requested' || !step || !['success', 'approved', 'approval_pending'].includes(String(step.status || '').toLowerCase())) {
    return { status: 'PENDING' };
  }

  const aadhaar = findDocument(step, ['AADHAAR', 'EAADHAAR'], 'aadhaar');
  if (!aadhaar) throw kycError(`Digio reply has no Aadhaar details. Fields: ${fieldNames(step)}`);
  const name = String(aadhaar.name).trim();
  const dob = isoDate(aadhaar.dob);
  const last4 = String(aadhaar.id_number || aadhaar.id_no || '').match(/(\d{4})$/)?.[1] || null;
  if (!name || !dob || !last4) throw kycError(`Digio Aadhaar details are incomplete. Fields: ${fieldNames(aadhaar)}`);

  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const parts = aadhaar.current_address_details || aadhaar.permanent_address_details || aadhaar.address_information || {};
  const pan = findDocument(step, ['PAN'], 'pan');
  const panNo = String(pan?.id_number || pan?.id_no || '').trim().toUpperCase();
  return {
    status: 'DONE',
    name,
    dob,
    gender: text(aadhaar.gender)?.charAt(0).toUpperCase() || null,
    address: text(aadhaar.current_address) || text(aadhaar.permanent_address) || text(aadhaar.address),
    addressMasked: [parts.district_or_city || parts.districtOrCity, parts.state].filter(Boolean).join(', ') || null,
    last4,
    photoBase64: text(aadhaar.image) || text(aadhaar.encoded_image),
    ...(/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panNo) ? { pan: panNo, panName: String(pan.name).trim() } : {}),
  };
}

/**
 * Udyam by number. Reply fields seen in the sandbox on 30 Dec 2026. Only the name, address and number are used: the reply also
 * holds the owner's mobile, email, gender and social category, which must not be stored, shown or logged.
 */
function readUdyam(d, number) {
  const text = (node, key) => String(node?.[key] ?? '').trim();
  const name = text(d, 'Name of Enterprise');
  if (!name) throw kycError('Digio Udyam reply has no enterprise name');
  if (text(d, 'Udyam Registration Number').toUpperCase() !== number) throw kycError('Digio Udyam reply is for another number');
  const seen = new Set();
  const parts = [
    'Flat/Door/Block No.', 'Name of Premises/ Building', 'Road/Street/Lane', 'Block', 'Village/Town', 'City', 'District', 'State', 'Pin',
  ]
    .map((key) => text(d, key))
    .filter((v) => /[A-Za-z0-9]/.test(v) && !seen.has(v.toUpperCase()) && seen.add(v.toUpperCase()));
  // The PIN is only in the unit list; it is used when that unit is in the same place
  const unit = (Array.isArray(d['Unit(s) Details']) ? d['Unit(s) Details'] : []).find((u) =>
    ['City', 'District'].every((key) => text(u, key).toUpperCase() === text(d, key).toUpperCase()));
  const pin = text(unit, 'Pin');
  if (/^\d{6}$/.test(pin) && !parts.join(' ').includes(pin)) parts.push(pin);
  return { number, name, address: parts.join(', ') || null };
}

async function callUdyam(payload, ctx, cfg) {
  if (getMissingConfig(VENDOR, 'business.verify', cfg).length || payload?.docType !== 'UDYAM' || !payload.number) {
    throw kycError('Digio can look up only Udyam, by number', 'VENDOR_NOT_CONFIGURED');
  }
  let res;
  try {
    res = await vendorFetch(`${String(cfg.DIGIO_BASE_URL).trim().replace(/\/+$/, '')}/v3/client/kyc/fetch_id_data/UDYAMAADHAAR`, {
      method: 'POST',
      vendor: VENDOR,
      timeoutMs: ctx.timeoutMs || 15000,
      fetchFn: ctx.fetchFn || fetch,
      headers: { Authorization: authHeader(cfg), 'Content-Type': 'application/json' },
      body: { id_no: payload.number, unique_request_id: makeUuid() },
    });
  } catch (err) {
    if ([400, 404, 422].includes(err?.httpStatus)) {
      throw kycReject('BUSINESS_NOT_FOUND', 'No business was found for this number. Check it and try again.');
    }
    // Digio answers an unknown number with this 500 (seen 30 Dec 2026). A real outage can look the same, so the text covers both,
    // and it does not count as a vendor failure: a few wrong numbers must not switch the check off for everyone.
    if (err?.httpStatus === 500 && err.body?.code === 'SYSTEM_ERROR' && /fetching ID details/i.test(String(err.body?.message))) {
      throw kycReject('BUSINESS_NOT_FOUND', 'No details came back for this number. Check the number, or try again in a few minutes.');
    }
    throw err;
  }
  return { ok: true, vendor: VENDOR, vendorRef: null, data: readUdyam(res.data, payload.number) };
}

/** One call for an ID number or a photo. A refusal (no credits, not switched on) is logged with Digio's code, never with the input. */
async function postKyc(service, path, body, ctx, cfg, notFound) {
  if (getMissingConfig(VENDOR, service, cfg).length) throw kycError('Digio is not configured', 'VENDOR_NOT_CONFIGURED');
  const isForm = body instanceof FormData;
  try {
    return (await vendorFetch(`${String(cfg.DIGIO_BASE_URL).trim().replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      vendor: VENDOR,
      timeoutMs: ctx.timeoutMs || 20000,
      fetchFn: ctx.fetchFn || fetch,
      headers: { Authorization: authHeader(cfg), ...(isForm ? {} : { 'Content-Type': 'application/json' }) },
      body,
    })).data;
  } catch (err) {
    const code = String(err.body?.code || '');
    const text = String(err.body?.message || '');
    // Digio answers an unknown number with this 500 (seen with Udyam on 30 Dec 2026)
    if (notFound && err?.httpStatus === 500 && code === 'SYSTEM_ERROR' && /fetching ID details/i.test(text)) throw notFound();
    if ([400, 401, 403, 404, 422].includes(err?.httpStatus)) {
      throw kycError(`Digio refused ${service}: http ${err.httpStatus} ${/^[A-Z0-9_]{2,60}$/i.test(code) && !/\d{6}/.test(code) ? code : 'no code'}`);
    }
    throw err;
  }
}

const yes = (v) => /^(y|yes|true|match|matched)$/i.test(String(v ?? '').trim());
const no = (v) => /^(n|no|false|no_match|not_matched|mismatch)$/i.test(String(v ?? '').trim());

/** Digio does not give the name on a PAN. It compares the name and date of birth we send. */
async function callPan(payload, ctx, cfg) {
  const day = String(payload?.dob || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!payload?.name || !day) throw kycReject('PAN_DETAILS_REQUIRED', 'Enter the name and date of birth exactly as on the PAN card.');
  const notFound = () => kycReject('PAN_NOT_FOUND', 'This PAN is not valid. Check the number and try again.');
  const d = await postKyc('pan.verify', '/v3/client/kyc/fetch_id_data/PAN', {
    id_no: payload.pan, name: payload.name, dob: `${day[3]}/${day[2]}/${day[1]}`, unique_request_id: makeUuid(),
  }, ctx, cfg, notFound);
  const status = String(d?.status || '').trim().toUpperCase();
  const checks = [['name', d?.name_as_per_pan_match], ['date of birth', d?.date_of_birth_match]];
  if (/INVALID|INACTIVE|NOT[ _]?FOUND|FAKE|DEACTIVATED|DELETED/.test(status)) throw notFound();
  if (!/VALID|ACTIVE|^E$|SUCCESS/.test(status) || !checks.every(([, v]) => yes(v) || no(v))) {
    throw kycError(`Digio PAN reply not understood. Fields: ${fieldNames(d)}`);
  }
  const wrong = checks.filter(([, v]) => !yes(v)).map(([what]) => what).join(' and ');
  if (wrong) throw kycReject('PAN_DETAILS_MISMATCH', `The ${wrong} did not match the PAN card. Check and try again.`);
  return { ok: true, vendor: VENDOR, vendorRef: null, data: { pan: payload.pan, panName: payload.name, dob: payload.dob, status: 'VALID' } };
}

const plainKey = (k) => String(k).toLowerCase().replace(/[^a-z]/g, '');

/** The value of the first of these keys, nearest to the top of the reply. Spaces, case and underscores in the keys do not matter. */
function findValue(root, keys) {
  for (const key of keys) {
    let level = [root];
    for (let depth = 0; depth < 5 && level.length; depth += 1) {
      for (const node of level) {
        for (const [k, v] of Object.entries(node)) if (plainKey(k) === key && v !== null && v !== '') return v;
      }
      level = level.flatMap((node) => Object.values(node)).filter((v) => v && typeof v === 'object');
    }
  }
  return null;
}

const asText = (v) => {
  if (v && typeof v === 'object') return Object.values(v).map(asText).filter((s) => /[A-Za-z0-9]/.test(s)).join(', ');
  return v === null || v === undefined || typeof v === 'boolean' ? '' : String(v).trim();
};

/** Digio's docs do not show the GST reply, so the usual names of each field are accepted. Anything unclear is refused and its field names logged. */
function readGst(d, gstin) {
  const legalName = asText(findValue(d, ['legalname', 'legalnameofbusiness', 'lgnm'])) || null;
  const tradeName = asText(findValue(d, ['tradename', 'tradenameofbusiness', 'tradenam'])) || null;
  const raw = asText(findValue(d, ['gstinstatus', 'gststatus', 'gstnstatus', 'registrationstatus', 'sts', 'status'])).toUpperCase();
  const answered = asText(findValue(d, ['gstin', 'gstinnumber', 'gstnumber'])).toUpperCase();
  const status = raw.startsWith('CANCEL') ? 'CANCELLED' : raw.startsWith('ACTIV') ? 'ACTIVE' : /^(INACTIV|SUSPEND|PROVISION)/.test(raw) ? 'INACTIVE' : null;
  if ((!legalName && !tradeName) || !status) {
    const names = new Set(JSON.stringify(d ?? null).match(/"[A-Za-z][A-Za-z _().\/-]{0,50}"(?=:)/g) || []);
    throw kycError(`Digio GST reply not understood. Fields: ${[...names].slice(0, 60).join(',')}`);
  }
  if (answered && answered !== gstin) throw kycError('Digio GST reply is for another number');
  const address = asText(findValue(d, ['principalplaceofbusinessaddress', 'principaladdress', 'principalplaceofbusiness', 'pradr', 'address', 'adr']));
  return {
    gstin,
    tradeName,
    legalName,
    address: address ? address.slice(0, 300) : null,
    constitution: asText(findValue(d, ['constitutionofbusiness', 'constitution', 'ctb'])) || null,
    status,
    pan: gstin.slice(2, 12),
  };
}

async function callGst(payload, ctx, cfg) {
  const gstin = String(payload?.gstin || '').toUpperCase();
  const notFound = () => kycReject('GSTIN_NOT_FOUND', 'No details came back for this GSTIN. Check the number, or try again in a few minutes.');
  const d = await postKyc('gst.verify', '/v3/client/kyc/fetch_id_data/GST', { id_no: gstin, unique_request_id: makeUuid() }, ctx, cfg, notFound);
  return { ok: true, vendor: VENDOR, vendorRef: null, data: readGst(d, gstin) };
}

/** Live face check (one photo) and face match (two photos). Digio's UNKNOWN counts as not passed, as its docs advise. */
async function callFace(service, payload, ctx, cfg) {
  const isMatch = service === 'face.match';
  const form = new FormData();
  const add = (name, base64) => {
    const data = Buffer.from(String(base64 || ''), 'base64');
    const png = data[0] === 0x89;
    if (data.length < 100) throw kycError('Photo for the face check is missing');
    form.append(name, new Blob([data], { type: png ? 'image/png' : 'image/jpeg' }), `${name}.${png ? 'png' : 'jpg'}`);
  };
  add(isMatch ? 'file1' : 'image', payload?.imageBase64);
  if (isMatch) {
    add('file2', payload?.referenceBase64);
    form.append('minimum_match', String(cfg.FACE_MATCH_MIN_SCORE ?? 70));
  }
  form.append('unique_request_id', makeUuid());
  const d = await postKyc(service, isMatch ? '/v3/client/kyc/facematch' : '/v3/client/kyc/analyze/file/liveness', form, ctx, cfg);
  // The docs say result and score. The face match really answers match_result and confidence (seen on UAT, 2 Jan 2027).
  const result = String(d?.result ?? d?.match_result ?? '').trim();
  const pass = /^pass$/i.test(result) || yes(result);
  const refused = /^(fail|failed|unknown|not matched|no match)$/i.test(result) || no(result);
  const given = d?.score ?? d?.confidence;
  const number = parseFloat(given);
  if ((!pass && !refused) || (pass && !Number.isFinite(number))) {
    // The answer word is safe to log; anything with digits or longer text is not shown
    const word = /^[A-Za-z_ -]{1,24}$/.test(result) ? result : result ? 'other' : 'empty';
    throw kycError(`Digio ${service} reply not understood. Fields: ${fieldNames(d)}. Answer: ${word}, score is ${given === null ? 'null' : typeof given}`);
  }
  const score = Number.isFinite(number) ? Math.round(number > 0 && number <= 1 ? number * 100 : number) : 0;
  return {
    ok: true,
    vendor: VENDOR,
    vendorRef: null,
    data: isMatch ? { faceScore: score, matched: pass && score >= Number(cfg.FACE_MATCH_MIN_SCORE ?? 70) } : { livenessScore: score, passed: pass },
  };
}

// Digio's bank error codes that mean the account or IFSC itself is the problem. Every other code is the bank or the network.
const BAD_ACCOUNT_CODES = new Set(['52', '56', '92', 'M1', 'MJ', 'MS', 'ERR08', 'ERR09', 'P2AM1', 'P2A92']);
const UNUSABLE_ACCOUNT_CODES = new Set(['57', '84', 'M3', 'M4', 'M5', 'M7']); // closed, frozen, NRE or not allowed

/** Bank account check. PENNY_DROP sends Rs 1 to the account, so one request makes one call and is never repeated here. */
async function callBank(payload, ctx, cfg) {
  if (getMissingConfig(VENDOR, 'bank.verify', cfg).length) throw kycError('Digio is not configured', 'VENDOR_NOT_CONFIGURED');
  let d;
  try {
    d = (await vendorFetch(`${String(cfg.DIGIO_BASE_URL).trim().replace(/\/+$/, '')}/v4/client/verify/bank_account`, {
      method: 'POST',
      vendor: VENDOR,
      timeoutMs: ctx.timeoutMs || 20000,
      fetchFn: ctx.fetchFn || fetch,
      headers: { Authorization: authHeader(cfg), 'Content-Type': 'application/json' },
      body: {
        beneficiary_account_no: payload.accountNo,
        beneficiary_ifsc: payload.ifsc,
        validation_mode: cfg.DIGIO_BANK_MODE || 'PENNY_DROP',
        unique_request_id: makeUuid(),
      },
    })).data;
  } catch (err) {
    const noAccess = [401, 403].includes(err?.httpStatus); // wrong key, no credits or not switched on
    if (!noAccess && ![400, 404, 422].includes(err?.httpStatus)) throw err;
    if (!noAccess && /account|ifsc/i.test(String(err.body?.message || ''))) {
      throw kycReject('ACCOUNT_NOT_FOUND', 'This bank account could not be verified. Check the account number and IFSC.');
    }
    // Not about the account, for example the service is not switched on for us. The code is safe to log; the message may not be.
    const code = String(err.body?.code || '');
    throw kycError(`Digio refused the bank check: http ${err.httpStatus} ${/^[A-Z0-9_]{2,60}$/i.test(code) && !/\d{6}/.test(code) ? code : 'no code'}`);
  }

  if (typeof d?.verified !== 'boolean') throw kycError(`Digio bank reply has no result. Fields: ${fieldNames(d)}`);
  if (!d.verified) {
    const code = String(d.error_code || '').trim().toUpperCase();
    if (BAD_ACCOUNT_CODES.has(code)) {
      throw kycReject('ACCOUNT_NOT_FOUND', 'This bank account could not be verified. Check the account number and IFSC.');
    }
    if (UNUSABLE_ACCOUNT_CODES.has(code)) throw kycReject('ACCOUNT_NOT_FOUND', 'This account cannot receive payments. Use another bank account.');
    throw kycReject('BANK_NOT_CONFIRMED', 'The bank did not confirm this account. Check the details, or try again in a few minutes.');
  }
  const nameAtBank = String(d.beneficiary_name_with_bank || '').trim();
  if (!nameAtBank) throw kycReject('BANK_NAME_MISSING', 'The bank did not share the account holder name. Use another bank account.');
  // The name match score is worked out by our own server
  return { ok: true, vendor: VENDOR, vendorRef: d.id ? String(d.id) : null, data: { accountLast4: String(payload.accountNo).slice(-4), nameAtBank } };
}

const DOC_ID = /^[A-Za-z0-9]{6,64}$/;

/** Aadhaar e-Sign of one PDF by one person. The signed state and the signed PDF are always read from Digio, never from the phone. */
/**
 * Digio compares the Aadhaar that signs with the owner's Aadhaar details and refuses another person's signature.
 * Digio's docs write matchType, abortOnFail, maxAttempt; the real service wants match_type, abort_on_fail, max_attempt.
 * owner: { name, birthYear } from the owner's own DigiLocker.
 */
export function signerCheck(identifier, owner) {
  return {
    [identifier]: {
      abort_on_fail: true,
      max_attempt: 3,
      rules: [
        {
          operation: 'AND',
          conditions: [
            { field: 'YOB', match_type: 'EXACT', value: owner.birthYear },
            { field: 'NAME', match_type: 'FUZZY', value: owner.name, threshold: 80 },
          ],
        },
      ],
    },
  };
}

async function callAgreement(service, payload, ctx, cfg) {
  if (getMissingConfig(VENDOR, service, cfg).length) throw kycError('Digio is not configured', 'VENDOR_NOT_CONFIGURED');
  const base = String(cfg.DIGIO_BASE_URL).trim().replace(/\/+$/, '');
  const common = { vendor: VENDOR, timeoutMs: ctx.timeoutMs || 20000, fetchFn: ctx.fetchFn || fetch };

  if (service === 'agreement.start') {
    const identifier = String(payload?.identifier || '').trim();
    if (!identifier) throw kycReject('EMAIL_REQUIRED', 'Verify your email first. Digio needs it for e-Sign.');
    const d = (await vendorFetch(`${base}/v2/client/document/uploadpdf`, {
      ...common,
      method: 'POST',
      headers: { Authorization: authHeader(cfg), 'Content-Type': 'application/json' },
      body: {
        signers: [{ identifier, name: payload.name, sign_type: 'aadhaar', reason: 'Dealer agreement' }],
        expire_in_days: 1,
        display_on_page: 'custom',
        sign_coordinates: { [identifier]: { [payload.signPage]: [payload.signBox] } },
        notify_signers: false,
        send_sign_link: false,
        generate_access_token: true,
        ...(payload.owner ? { signature_verification: signerCheck(identifier, payload.owner) } : {}),
        file_name: payload.fileName,
        file_data: payload.pdfBase64,
      },
    })).data;
    const id = String(d?.id || '');
    if (!DOC_ID.test(id)) throw kycError('Digio document id missing');
    const txn = `NDP${makeUuid().replaceAll('-', '').slice(0, 20)}`;
    const signUrl = gatewayUrl(cfg, { id, txn, identifier, token: d.access_token?.id, redirectUrl: payload.redirectUrl });
    return { ok: true, vendor: VENDOR, vendorRef: id, data: { signUrl } };
  }

  const id = String(payload?.documentId || '');
  if (!DOC_ID.test(id)) throw kycError('Digio document id is not valid');
  if (service === 'agreement.status') {
    const d = (await vendorFetch(`${base}/v2/client/document/${id}`, { ...common, method: 'GET', headers: { Authorization: authHeader(cfg) } })).data;
    if (d?.id !== id) throw kycError('Digio answered for another document');
    const state = String(d.agreement_status || '').toLowerCase();
    const parties = Array.isArray(d.signing_parties) ? d.signing_parties : [];
    const allSigned = parties.length > 0 && parties.every((p) => String(p?.status || '').toLowerCase() === 'signed');
    if (payload.ownerChecked) {
      const results = parties.map((p) => {
        const answer = p?.signature_verification_response;
        return String(answer?.overall_result || answer?.overallResult || '').toUpperCase();
      });
      if (results.includes('FAIL')) return { ok: true, vendor: VENDOR, vendorRef: id, data: { status: 'WRONG_SIGNER' } };
      // We asked for the check, so a signature without its result does not count
      if (state === 'completed' && allSigned && !results.every((r) => r === 'PASS')) {
        logger.warn({ msg: 'Digio signed document has no signer check result', fields: Object.keys(parties[0] || {}) });
        throw kycError('Digio sent no signer check result');
      }
    }
    const status = state === 'completed' && allSigned ? 'SIGNED' : ['expired', 'failed'].includes(state) ? 'FAILED' : 'PENDING';
    return { ok: true, vendor: VENDOR, vendorRef: id, data: { status } };
  }

  // The signed PDF is a file, not JSON, so vendorFetch cannot read it
  let res;
  try {
    res = await common.fetchFn(`${base}/v2/client/document/download?document_id=${id}`, {
      headers: { Authorization: authHeader(cfg) },
      signal: AbortSignal.timeout(common.timeoutMs),
    });
  } catch (err) {
    throw new VendorError('Digio download failed', { errorClass: ERROR_CLASS.TECHNICAL, code: err?.name === 'TimeoutError' ? 'VENDOR_TIMEOUT' : 'VENDOR_UNREACHABLE', vendor: VENDOR, retryable: true });
  }
  const pdf = res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  if (!pdf || pdf.length < 100 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw kycError(`Digio sent no signed PDF (http ${res.status})`);
  return { ok: true, vendor: VENDOR, vendorRef: id, data: { pdf } };
}

async function callDigilocker(service, payload, ctx, cfg) {
  if (getMissingConfig(VENDOR, service, cfg).length) throw kycError('Digio is not configured', 'VENDOR_NOT_CONFIGURED');
  const base = String(cfg.DIGIO_BASE_URL).trim().replace(/\/+$/, '');
  const post = async (path, body) =>
    (await vendorFetch(`${base}${path}`, {
      method: 'POST',
      vendor: VENDOR,
      timeoutMs: ctx.timeoutMs || 8000,
      fetchFn: ctx.fetchFn || fetch,
      headers: { Authorization: authHeader(cfg), 'Content-Type': 'application/json' },
      body,
    })).data;

  if (service === 'digilocker.start') {
    const identifier = String(payload?.identifier || '').trim();
    if (!identifier) throw kycReject('EMAIL_REQUIRED', 'Verify your email first. Digio needs it for DigiLocker.');
    const txn = `NDP${makeUuid().replaceAll('-', '').slice(0, 20)}`;
    const d = await post('/client/kyc/v2/request/with_template', {
      customer_identifier: identifier,
      notify_customer: false,
      reference_id: txn,
      transaction_id: txn,
      template_name: cfg.DIGIO_KYC_TEMPLATE || 'DIGILOCKER_AADHAAR_PAN',
      expire_in_days: 1,
      generate_access_token: true,
    });
    const id = String(d?.id || '');
    if (!/^[A-Za-z0-9]{6,64}$/.test(id)) throw kycError('Digio request id missing');
    const consentUrl = gatewayUrl(cfg, { id, txn, identifier, token: d.access_token?.id, redirectUrl: payload.redirectUrl });
    return { ok: true, vendor: VENDOR, vendorRef: id, data: { kycSessionId: id, consentUrl, status: 'PENDING' } };
  }

  const id = String(payload?.kycSessionId || '');
  const d = await post(`/client/kyc/v2/${encodeURIComponent(id)}/response`, {});
  return { ok: true, vendor: VENDOR, vendorRef: id, data: readDigilocker(d) };
}

export async function callDigio(service, payload, ctx = {}) {
  const cfg = ctx.envConfig || env;
  if (isKycService(service)) {
    if (getServiceMode(service, cfg) === 'fake') return fakeResponse(service, payload);
    if (service === 'digilocker.start' || service === 'digilocker.status') return callDigilocker(service, payload, ctx, cfg);
    if (service === 'business.verify') return callUdyam(payload, ctx, cfg);
    if (service === 'bank.verify') return callBank(payload, ctx, cfg);
    if (service.startsWith('agreement.')) return callAgreement(service, payload, ctx, cfg);
    if (service === 'pan.verify') return callPan(payload, ctx, cfg);
    if (service === 'gst.verify') return callGst(payload, ctx, cfg);
    if (service === 'face.match' || service === 'liveness.check') return callFace(service, payload, ctx, cfg);
    // Digio's other KYC replies are not mapped to our format yet. Fail instead of passing an unread reply.
    throw new VendorError('Digio is not ready for real KYC calls', {
      errorClass: ERROR_CLASS.TECHNICAL,
      code: 'VENDOR_NOT_CONFIGURED',
      vendor: VENDOR,
      retryable: false,
    });
  }
  if (!isReal(cfg)) return fakeResponse(service, payload);

  const base = String(cfg.DIGIO_BASE_URL).replace(/\/+$/, '');
  const fetchFn = ctx.fetchFn || fetch;
  const timeoutMs = ctx.timeoutMs || 8000;

  const pathMap = {
    'digilocker.start': { method: 'POST', path: '/client/kyc/v2/request/with_template', body: payload },
    'digilocker.status': { method: 'POST', path: `/client/kyc/v2/${encodeURIComponent(payload?.kycSessionId || '')}/response`, body: {} },
    'pan.verify': { method: 'POST', path: '/v3/client/kyc/fetch_id_data/PAN', body: { id_no: payload?.pan } },
    'gst.verify': { method: 'POST', path: '/v3/client/kyc/fetch_id_data/GSTIN', body: { id_no: payload?.gstin } },
    'aadhaar.otp': { method: 'POST', path: '/client/kyc/v2/request/aadhaar/otp', body: { aadhaar: payload?.aadhaar } },
    'aadhaar.verify': { method: 'POST', path: '/client/kyc/v2/request/aadhaar/verify', body: { session_id: payload?.kycSessionId, otp: payload?.otp } },
    'esign.start': { method: 'POST', path: '/v2/client/document/uploadpdf', body: payload },
    'esign.verify': { method: 'POST', path: '/v2/client/document/sign', body: payload },
    'esign.status': { method: 'GET', path: `/v2/client/document/${encodeURIComponent(payload?.esignSessionId || '')}` },
    'mandate.initiate': { method: 'POST', path: '/v3/client/mandate/create_form', body: payload },
    'mandate.status': { method: 'GET', path: `/v3/client/mandate/${encodeURIComponent(payload?.mandateId || '')}` },
  };

  const spec = pathMap[service];
  if (!spec) {
    throw new VendorError(`Digio does not support service "${service}"`, {
      errorClass: ERROR_CLASS.BUG,
      code: 'VALIDATION_ERROR',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const res = await vendorFetch(`${base}${spec.path}`, {
    method: spec.method,
    vendor: VENDOR,
    timeoutMs,
    fetchFn,
    headers: {
      Authorization: authHeader(cfg),
      'Content-Type': 'application/json',
    },
    body: spec.method === 'GET' ? undefined : spec.body,
  });

  return {
    ok: true,
    vendor: VENDOR,
    vendorRef: res.data?.id || res.data?.request_id || null,
    data: res.data || {},
  };
}

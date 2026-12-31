/**
 * Gridlines KYC adapter: PAN, GST, bank account, DigiLocker, face match, liveness.
 *   Header: X-API-Key, X-Auth-Type: API-Key
 *   Base:   https://api.gridlines.io for TEST and LIVE, as the Gridlines dashboard does. The key decides which one it is.
 *   Reply:  { request_id, transaction_id, data: { code, message, ... } }; errors: { error: { code, message } }
 * Paths, reply codes and open points: plan/GRIDLINES_SETUP.md
 * Gridlines has no Aadhaar OTP API, so aadhaar.* works in fake mode only.
 */
import { env } from '../../config/env.js';
import { ERROR_CLASS, VendorError } from '../errors.js';
import { vendorFetch } from '../httpClient.js';
import { getMissingConfig, getServiceMode } from '../modes.js';
import { makeUuid } from '../../utils/crypto.js';

const VENDOR = 'gridlines';
const BASE_URL = 'https://api.gridlines.io';

function headers(cfg) {
  return {
    'X-API-Key': String(cfg.GRIDLINES_API_KEY).trim(),
    'X-Auth-Type': 'API-Key',
    'Content-Type': 'application/json',
  };
}

function fakeResponse(service, payload) {
  const ref = `gl_fake_${makeUuid().slice(0, 8)}`;
  switch (service) {
    case 'pan.verify':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          pan: String(payload?.pan || 'ABCDE1234F').toUpperCase(),
          panName: payload?.name || 'RAMESH SHARMA',
          status: 'VALID',
        },
      };
    case 'gst.verify': {
      const gstin = String(payload?.gstin || '24ABCDE1234F1Z5').toUpperCase();
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          gstin,
          tradeName: 'Shree Sai Mobile Point',
          legalName: 'Ramesh Sharma',
          address: 'CG Road, Ahmedabad, Gujarat 380009',
          status: 'ACTIVE',
          pan: gstin.slice(2, 12),
        },
      };
    }
    case 'business.verify':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          number: payload?.number || 'UDYAM-GJ-01-0000001',
          name: 'Shree Sai Mobile Point',
          address: 'Shop 12, Demo Market, Ahmedabad, Gujarat 380009',
        },
      };
    case 'digilocker.start':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          kycSessionId: ref,
          consentUrl: `https://example.invalid/digilocker/${ref}`,
          status: 'PENDING',
        },
      };
    case 'digilocker.status':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: payload?.kycSessionId || ref,
        data: {
          status: 'DONE',
          name: 'Ramesh Sharma',
          dob: '1990-05-14',
          gender: 'M',
          address: 'Ahmedabad, Gujarat',
        },
      };
    case 'aadhaar.otp': {
      const last4 = String(payload?.aadhaar || '').replace(/\D/g, '').slice(-4) || '7890';
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: { sent: true, last4, kycSessionId: ref },
      };
    }
    case 'aadhaar.verify':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: payload?.kycSessionId || ref,
        data: {
          verified: true,
          name: payload?.name || 'Ramesh Sharma',
          dob: '1990-05-14',
          gender: 'M',
          addressMasked: 'Ahmedabad, Gujarat',
        },
      };
    case 'bank.verify': {
      const acct = String(payload?.accountNo || '').replace(/\D/g, '');
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          accountLast4: acct.slice(-4) || '4521',
          nameAtBank: payload?.holder || 'RAMESH SHARMA',
          nameMatchScore: 95,
        },
      };
    }
    case 'face.match':
      return {
        ok: true,
        vendor: VENDOR,
        vendorRef: ref,
        data: {
          faceScore: 92,
          matched: true,
          livenessPassed: true,
        },
      };
    case 'geo.reverse':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { address: null } };
    case 'liveness.check':
      return { ok: true, vendor: VENDOR, vendorRef: ref, data: { livenessScore: 95, passed: true } };
    default:
      throw new VendorError(`Gridlines does not support service "${service}"`, {
        errorClass: ERROR_CLASS.BUG,
        code: 'VALIDATION_ERROR',
        vendor: VENDOR,
        retryable: false,
      });
  }
}


/** A clear "no" from the vendor. Shown to the retailer, so no vendor names or codes in the text. */
function reject(code, message) {
  return new VendorError(message, {
    errorClass: ERROR_CLASS.BUSINESS,
    code,
    httpStatus: 422,
    vendor: VENDOR,
    retryable: false,
  });
}

/** A reply we cannot read must never count as a pass. */
function badReply(what) {
  return new VendorError(`Gridlines reply not understood: ${what}`, {
    errorClass: ERROR_CLASS.TECHNICAL,
    code: 'VENDOR_BAD_RESPONSE',
    vendor: VENDOR,
    retryable: false,
  });
}

function scoreOf(d) {
  const n = d.confidence === null || d.confidence === '' ? NaN : Number(d.confidence);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw badReply('confidence missing or out of range');
  return Math.round(n * 100);
}

function fullName(o) {
  return String(o.name || [o.first_name, o.middle_name, o.last_name].filter(Boolean).join(' ')).trim() || null;
}

/** Finds the first value stored under one of the names, nearest level first. */
function findValue(root, names, accept) {
  let level = [root];
  for (let depth = 0; depth < 6 && level.length; depth += 1) {
    const next = [];
    for (const node of level) {
      if (!node || typeof node !== 'object') continue;
      for (const [key, value] of Object.entries(node)) {
        const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (k === 'ldata') continue; // same details in the local language
        if (names.includes(k) && accept(value)) return value;
        if (value && typeof value === 'object') next.push(value);
      }
    }
    level = next;
  }
  return null;
}

const isText = (v) => (typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '';

function toIsoDate(value) {
  const v = String(value || '').trim();
  let m = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = v.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

/**
 * Reads the DigiLocker Aadhaar reply. Gridlines does not publish the exact field names, so the usual
 * UIDAI names are tried. If name, date of birth or last 4 digits are missing, the reply is refused.
 * Only the last 4 Aadhaar digits leave this function.
 */
function mapEaadhaar(e) {
  if (!e || typeof e !== 'object') throw badReply('eaadhaar is not an object');
  const text = (names) => {
    const v = findValue(e, names, isText);
    return v === null ? null : String(v).trim();
  };

  const name = text(['name', 'fullname']);
  const dob = toIsoDate(text(['dob', 'dateofbirth']));
  const uid = text(['uid', 'aadhaarnumber', 'maskedaadhaarnumber', 'maskedaadhaar', 'maskednumber', 'aadhaaruid']);
  const last4 = uid?.match(/(\d{4})$/)?.[1] || null;
  if (!name || !dob || !last4) {
    throw badReply(`eaadhaar fields missing: ${[!name && 'name', !dob && 'dob', !last4 && 'last4'].filter(Boolean).join(', ')}`);
  }

  const city = text(['vtc', 'vtcname', 'city', 'district', 'dist']);
  const state = text(['state']);
  const parts = [
    text(['house', 'houseno']),
    text(['street']),
    text(['landmark', 'lm']),
    text(['locality', 'loc']),
    city,
    text(['district', 'dist']),
    state,
    text(['pincode', 'pc', 'pin', 'zip']),
  ];
  const address = text(['fulladdress', 'address', 'completeaddress']) || [...new Set(parts.filter(Boolean))].join(', ') || null;

  return {
    status: 'DONE',
    name,
    dob,
    gender: text(['gender'])?.charAt(0).toUpperCase() || null,
    address,
    addressMasked: [city, state].filter(Boolean).join(', ') || null,
    last4,
    photoBase64: text(['photo', 'photobase64', 'pht', 'image', 'profileimage']),
  };
}

/** Address parts in the order they are read out, without saying anything twice. */
const ADDRESS_PARTS = [
  'door_no', 'building', 'line_1', 'line_2', 'street', 'block', 'area', 'village', 'city', 'district', 'state', 'pincode',
];

function addressText(address) {
  const seen = new Set();
  const parts = [];
  for (const key of ADDRESS_PARTS) {
    const v = String(address?.[key] ?? '').trim();
    if (!v || seen.has(v.toUpperCase())) continue;
    seen.add(v.toUpperCase());
    parts.push(v);
  }
  return parts.join(', ') || null;
}

/**
 * Udyam: enterprise_data. Shop Act: shop_establishment_data. (Samples in the Gridlines dashboard, 30 Dec 2026.)
 * Looking up by PAN can also give only a list of numbers; those found through the mobile number are left out,
 * because they may belong to someone else.
 */
function readBusiness(d, p) {
  const details = p.docType === 'UDYAM' ? d.enterprise_data : d.shop_establishment_data;
  if (details) {
    const name = String(details.name || details.name_of_business || '').trim();
    if (!name) throw badReply('business name missing');
    return {
      number: d.udyam_number || details.document_id || p.number || null,
      name,
      address: addressText(details.address),
    };
  }
  if (Array.isArray(d.udyam_list) && d.udyam_list.length) {
    const viaPan = Array.isArray(d.udyam_source)
      ? d.udyam_source.filter((x) => x?.source?.includes('PAN')).map((x) => x.udyam_number)
      : d.udyam_list;
    const numbers = [...new Set(viaPan)].filter(Boolean).slice(0, 10);
    if (numbers.length) return { numbers };
  }
  throw reject(
    'BUSINESS_NOT_FOUND',
    p.docType === 'UDYAM' && !p.number ? 'No Udyam registration was found for this PAN.' : 'No business was found for this number. Check it and try again.',
  );
}

/** Each business lookup has its own path; one may be set up before the others. */
export function businessPathKey(p) {
  if (p.docType !== 'UDYAM') return 'GRIDLINES_SHOP_PATH';
  return p.number ? 'GRIDLINES_UDYAM_PATH' : 'GRIDLINES_UDYAM_PAN_PATH';
}

function gstStatus(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) throw badReply('GST status missing');
  return s.startsWith('CANCEL') ? 'CANCELLED' : s;
}

function isPanMatch(cfg) {
  return /\/verify\/?$/.test(String(cfg.GRIDLINES_PAN_PATH || ''));
}

/** 1001 all match, 1002 partly, 1003 not valid. Both parts must say MATCH, whatever the code says. */
function readPanMatch(d, p) {
  if (d.code === '1003') throw reject('PAN_NOT_FOUND', 'This PAN is not valid. Check the number and try again.');
  if (d.code !== '1001' && d.code !== '1002') throw reject('PAN_NOT_FOUND', 'This PAN could not be verified. Check the details and try again.');
  const name = String(d.pan_data?.name_match_status || '').toUpperCase();
  const dob = String(d.pan_data?.dob_match_status || '').toUpperCase();
  if (!name || !dob) throw badReply('PAN match status missing');
  const wrong = [name !== 'MATCH' && 'name', dob !== 'MATCH' && 'date of birth'].filter(Boolean);
  if (wrong.length) {
    const what = wrong.join(' and ');
    throw reject('PAN_DETAILS_MISMATCH', `${what[0].toUpperCase()}${what.slice(1)} ${wrong.length > 1 ? 'do' : 'does'} not match the PAN card. Check and try again.`);
  }
  if (d.code !== '1001') throw badReply('PAN code and match status disagree');
  return { pan: p.pan, panName: p.name, dob: p.dob, status: 'VALID' };
}

/** One entry per real service: how to ask, and how to read the answer. */
const SERVICES = {
  // Two kinds, chosen by GRIDLINES_PAN_PATH:
  //   .../verify         -> we send PAN, name and date of birth, Gridlines answers match or no match
  //   .../fetch-detailed -> we send only the PAN, Gridlines returns the name
  'pan.verify': {
    request: (p, cfg) => {
      if (!isPanMatch(cfg)) return { path: cfg.GRIDLINES_PAN_PATH, body: { pan_id: p.pan, consent: 'Y' } };
      if (!p.name || !p.dob) {
        throw reject('PAN_DETAILS_REQUIRED', 'Enter the name and date of birth exactly as on the PAN card.');
      }
      return { path: cfg.GRIDLINES_PAN_PATH, body: { pan_id: p.pan, name: p.name, date_of_birth: p.dob, consent: 'Y' } };
    },
    read: (d, p, _ref, cfg) => {
      if (isPanMatch(cfg)) return readPanMatch(d, p);
      if (d.code !== '1000') throw reject('PAN_NOT_FOUND', 'This PAN was not found. Check the number and try again.');
      const panName = fullName(d.pan_data || {});
      if (!panName) throw badReply('PAN name missing');
      return { pan: p.pan, panName, status: 'VALID' };
    },
  },

  'gst.verify': {
    request: (p, cfg) => ({
      path: cfg.GRIDLINES_GST_PATH,
      body: { gstin: p.gstin, consent: 'Y', include_hsn_data: false, include_filing_data: false },
    }),
    read: (d, p) => {
      if (d.code !== '1000') throw reject('GSTIN_NOT_FOUND', 'This GSTIN was not found. Check the number and try again.');
      const g = d.gstin_data;
      if (!g || (!g.legal_name && !g.trade_name)) throw badReply('GST business name missing');
      return {
        gstin: p.gstin,
        tradeName: g.trade_name || null,
        legalName: g.legal_name || null,
        address: g.principal_address?.address || null,
        constitution: g.constitution_of_business || null,
        status: gstStatus(g.status),
        pan: String(p.gstin || '').slice(2, 12),
      };
    },
  },

  // Udyam (MSME) by PAN or by number, and Shop Act (Gumasta) by number and state
  'business.verify': {
    request: (p, cfg) =>
      ({
        path: cfg[businessPathKey(p)],
        body: {
          GRIDLINES_UDYAM_PAN_PATH: { pan_number: p.pan, detailed_response: true, consent: 'Y' },
          GRIDLINES_UDYAM_PATH: { udyam_reference_number: p.number, consent: 'Y' },
          GRIDLINES_SHOP_PATH: { registration_number: p.number, state: p.state, consent: 'Y' },
        }[businessPathKey(p)],
      }),
    read: (d, p) => readBusiness(d, p),
  },

  'bank.verify': {
    request: (p, cfg) => ({
      path: cfg.GRIDLINES_BANK_PATH,
      body: { account_number: p.accountNo, ifsc: p.ifsc, consent: 'Y' },
    }),
    read: (d, p) => {
      if (d.code !== '1000') {
        throw reject('ACCOUNT_NOT_FOUND', 'This bank account could not be verified. Check the account number and IFSC.');
      }
      // V2 uses the longer name; hybrid and penniless use the shorter one
      const b = d.bank_account_data || d.bank_account_verification_data;
      if (!b) throw badReply('bank account data missing');
      if (b.account_status && String(b.account_status).toUpperCase() !== 'ACTIVE') {
        throw reject('ACCOUNT_NOT_FOUND', 'This bank account is not active. Use another account.');
      }
      const nameAtBank = fullName(b);
      if (!nameAtBank) throw badReply('account holder name missing');
      // The name match score is worked out by our own server
      return {
        accountLast4: String(p.accountNo || '').slice(-4),
        nameAtBank,
        bankName: b.bank_name || null,
        branch: b.branch || null,
      };
    },
  },

  'digilocker.start': {
    request: (p, cfg) => ({ path: cfg.GRIDLINES_DIGILOCKER_PATH, body: { redirect_uri: p.redirectUrl, consent: 'Y' } }),
    read: (d, _p, ref) => {
      const kycSessionId = d.transaction_id || ref;
      if (d.code !== '1000' || !d.authorization_url || !kycSessionId) throw badReply('DigiLocker link missing');
      return { kycSessionId, consentUrl: d.authorization_url, status: 'PENDING' };
    },
  },

  'digilocker.status': {
    request: (p, cfg) => ({
      method: 'GET',
      path: `${cfg.GRIDLINES_DIGILOCKER_AADHAAR_PATH}?json=true`,
      headers: { 'X-Transaction-ID': p.kycSessionId },
    }),
    read: (d) => {
      switch (d.code) {
        case '1011':
          return mapEaadhaar(d.eaadhaar);
        case '1001':
          throw reject('KYC_SESSION_EXPIRED', 'The DigiLocker session expired. Please start again.');
        case '1009':
        case '1010':
          throw reject('AADHAAR_NOT_AVAILABLE', 'Aadhaar is not available in this DigiLocker account.');
        case '1003':
        case '1018':
          throw reject('KYC_CONSENT_DENIED', 'Permission to read Aadhaar from DigiLocker was not given. Please start again.');
        default:
          throw badReply(`DigiLocker code ${d.code}`);
      }
    },
  },

  'face.match': {
    request: (p, cfg) => ({
      path: cfg.GRIDLINES_FACE_PATH,
      body: { file_1_base64: p.imageBase64, file_2_base64: p.referenceBase64, consent: 'Y' },
    }),
    read: (d, _p, _ref, cfg) => {
      if (d.code !== '1000' && d.code !== '1001') throw badReply(`face match code ${d.code}`);
      const faceScore = scoreOf(d);
      return { faceScore, matched: d.code === '1000' && faceScore >= Number(cfg.FACE_MATCH_MIN_SCORE ?? 70) };
    },
  },

  // Address of a map position
  'geo.reverse': {
    request: (p, cfg) => ({ path: cfg.GRIDLINES_LOCATION_PATH, body: { latitude: p.lat, longitude: p.lng, consent: 'Y' } }),
    read: (d) => ({ address: d.code === '1103' ? String(d.formatted_address || '').trim() || null : null }),
  },

  'liveness.check': {
    request: (p, cfg) => ({ path: cfg.GRIDLINES_LIVENESS_PATH, body: { base64_data: p.imageBase64, consent: 'Y' } }),
    read: (d, _p, _ref, cfg) => {
      if (d.code !== '1000' && d.code !== '1001') throw badReply(`liveness code ${d.code}`);
      const livenessScore = scoreOf(d);
      return { livenessScore, passed: d.code === '1000' && livenessScore >= Number(cfg.LIVENESS_MIN_SCORE ?? 50) };
    },
  },
};

/** HTTP 400 replies that are a normal answer, not a mistake in our request. */
function readHttpError(service, err) {
  const code = String(err?.body?.error?.code || '');
  if (service === 'digilocker.status') {
    if (code === 'DIGILOCKER_AUTHORIZATION_NOT_COMPLETED') return { status: 'PENDING' };
    if (code === 'TRANSACTION_ALREADY_COMPLETED') {
      throw reject('KYC_SESSION_EXPIRED', 'This DigiLocker session is already used. Please start again.');
    }
  }
  if (['NO_FACE_FOUND', 'MULTIPLE_FACES_FOUND', 'INVALID_IMAGE'].includes(code)) {
    throw reject(
      service === 'liveness.check' ? 'LIVENESS_FAILED' : 'FACE_MISMATCH',
      code === 'MULTIPLE_FACES_FOUND'
        ? 'More than one face is in the photo. Please retake with one person only.'
        : 'No clear face in the photo. Please retake in good light.',
    );
  }
  // 404 or 422 without a known code: keep the class, but hide the vendor's own text from the retailer
  if (err?.errorClass === ERROR_CLASS.BUSINESS) {
    throw reject('BUSINESS_REJECTED', 'Verification failed. Check the details and try again.');
  }
  throw err;
}

export async function callGridlines(service, payload, ctx = {}) {
  const cfg = ctx.envConfig || env;
  if (getServiceMode(service, cfg) === 'fake') {
    return fakeResponse(service, payload);
  }

  const missing = getMissingConfig(VENDOR, service, cfg);
  if (missing.length > 0) {
    throw new VendorError(`Gridlines not configured for ${service}`, {
      errorClass: ERROR_CLASS.TECHNICAL,
      code: 'VENDOR_NOT_CONFIGURED',
      vendor: VENDOR,
      retryable: false,
    });
  }

  const spec = SERVICES[service];
  const input = payload || {};
  if (service === 'business.verify' && !cfg[businessPathKey(input)]) {
    throw new VendorError('Gridlines path not configured for this business document', {
      errorClass: ERROR_CLASS.TECHNICAL,
      code: 'VENDOR_NOT_CONFIGURED',
      vendor: VENDOR,
      retryable: false,
    });
  }
  const { method = 'POST', path, body, headers: extraHeaders = {} } = spec.request(input, cfg);

  let res;
  try {
    res = await vendorFetch(`${BASE_URL}/${path.replace(/^\/+/, '')}`, {
      method,
      vendor: VENDOR,
      timeoutMs: ctx.timeoutMs || 8000,
      fetchFn: ctx.fetchFn || fetch,
      headers: { ...headers(cfg), ...extraHeaders },
      body,
    });
  } catch (err) {
    const data = readHttpError(service, err);
    return { ok: true, vendor: VENDOR, vendorRef: input.kycSessionId || null, data };
  }

  const raw = res.data?.data;
  if (!raw || raw.code === undefined || raw.code === null) throw badReply('no result code');
  const d = { ...raw, code: String(raw.code) };
  const ref = res.data.transaction_id || d.transaction_id || res.data.request_id || null;
  return { ok: true, vendor: VENDOR, vendorRef: ref, data: spec.read(d, input, ref, cfg) };
}

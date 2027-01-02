/**
 * Real/fake switch for each KYC service, and the check for missing settings.
 *
 * VENDOR_MODE_PAN, _GST, _BANK, _BUSINESS, _DIGILOCKER, _AADHAAR, _FACE, _LIVENESS, _LOCATION and _AGREEMENT are each 'fake' or 'real'.
 * Empty means "use VENDOR_MODE". Only _AGREEMENT is different: empty means "the same as DigiLocker", so an owner
 * with a real Aadhaar never signs in practice mode just because the line is missing. Services not listed here still follow VENDOR_MODE (OTP follows OTP_MODE).
 */
import { env } from '../config/env.js';

const SERVICE_GROUP = {
  'pan.verify': 'PAN',
  'gst.verify': 'GST',
  'bank.verify': 'BANK',
  'business.verify': 'BUSINESS',
  'digilocker.start': 'DIGILOCKER',
  'digilocker.status': 'DIGILOCKER',
  'aadhaar.otp': 'AADHAAR',
  'aadhaar.verify': 'AADHAAR',
  'face.match': 'FACE',
  'liveness.check': 'LIVENESS',
  'geo.reverse': 'LOCATION',
  // The shop's own agreement. The loan documents still use esign.*, which follow VENDOR_MODE
  'agreement.start': 'AGREEMENT',
  'agreement.status': 'AGREEMENT',
  'agreement.download': 'AGREEMENT',
};

export const KYC_GROUPS = [...new Set(Object.values(SERVICE_GROUP))];

/** Settings each real Gridlines service needs. Aadhaar OTP is absent: Gridlines does not offer it. */
const GRIDLINES_REQUIRED = {
  'pan.verify': ['GRIDLINES_API_KEY', 'GRIDLINES_PAN_PATH'],
  'gst.verify': ['GRIDLINES_API_KEY', 'GRIDLINES_GST_PATH'],
  // Its paths are checked per document in the adapter
  'business.verify': ['GRIDLINES_API_KEY'],
  'bank.verify': ['GRIDLINES_API_KEY', 'GRIDLINES_BANK_PATH'],
  'digilocker.start': ['GRIDLINES_API_KEY', 'GRIDLINES_DIGILOCKER_PATH', 'GRIDLINES_DIGILOCKER_AADHAAR_PATH'],
  'digilocker.status': ['GRIDLINES_API_KEY', 'GRIDLINES_DIGILOCKER_PATH', 'GRIDLINES_DIGILOCKER_AADHAAR_PATH'],
  'face.match': ['GRIDLINES_API_KEY', 'GRIDLINES_FACE_PATH'],
  'liveness.check': ['GRIDLINES_API_KEY', 'GRIDLINES_LIVENESS_PATH'],
  'geo.reverse': ['GRIDLINES_API_KEY', 'GRIDLINES_LOCATION_PATH'],
};

export function isKycService(service) {
  return Object.hasOwn(SERVICE_GROUP, service);
}

export function getServiceMode(service, cfg = env) {
  let own = isKycService(service) ? cfg[`VENDOR_MODE_${SERVICE_GROUP[service]}`] : '';
  if (!own && SERVICE_GROUP[service] === 'AGREEMENT') own = cfg.VENDOR_MODE_DIGILOCKER;
  return (own || cfg.VENDOR_MODE) === 'real' ? 'real' : 'fake';
}

const CHOICE_GROUPS = ['PAN', 'GST', 'FACE', 'LIVENESS'];

/** The one vendor set for this check in real mode (PAN_VENDOR, GST_VENDOR, FACE_VENDOR, LIVENESS_VENDOR), or null for the normal order. */
export function getChosenVendor(service, cfg = env) {
  const group = SERVICE_GROUP[service];
  if (!CHOICE_GROUPS.includes(group) || getServiceMode(service, cfg) !== 'real') return null;
  return cfg[`${group}_VENDOR`] || null;
}

/**
 * What stops this vendor from doing this KYC service for real: setting names, or a short reason.
 * An empty list means it is ready. Services outside this file always return an empty list.
 */
export function getMissingConfig(vendor, service, cfg = env) {
  if (!isKycService(service)) return [];
  if (vendor === 'gridlines' && GRIDLINES_REQUIRED[service]) {
    return GRIDLINES_REQUIRED[service].filter((name) => !String(cfg[name] || '').trim());
  }
  if (vendor === 'digio' && (service.startsWith('digilocker.') || service.startsWith('agreement.') || service === 'business.verify' || service === 'bank.verify' || getChosenVendor(service, cfg) === 'digio')) {
    return ['DIGIO_BASE_URL', 'DIGIO_CLIENT_ID', 'DIGIO_CLIENT_SECRET'].filter((name) => !String(cfg[name] || '').trim());
  }
  // Digio does PAN, GST, face match and liveness only when chosen in the settings. Aadhaar OTP and the map address are not mapped.
  return [`${vendor} is not ready for real ${service}`];
}

/** Modes for the health check, for example { pan: 'real', gst: 'fake' }. No setting names or values. */
export function getKycModes(cfg = env) {
  return Object.fromEntries(
    Object.entries(SERVICE_GROUP).map(([service, group]) => [group.toLowerCase(), getServiceMode(service, cfg)]),
  );
}

import { callSmartflo } from './smartflo.adapter.js';
import { callGridlines } from './gridlines.adapter.js';
import { callDigio } from './digio.adapter.js';
import { callCersai } from './cersai.adapter.js';
import { callCrif } from './crif.adapter.js';
import { callCibil } from './cibil.adapter.js';
import { callRocketpay } from './rocketpay.adapter.js';

export const ADAPTERS = {
  smartflo: callSmartflo,
  gridlines: callGridlines,
  digio: callDigio,
  cersai: callCersai,
  crif: callCrif,
  cibil: callCibil,
  rocketpay: callRocketpay,
};

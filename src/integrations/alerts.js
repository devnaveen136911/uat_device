import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

let customAlertHook = null;

/** Allows tests or ops hooks to intercept circuit-open alerts. */
export function setAlertHook(fn) {
  customAlertHook = fn || null;
}

/**
 * Alert hook fired when a (vendor, service) circuit opens.
 * Logs a structured warning immediately; optional SMTP delivery can be wired
 * when SMTP_HOST / ALERT_EMAIL_TO are configured.
 */
export async function alertCircuitOpen({ service, vendor, failCount, lastError }) {
  const payload = {
    event: 'VENDOR_CIRCUIT_OPEN',
    service,
    vendor,
    failCount,
    lastError: lastError ? String(lastError).slice(0, 200) : null,
    at: new Date().toISOString(),
  };

  logger.warn({ msg: 'Vendor circuit opened', ...payload });

  if (customAlertHook) {
    await Promise.resolve(customAlertHook(payload)).catch(() => {});
    return;
  }

  if (env.SMTP_HOST && env.ALERT_EMAIL_TO) {
    // Optional SMTP transport hook (add nodemailer when ops enables email alerts).
    logger.info({
      msg: 'SMTP alert configured for circuit open (hook placeholder)',
      service,
      vendor,
      smtpHost: env.SMTP_HOST,
    });
  }
}

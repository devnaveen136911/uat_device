import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

/**
 * Integration Gateway (full failover + opossum circuit breakers in Phase 11).
 * Phase 10 wires the `otp` service in fake mode without logging any secrets.
 */
export async function callVendor(service, payload, meta = {}) {
  if (service === 'otp' && env.VENDOR_MODE === 'fake') {
    logger.info({
      msg: 'OTP sent',
      service: 'otp',
      vendor: 'fake',
      channel: 'SMS',
      purpose: payload?.purpose,
      requestId: meta.requestId,
    });
    return {
      ok: true,
      data: {
        sent: true,
        channel: 'SMS',
        vendor: 'fake',
      },
    };
  }

  return {
    ok: false,
    code: 'NOT_IMPLEMENTED',
    message: `Integration gateway for "${service}" (mode: ${env.VENDOR_MODE}) will be implemented in Phase 11.`,
  };
}

import { env } from '../config/env.js';

/**
 * Integration Gateway placeholder (implemented fully in Phase 11).
 * Reads vendor_route, enforces opossum circuit breakers, logs to vendor_call_log.
 */
export async function callVendor(service, _payload, _meta = {}) {
  return {
    ok: false,
    code: 'NOT_IMPLEMENTED',
    message: `Integration gateway for "${service}" (mode: ${env.VENDOR_MODE}) will be implemented in Phase 11.`,
  };
}

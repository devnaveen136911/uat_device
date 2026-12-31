import { env } from '../config/env.js';

/**
 * The temporary phone-test link (Cloudflare quick tunnel) has a new address every time, so it cannot be listed in CORS_ORIGIN.
 * It is accepted only on the developer laptop, and only when the request itself came through that same address.
 */
export function isPhoneTestOrigin(origin, host, cfg = env) {
  if (!cfg.relaxLimits || !host) return false;
  try {
    const url = new URL(String(origin));
    return url.protocol === 'https:' && url.host === String(host).toLowerCase() && /^[a-z0-9-]+\.trycloudflare\.com$/.test(url.host);
  } catch {
    return false;
  }
}

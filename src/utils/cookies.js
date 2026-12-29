import { env } from '../config/env.js';

export const REFRESH_COOKIE_NAME = 'ndp_refresh';

/** Parses the Cookie request header safely without extra dependencies. */
export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function getRefreshCookie(req) {
  const cookies = parseCookies(req.get('Cookie'));
  return cookies[REFRESH_COOKIE_NAME] || null;
}

function refreshCookieOptions() {
  return {
    httpOnly: true,
    sameSite: env.isProd ? 'strict' : 'lax',
    secure: env.isProd,
    path: '/api/v1/auth',
    maxAge: env.JWT_REFRESH_EXPIRES_DAYS * 24 * 60 * 60 * 1000,
  };
}

export function setRefreshCookie(res, token) {
  res.cookie(REFRESH_COOKIE_NAME, token, refreshCookieOptions());
}

export function clearRefreshCookie(res) {
  const { maxAge: _maxAge, ...opts } = refreshCookieOptions();
  res.clearCookie(REFRESH_COOKIE_NAME, opts);
}

import { ERROR_CLASS, VendorError, classifyHttpStatus } from './errors.js';

/**
 * Shared HTTP client for all vendor adapters.
 * - Enforces AbortController timeout.
 * - Treats network/DNS/timeout/garbled-JSON/5xx/429 as TECHNICAL (retry + failover).
 * - Treats 400 as BUG (no retry, no failover) and 422/404 as BUSINESS.
 */
export async function vendorFetch(
  url,
  { method = 'POST', headers = {}, body, timeoutMs = 8000, vendor = 'unknown', fetchFn = fetch } = {},
) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchFn(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...headers,
      },
      body:
        body === undefined
          ? undefined
          : typeof body === 'string' || body instanceof FormData
            ? body
            : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    const timedOut = err?.name === 'AbortError' || err?.name === 'TimeoutError';
    throw new VendorError(
      timedOut ? `${vendor} request timed out` : `${vendor} unreachable: ${err?.message || 'network error'}`,
      {
        errorClass: ERROR_CLASS.TECHNICAL,
        code: timedOut ? 'VENDOR_TIMEOUT' : 'VENDOR_UNREACHABLE',
        vendor,
        retryable: true,
      },
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let parsed = null;
  let garbled = false;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      garbled = true;
    }
  }

  if (!res.ok) {
    const errorClass = classifyHttpStatus(res.status);
    const msg =
      parsed?.description ||
      parsed?.error?.message ||
      parsed?.message ||
      parsed?.error ||
      `HTTP ${res.status}`;
    throw new VendorError(`${vendor} ${res.status}: ${String(msg).slice(0, 200)}`, {
      errorClass,
      code:
        errorClass === ERROR_CLASS.BUG
          ? 'VALIDATION_ERROR'
          : errorClass === ERROR_CLASS.BUSINESS
            ? 'BUSINESS_REJECTED'
            : `VENDOR_HTTP_${res.status}`,
      httpStatus: res.status,
      vendor,
      retryable: errorClass === ERROR_CLASS.TECHNICAL,
      body: parsed,
    });
  }

  if (garbled) {
    throw new VendorError(`${vendor} returned garbled non-JSON response`, {
      errorClass: ERROR_CLASS.TECHNICAL,
      code: 'VENDOR_BAD_RESPONSE',
      httpStatus: res.status,
      vendor,
      retryable: true,
    });
  }

  return { status: res.status, data: parsed };
}

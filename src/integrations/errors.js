/**
 * Vendor error taxonomy per plan/VENDOR_FAILOVER_DESIGN.md §4.
 *   TECHNICAL -> retry once, then switch to backup vendor; counts for circuit breaker
 *   BUSINESS  -> never switch; return safe message to caller/policy
 *   BUG       -> never switch; log for developer
 */
export const ERROR_CLASS = Object.freeze({
  OK: 'OK',
  TECHNICAL: 'TECHNICAL',
  BUSINESS: 'BUSINESS',
  BUG: 'BUG',
  CONFIG_MISSING: 'CONFIG_MISSING', // call log only: vendor skipped because its settings are missing
});

export class VendorError extends Error {
  constructor(
    message,
    {
      errorClass = ERROR_CLASS.TECHNICAL,
      code = 'SERVICE_BUSY',
      status = 0,
      retryable = errorClass === ERROR_CLASS.TECHNICAL,
      vendor = null,
      httpStatus = null,
      body = null,
    } = {},
  ) {
    super(message);
    this.name = 'VendorError';
    this.errorClass = errorClass;
    this.code = code;
    this.status = status || httpStatus || 0;
    this.httpStatus = httpStatus || status || null;
    this.retryable = Boolean(retryable);
    this.vendor = vendor;
    this.body = body;
  }
}

/**
 * Classifies an HTTP status from an upstream vendor.
 * 408 / 429 / 5xx / 401 / 403 (vendor auth/config) -> TECHNICAL
 * 400 -> BUG (our request payload was malformed)
 * 404 / 422 -> BUSINESS (not found / business rejection)
 */
export function classifyHttpStatus(status) {
  if (status >= 500 || status === 408 || status === 429) return ERROR_CLASS.TECHNICAL;
  if (status === 401 || status === 403) return ERROR_CLASS.TECHNICAL;
  if (status === 400) return ERROR_CLASS.BUG;
  if (status === 404 || status === 422) return ERROR_CLASS.BUSINESS;
  return ERROR_CLASS.TECHNICAL;
}

export function getErrorClass(err) {
  if (err instanceof VendorError) return err.errorClass;
  if (err?.name === 'VendorError' && Object.values(ERROR_CLASS).includes(err?.errorClass)) {
    return err.errorClass;
  }
  return ERROR_CLASS.TECHNICAL;
}

export function isTechnicalError(err) {
  return getErrorClass(err) === ERROR_CLASS.TECHNICAL;
}

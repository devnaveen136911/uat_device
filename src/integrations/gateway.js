/**
 * Integration Gateway with per-(vendor, service) opossum circuit breakers,
 * DB-backed routing (cached 30 s), DB-mirrored health state, call logging,
 * and automatic failover on TECHNICAL errors only.
 *
 * Design: plan/VENDOR_FAILOVER_DESIGN.md
 */
import CircuitBreaker from 'opossum';
import { logger } from '../config/logger.js';
import { ADAPTERS } from './adapters/index.js';
import { alertCircuitOpen } from './alerts.js';
import { ERROR_CLASS, getErrorClass } from './errors.js';
import { getChosenVendor, getMissingConfig, getServiceMode } from './modes.js';
import {
  getRoutesForService,
  readVendorHealth,
  writeVendorCallLog,
  writeVendorHealth,
} from './routeStore.js';

const RESET_TIMEOUT_MS = 60_000; // half-open after 60 s
const CONSECUTIVE_FAIL_THRESHOLD = 5;
const RETRY_BACKOFF_MS = 100;

// A bank check can send a small amount to the account and is slow. Wait longer and never repeat it by itself.
const SINGLE_ATTEMPT_TIMEOUT_MS = { 'bank.verify': 20_000 };

const breakers = new Map(); // key `${vendor}:${service}` -> { breaker, consecutiveFails, lastError, openedAtMs }

let deps = {
  adapters: ADAPTERS,
  getRoutesForService,
  readVendorHealth,
  writeVendorHealth,
  writeVendorCallLog,
  alertCircuitOpen,
  backoffMs: RETRY_BACKOFF_MS,
  resetTimeoutMs: RESET_TIMEOUT_MS,
  consecutiveFailThreshold: CONSECUTIVE_FAIL_THRESHOLD,
};

/** Allows tests to inject fake adapters/route stores without touching MSSQL. */
export function setGatewayDeps(overrides = {}) {
  deps = { ...deps, ...overrides };
}

export function resetGateway() {
  for (const entry of breakers.values()) {
    entry.breaker.removeAllListeners();
    entry.breaker.shutdown();
  }
  breakers.clear();
  deps = {
    adapters: ADAPTERS,
    getRoutesForService,
    readVendorHealth,
    writeVendorHealth,
    writeVendorCallLog,
    alertCircuitOpen,
    backoffMs: RETRY_BACKOFF_MS,
    resetTimeoutMs: RESET_TIMEOUT_MS,
    consecutiveFailThreshold: CONSECUTIVE_FAIL_THRESHOLD,
  };
}

export function getCircuitSnapshot() {
  const out = {};
  for (const [key, entry] of breakers.entries()) {
    out[key] = {
      state: entry.breaker.opened ? 'OPEN' : entry.breaker.halfOpen ? 'HALF_OPEN' : 'CLOSED',
      consecutiveFails: entry.consecutiveFails,
      lastError: entry.lastError,
      openedAtMs: entry.openedAtMs,
    };
  }
  return out;
}

function sleep(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function getOrCreateBreaker(service, vendor, timeoutMs) {
  const key = `${vendor}:${service}`;
  const existing = breakers.get(key);
  if (existing) return existing;

  const entry = {
    consecutiveFails: 0,
    lastError: null,
    openedAtMs: null,
    breaker: null,
  };

  const runner = async (fn) => fn();
  const breaker = new CircuitBreaker(runner, {
    timeout: Math.max(timeoutMs + 500, 1000),
    volumeThreshold: 20,
    errorThresholdPercentage: 50,
    resetTimeout: deps.resetTimeoutMs,
    // Do NOT count BUSINESS or BUG errors toward opening the circuit breaker
    errorFilter: (err) => getErrorClass(err) !== ERROR_CLASS.TECHNICAL,
  });

  breaker.on('open', () => {
    entry.openedAtMs = Date.now();
    deps.writeVendorHealth({
      service,
      vendor,
      state: 'OPEN',
      failCount: entry.consecutiveFails,
      lastError: entry.lastError,
    });
    deps.alertCircuitOpen({
      service,
      vendor,
      failCount: entry.consecutiveFails,
      lastError: entry.lastError,
    });
  });

  breaker.on('halfOpen', () => {
    deps.writeVendorHealth({
      service,
      vendor,
      state: 'HALF_OPEN',
      failCount: entry.consecutiveFails,
      lastError: entry.lastError,
    });
  });

  breaker.on('close', () => {
    entry.consecutiveFails = 0;
    entry.lastError = null;
    entry.openedAtMs = null;
    deps.writeVendorHealth({
      service,
      vendor,
      state: 'CLOSED',
      failCount: 0,
      lastError: null,
    });
  });

  entry.breaker = breaker;
  breakers.set(key, entry);
  return entry;
}

function serviceBusyResponse() {
  return {
    ok: false,
    status: 503,
    code: 'SERVICE_BUSY',
    errorClass: ERROR_CLASS.TECHNICAL,
    message: 'Service is busy right now. Your progress is saved — please try again.',
  };
}

/**
 * Call an external service through the integration gateway.
 * Signature stays backward compatible with Phase 10: callVendor(service, payload, meta).
 *
 * @param {string} service
 * @param {object} payload
 * @param {object} [meta]  { requestId, applicationId, idempotencyKey, preferChannel, previousChannel, fetchFn, envConfig }
 */
export async function callVendor(service, payload, meta = {}) {
  // meta.vendor: a started session must be finished with the same vendor, or one vendor was chosen in the settings
  const allRoutes = await deps.getRoutesForService(service);
  const only = meta.vendor || getChosenVendor(service, meta.envConfig);
  const routes = only ? allRoutes?.filter((r) => r.vendor === only) : allRoutes;
  if (!routes || routes.length === 0) {
    logger.warn({ msg: 'No enabled vendor routes for service', service, requestId: meta.requestId });
    return serviceBusyResponse();
  }

  const mode = getServiceMode(service, meta.envConfig);
  let attemptedAny = false;
  let notConfigured = 0;

  for (const route of routes) {
    const vendor = route.vendor;
    const adapter = deps.adapters[vendor];
    if (!adapter) {
      logger.warn({ msg: 'Adapter missing for vendor', service, vendor });
      continue;
    }

    // Real mode without the needed settings: skip this vendor. Never fall back to a fake pass.
    const missing = mode === 'real' ? getMissingConfig(vendor, service, meta.envConfig) : [];
    if (missing.length > 0) {
      notConfigured += 1;
      logger.warn({ msg: 'Vendor not configured for real mode, skipping', service, vendor, missing, requestId: meta.requestId });
      await deps.writeVendorCallLog({
        requestId: meta.requestId,
        applicationId: meta.applicationId,
        service,
        vendor,
        durationMs: 0,
        resultClass: ERROR_CLASS.CONFIG_MISSING,
      });
      continue;
    }

    const singleAttemptMs = SINGLE_ATTEMPT_TIMEOUT_MS[service];
    const timeoutMs = Math.max(Number(route.timeout_ms || 8000), singleAttemptMs || 0);
    const maxRetries = singleAttemptMs ? 0 : Math.max(0, Number(route.max_retries ?? 1));
    const entry = getOrCreateBreaker(service, vendor, timeoutMs);

    // Sync cross-server OPEN state from vendor_health
    const remote = await deps.readVendorHealth(service, vendor);
    const remoteOpen =
      remote &&
      remote.state === 'OPEN' &&
      remote.opened_at &&
      Date.now() - new Date(remote.opened_at).getTime() < deps.resetTimeoutMs;

    if (entry.breaker.opened || remoteOpen) {
      logger.info({ msg: 'Skipping vendor with open circuit', service, vendor, requestId: meta.requestId });
      continue;
    }

    attemptedAny = true;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const started = Date.now();
      try {
        const result = await entry.breaker.fire(() =>
          adapter(service, payload, { ...meta, timeoutMs }),
        );
        const durationMs = Date.now() - started;

        entry.consecutiveFails = 0;
        entry.lastError = null;
        await deps.writeVendorCallLog({
          requestId: meta.requestId,
          applicationId: meta.applicationId,
          service,
          vendor,
          durationMs,
          httpStatus: 200,
          resultClass: ERROR_CLASS.OK,
        });

        return {
          ok: true,
          mode,
          vendor: result.vendor || vendor,
          vendorRef: result.vendorRef || null,
          data: result.data,
        };
      } catch (err) {
        const durationMs = Date.now() - started;
        const isBreakerOpen = err?.code === 'EOPENBREAKER';
        const errorClass = getErrorClass(err);
        const httpStatus = err?.httpStatus ?? null;

        await deps.writeVendorCallLog({
          requestId: meta.requestId,
          applicationId: meta.applicationId,
          service,
          vendor,
          durationMs,
          httpStatus,
          resultClass: isBreakerOpen ? ERROR_CLASS.TECHNICAL : errorClass,
        });

        if (errorClass === ERROR_CLASS.BUSINESS) {
          // Business result: never retry, never switch, never trip circuit
          return {
            ok: false,
            status: httpStatus || 422,
            code: err.code || 'BUSINESS_REJECTED',
            errorClass: ERROR_CLASS.BUSINESS,
            message: err.message || 'Verification failed.',
          };
        }

        if (errorClass === ERROR_CLASS.BUG) {
          // Our bug: never retry, never switch, never trip circuit
          logger.error({
            msg: 'Vendor call failed due to BUG / bad request',
            service,
            vendor,
            code: err.code,
            httpStatus,
            requestId: meta.requestId,
          });
          return {
            ok: false,
            status: 500,
            code: 'INTERNAL_ERROR',
            errorClass: ERROR_CLASS.BUG,
            message: 'Something went wrong while processing your request.',
          };
        }

        // TECHNICAL error
        entry.consecutiveFails += 1;
        entry.lastError = err?.message || 'technical error';
        // Our own text: says which part of the reply was missing, with field names but never values
        if (err?.code === 'VENDOR_BAD_RESPONSE') {
          logger.warn({ msg: 'Vendor reply not understood', service, vendor, detail: err.message, requestId: meta.requestId });
        }

        if (!entry.breaker.opened && entry.consecutiveFails >= deps.consecutiveFailThreshold) {
          entry.breaker.open();
        }

        // If circuit just opened or error is non-retryable, move immediately to next vendor
        if (entry.breaker.opened || isBreakerOpen || err?.retryable === false) {
          break;
        }

        if (attempt < maxRetries) {
          await sleep(deps.backoffMs * (attempt + 1));
          continue;
        }
      }
    }
  }

  if (!attemptedAny && notConfigured > 0) {
    // The app shows the normal "service is busy" screen; the reason is for our own logs and tests.
    return { ...serviceBusyResponse(), reason: 'CONFIG_MISSING' };
  }
  if (!attemptedAny) {
    logger.warn({ msg: 'All vendor circuits open for service', service, requestId: meta.requestId });
  }
  return serviceBusyResponse();
}

/** Alias matching Phase 11 spec wording: gateway.call(service, payload, meta). */
export const call = callVendor;

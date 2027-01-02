import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { query, sql } from '../db/pool.js';

/** Default routing table mirroring plan/VENDOR_FAILOVER_DESIGN.md §2 & 003_vendor_routes.sql. */
export const DEFAULT_ROUTES = [
  { service: 'otp', vendor: 'smartflo', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'ckyc.search', vendor: 'cersai', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'ckyc.download', vendor: 'cersai', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'digilocker.start', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'digilocker.start', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'digilocker.status', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'digilocker.status', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'pan.verify', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'pan.verify', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'gst.verify', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'gst.verify', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'aadhaar.otp', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'aadhaar.otp', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'aadhaar.verify', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'aadhaar.verify', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'business.verify', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 15000, max_retries: 0 },
  { service: 'business.verify', vendor: 'gridlines', priority: 2, enabled: true, timeout_ms: 15000, max_retries: 0 },
  { service: 'bank.verify', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'bank.verify', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 20000, max_retries: 0 },
  { service: 'geo.reverse', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 5000, max_retries: 0 },
  { service: 'face.match', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 10000, max_retries: 1 },
  { service: 'face.match', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 20000, max_retries: 0 },
  { service: 'liveness.check', vendor: 'gridlines', priority: 1, enabled: true, timeout_ms: 10000, max_retries: 1 },
  { service: 'liveness.check', vendor: 'digio', priority: 2, enabled: true, timeout_ms: 20000, max_retries: 0 },
  { service: 'credit.pull', vendor: 'crif', priority: 1, enabled: true, timeout_ms: 10000, max_retries: 1 },
  { service: 'credit.pull', vendor: 'cibil', priority: 2, enabled: true, timeout_ms: 10000, max_retries: 1 },
  { service: 'esign.start', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'esign.verify', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'esign.status', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'agreement.start', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 20000, max_retries: 0 },
  { service: 'agreement.status', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'agreement.download', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 20000, max_retries: 1 },
  { service: 'mandate.initiate', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'mandate.status', vendor: 'digio', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'lock.register', vendor: 'rocketpay', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
  { service: 'lock.status', vendor: 'rocketpay', priority: 1, enabled: true, timeout_ms: 8000, max_retries: 1 },
];

let routeCache = { loadedAt: 0, rows: null };

export function clearRouteCache() {
  routeCache = { loadedAt: 0, rows: null };
}

function hasDb() {
  return !env.isTest && Boolean(env.DB_USER && env.DB_PASSWORD);
}

/** A service or vendor missing from the table (new code, migration not run yet) uses its default route. A disabled row stays disabled. */
export function withDefaultRoutes(rows) {
  const known = new Set(rows.map((r) => `${r.service}:${r.vendor}`));
  return [...rows, ...DEFAULT_ROUTES.filter((r) => !known.has(`${r.service}:${r.vendor}`))];
}

/** Loads enabled vendor routes for a service, cached for VENDOR_ROUTE_CACHE_MS (default 30 s). */
export async function getRoutesForService(service) {
  const now = Date.now();
  if (!routeCache.rows || now - routeCache.loadedAt > env.VENDOR_ROUTE_CACHE_MS) {
    if (hasDb()) {
      try {
        const res = await query(
          `SELECT service, vendor, priority, enabled, timeout_ms, max_retries
           FROM dbo.vendor_route
           ORDER BY service ASC, priority ASC`,
        );
        routeCache = {
          loadedAt: now,
          rows: res.recordset.length ? res.recordset : DEFAULT_ROUTES,
        };
      } catch (err) {
        logger.warn({ msg: 'Failed to load vendor_route from DB, using defaults', errMessage: err?.message });
        routeCache = { loadedAt: now, rows: DEFAULT_ROUTES };
      }
    } else {
      routeCache = { loadedAt: now, rows: DEFAULT_ROUTES };
    }
  }

  return withDefaultRoutes(routeCache.rows)
    .filter((r) => r.service === service && Boolean(r.enabled))
    .sort((a, b) => Number(a.priority) - Number(b.priority));
}

export async function readVendorHealth(service, vendor) {
  if (!hasDb()) return null;
  try {
    const res = await query(
      `SELECT state, opened_at, fail_count, last_error
       FROM dbo.vendor_health
       WHERE service = @service AND vendor = @vendor`,
      {
        service: [sql.VarChar(40), service],
        vendor: [sql.VarChar(40), vendor],
      },
    );
    return res.recordset[0] || null;
  } catch {
    return null;
  }
}

export async function writeVendorHealth({ service, vendor, state, failCount = 0, lastError = null }) {
  if (!hasDb()) return;
  try {
    await query(
      `MERGE dbo.vendor_health AS target
       USING (SELECT @service AS service, @vendor AS vendor) AS src
         ON target.service = src.service AND target.vendor = src.vendor
       WHEN MATCHED THEN
         UPDATE SET
           state = @state,
           opened_at = CASE WHEN @state = 'OPEN' THEN COALESCE(target.opened_at, SYSUTCDATETIME()) ELSE NULL END,
           fail_count = @failCount,
           last_error = @lastError,
           updated_at = SYSUTCDATETIME()
       WHEN NOT MATCHED THEN
         INSERT (service, vendor, state, opened_at, fail_count, last_error)
         VALUES (@service, @vendor, @state, CASE WHEN @state = 'OPEN' THEN SYSUTCDATETIME() ELSE NULL END, @failCount, @lastError);`,
      {
        service: [sql.VarChar(40), service],
        vendor: [sql.VarChar(40), vendor],
        state: [sql.VarChar(16), state],
        failCount: [sql.Int, failCount],
        lastError: [sql.NVarChar(400), lastError ? String(lastError).slice(0, 400) : null],
      },
    );
  } catch (err) {
    logger.warn({ msg: 'Failed to mirror vendor_health', service, vendor, errMessage: err?.message });
  }
}

export async function writeVendorCallLog({
  requestId = null,
  applicationId = null,
  service,
  vendor,
  durationMs,
  httpStatus = null,
  resultClass,
  costPaise = null,
}) {
  if (!hasDb()) return;
  try {
    await query(
      `INSERT INTO dbo.vendor_call_log
         (request_id, application_id, service, vendor, duration_ms, http_status, result_class, cost_paise)
       VALUES
         (@requestId, @applicationId, @service, @vendor, @durationMs, @httpStatus, @resultClass, @costPaise)`,
      {
        requestId: [sql.VarChar(64), requestId ? String(requestId).slice(0, 64) : null],
        applicationId: [sql.VarChar(64), applicationId ? String(applicationId).slice(0, 64) : null],
        service: [sql.VarChar(40), String(service).slice(0, 40)],
        vendor: [sql.VarChar(40), String(vendor).slice(0, 40)],
        durationMs: [sql.Int, Math.max(0, Math.round(durationMs))],
        httpStatus: [sql.Int, httpStatus != null ? Number(httpStatus) : null],
        resultClass: [sql.VarChar(20), resultClass],
        costPaise: [sql.Int, costPaise != null ? Number(costPaise) : null],
      },
    );
  } catch (err) {
    logger.warn({ msg: 'Failed to write vendor_call_log', service, vendor, errMessage: err?.message });
  }
}

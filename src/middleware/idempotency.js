import { query, sql } from '../db/pool.js';
import { stableRequestHash } from '../utils/crypto.js';
import { sendFail } from '../utils/envelope.js';
import { env } from '../config/env.js';

const TTL_HOURS = 24;
const memCache = new Map();

function memLookup(key) {
  const hit = memCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAtMs) {
    memCache.delete(key);
    return null;
  }
  return hit;
}

function memSave(key, record) {
  memCache.set(key, {
    ...record,
    expiresAtMs: Date.now() + TTL_HOURS * 60 * 60 * 1000,
  });
}

export function clearMemoryIdempotency() {
  memCache.clear();
}

/**
 * 24-hour Idempotency-Key middleware for mutating / paid-vendor POSTs.
 * - Uses MSSQL dbo.idempotency_key when DB is configured.
 * - Falls back to in-memory cache during unit tests or when DB creds are empty.
 */
export function idempotency({ required = false, useMemoryOnly = false } = {}) {
  return async (req, res, next) => {
    if (req.method !== 'POST') return next();
    const key = req.get('Idempotency-Key')?.trim();

    if (!key) {
      if (required) {
        return sendFail(res, 400, 'VALIDATION_ERROR', 'Idempotency-Key header is required.', req);
      }
      return next();
    }
    if (key.length > 100) {
      return sendFail(res, 400, 'VALIDATION_ERROR', 'Idempotency-Key is too long.', req);
    }

    const requestHash = stableRequestHash(req.body);
    const useDb = !useMemoryOnly && !env.isTest && Boolean(env.DB_USER && env.DB_PASSWORD);

    try {
      const existing = useDb
        ? await query(
            `SELECT request_hash, status_code, response_json
             FROM dbo.idempotency_key
             WHERE idem_key = @key AND expires_at > SYSUTCDATETIME()`,
            { key: [sql.VarChar(100), key] },
          ).then((r) => r.recordset[0] || null)
        : memLookup(key);

      if (existing) {
        const storedHash = existing.request_hash ?? existing.requestHash;
        if (storedHash !== requestHash) {
          return sendFail(
            res,
            409,
            'STEP_NOT_ALLOWED',
            'Idempotency-Key was already used with a different request body.',
            req,
          );
        }
        const statusCode = existing.status_code ?? existing.statusCode;
        const body = existing.response_json ? JSON.parse(existing.response_json) : existing.body;
        res.setHeader('X-Idempotent-Replay', 'true');
        return res.status(statusCode).json(body);
      }
    } catch {
      // Do not fail request on idempotency cache read error during startup
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      const statusCode = res.statusCode;
      if (statusCode < 500) {
        if (useDb) {
          query(
            `INSERT INTO dbo.idempotency_key (idem_key, method, path, request_hash, status_code, response_json, expires_at)
             VALUES (@key, @method, @path, @hash, @status, @json, DATEADD(HOUR, @hours, SYSUTCDATETIME()))`,
            {
              key: [sql.VarChar(100), key],
              method: [sql.VarChar(10), req.method],
              path: [sql.VarChar(200), req.originalUrl.slice(0, 200)],
              hash: [sql.Char(64), requestHash],
              status: [sql.Int, statusCode],
              json: [sql.NVarChar(sql.MAX), JSON.stringify(body)],
              hours: [sql.Int, TTL_HOURS],
            },
          ).catch(() => {});
        } else {
          memSave(key, {
            method: req.method,
            path: req.originalUrl,
            requestHash,
            statusCode,
            body,
          });
        }
      }
      return originalJson(body);
    };

    return next();
  };
}

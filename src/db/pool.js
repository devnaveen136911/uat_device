import sql from 'mssql';
import { env } from '../config/env.js';

function buildConfig(databaseOverride) {
  return {
    server: env.DB_SERVER,
    database: databaseOverride || env.DB_NAME,
    user: env.DB_USER || undefined,
    password: env.DB_PASSWORD || undefined,
    options: {
      encrypt: env.DB_ENCRYPT,
      trustServerCertificate: env.DB_TRUST_CERT,
      ...(env.DB_INSTANCE ? { instanceName: env.DB_INSTANCE } : {}),
    },
    ...(env.DB_INSTANCE ? {} : { port: env.DB_PORT }),
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
  };
}

let poolPromise = null;

/** Shared connection pool for DeviceFinance. All queries MUST use parameterized inputs. */
export function getPool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(buildConfig()).connect().catch((err) => {
      poolPromise = null;
      throw err;
    });
  }
  return poolPromise;
}

/** Parameterized query helper: bind inputs safely via { name: value } or { name: [sqlType, value] }. */
export async function query(text, params = {}, tx = null) {
  const runner = tx ? new sql.Request(tx) : (await getPool()).request();
  for (const [key, val] of Object.entries(params)) {
    if (Array.isArray(val) && val.length === 2) {
      runner.input(key, val[0], val[1]);
    } else {
      runner.input(key, val);
    }
  }
  return runner.query(text);
}

/** Runs fn(tx) inside a SQL transaction; commits on resolve, rolls back on reject. */
export async function withTransaction(fn) {
  const pool = await getPool();
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  }
}

export async function pingDb() {
  if (!env.DB_USER || !env.DB_PASSWORD) {
    return false;
  }
  try {
    await query('SELECT 1 AS ok');
    return true;
  } catch {
    return false;
  }
}

export { sql, buildConfig };

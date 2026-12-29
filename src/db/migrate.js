/**
 * Tracked SQL migration runner for DeviceFinance (MSSQL).
 *
 * - Creates dbo.schema_migrations (file_name, checksum, applied_at) if missing.
 * - Normalizes line endings (\r\n -> \n) before SHA-256 checksum so git CRLF/LF never drifts.
 * - Aborts with a clear error if any already-applied migration's checksum changed.
 * - Runs only unrecorded .sql scripts in sorted order, each inside a SQL transaction
 *   (skipping standalone CREATE DATABASE / USE <db> batches because the runner connects
 *   directly to env.DB_NAME).
 * - Use `--baseline` (optionally `--baseline=001_core.sql,002_seed.sql`) to mark existing
 *   scripts as already applied without re-running them.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfig, sql } from './pool.js';
import { env } from '../config/env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.resolve(__dirname, '../../../database/device-finance');

function normalizeSql(raw) {
  return String(raw || '').replace(/\r\n/g, '\n');
}

function checksumOf(raw) {
  return crypto.createHash('sha256').update(normalizeSql(raw), 'utf8').digest('hex');
}

function splitGoBatches(sqlText) {
  return normalizeSql(sqlText)
    .split(/^\s*GO\s*$/gim)
    .map((b) => b.trim())
    .filter(Boolean);
}

/**
 * Strips leading comment blocks so we can detect standalone USE <db> or
 * IF DB_ID(...) CREATE DATABASE batches that must not run inside a transaction
 * or redirect a test DB (e.g. DeviceFinance_MigTest) back to DeviceFinance.
 */
function shouldSkipBatch(batch) {
  const withoutComments = batch
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*--.*$/gm, '')
    .trim();
  if (!withoutComments) return true;
  if (/^USE\s+\[?\w+\]?\s*;?$/i.test(withoutComments)) return true;
  if (/CREATE\s+DATABASE\s+/i.test(withoutComments) && !/CREATE\s+TABLE/i.test(withoutComments)) {
    return true;
  }
  return false;
}

function parseBaselineArg(argv) {
  const arg = argv.find((a) => a === '--baseline' || a.startsWith('--baseline='));
  if (!arg) return null;
  if (arg === '--baseline') return 'ALL';
  const list = arg
    .slice('--baseline='.length)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return new Set(list);
}

async function ensureMigrationsTable(pool) {
  await pool.request().batch(`
    IF OBJECT_ID('dbo.schema_migrations', 'U') IS NULL
    CREATE TABLE dbo.schema_migrations (
      file_name  VARCHAR(200) NOT NULL PRIMARY KEY,
      checksum   CHAR(64)     NOT NULL,
      applied_at DATETIME2    NOT NULL DEFAULT SYSUTCDATETIME()
    );
  `);
}

async function run() {
  if (!env.DB_USER || !env.DB_PASSWORD) {
    console.error('Set DB_USER and DB_PASSWORD in server/.env before running db:migrate.');
    process.exit(1);
  }

  const baselineFilter = parseBaselineArg(process.argv.slice(2));

  // 1. Ensure target database exists (connect to master first)
  const masterPool = await new sql.ConnectionPool(buildConfig('master')).connect();
  try {
    await masterPool
      .request()
      .input('dbName', sql.NVarChar(128), env.DB_NAME)
      .query(`IF DB_ID(@dbName) IS NULL EXEC('CREATE DATABASE [' + @dbName + ']')`);
    console.log(`Database ensured: ${env.DB_NAME}`);
  } finally {
    await masterPool.close();
  }

  const files = (await fs.readdir(SQL_DIR))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const pool = await new sql.ConnectionPool(buildConfig(env.DB_NAME)).connect();
  try {
    await ensureMigrationsTable(pool);

    const appliedRes = await pool
      .request()
      .query('SELECT file_name, checksum FROM dbo.schema_migrations ORDER BY file_name ASC');
    const applied = new Map(appliedRes.recordset.map((r) => [r.file_name, String(r.checksum).trim()]));

    // 2. Verify checksums of every previously applied migration first
    for (const file of files) {
      if (!applied.has(file)) continue;
      const raw = await fs.readFile(path.join(SQL_DIR, file), 'utf8');
      const currentSum = checksumOf(raw);
      const storedSum = applied.get(file);
      if (currentSum !== storedSum) {
        throw new Error(
          `Migration checksum mismatch for "${file}" (stored: ${storedSum.slice(0, 12)}..., disk: ${currentSum.slice(0, 12)}...). Never edit an applied migration — add a new numbered .sql file instead.`,
        );
      }
    }

    // 3. Apply or baseline unrecorded scripts in order
    const pending = files.filter((f) => !applied.has(f));
    if (pending.length === 0) {
      console.log('Nothing to apply — database schema is up to date.');
      return;
    }

    for (const file of pending) {
      const full = path.join(SQL_DIR, file);
      const raw = await fs.readFile(full, 'utf8');
      const sum = checksumOf(raw);

      if (baselineFilter) {
        if (baselineFilter !== 'ALL' && !baselineFilter.has(file)) continue;
        await pool
          .request()
          .input('fileName', sql.VarChar(200), file)
          .input('checksum', sql.Char(64), sum)
          .query(
            `INSERT INTO dbo.schema_migrations (file_name, checksum) VALUES (@fileName, @checksum)`,
          );
        console.log(`Baselined (not re-run): ${file}`);
        continue;
      }

      const batches = splitGoBatches(raw).filter((b) => !shouldSkipBatch(b));
      console.log(`Applying ${file} (${batches.length} batches)...`);

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        for (const batch of batches) {
          await new sql.Request(tx).batch(batch);
        }
        await new sql.Request(tx)
          .input('fileName', sql.VarChar(200), file)
          .input('checksum', sql.Char(64), sum)
          .query(
            `INSERT INTO dbo.schema_migrations (file_name, checksum) VALUES (@fileName, @checksum)`,
          );
        await tx.commit();
        console.log(`Applied: ${file}`);
      } catch (err) {
        await tx.rollback().catch(() => {});
        throw new Error(`Failed while applying "${file}" (transaction rolled back): ${err.message}`);
      }
    }
  } finally {
    await pool.close();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});

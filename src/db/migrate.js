import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfig, sql } from './pool.js';
import { env } from '../config/env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.resolve(__dirname, '../../../database/device-finance');

function splitGoBatches(sqlText) {
  return sqlText
    .split(/^\s*GO\s*$/gim)
    .map((b) => b.trim())
    .filter(Boolean);
}

async function run() {
  if (!env.DB_USER || !env.DB_PASSWORD) {
    console.error('Set DB_USER and DB_PASSWORD in server/.env before running db:migrate.');
    process.exit(1);
  }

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

  // 2. Run numbered .sql scripts in order
  const files = (await fs.readdir(SQL_DIR))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const pool = await new sql.ConnectionPool(buildConfig(env.DB_NAME)).connect();
  try {
    for (const file of files) {
      const full = path.join(SQL_DIR, file);
      const raw = await fs.readFile(full, 'utf8');
      const batches = splitGoBatches(raw);
      console.log(`Running ${file} (${batches.length} batches)...`);
      for (const batch of batches) {
        await pool.request().batch(batch);
      }
      console.log(`Done: ${file}`);
    }
  } finally {
    await pool.close();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});

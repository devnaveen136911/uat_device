/**
 * Admin CLI to inspect or toggle a vendor route in dbo.vendor_route without a release.
 *
 * Usage:
 *   npm run vendor:route -- list
 *   npm run vendor:route -- disable gridlines pan.verify
 *   npm run vendor:route -- enable gridlines pan.verify
 */
import { env } from '../config/env.js';
import { getPool, query, sql } from '../db/pool.js';

async function main() {
  const [cmd, vendor, service] = process.argv.slice(2);
  if (!env.DB_USER || !env.DB_PASSWORD) {
    console.error('Set DB_USER and DB_PASSWORD in server/.env first.');
    process.exit(1);
  }

  if (!cmd || cmd === 'list') {
    const res = await query(
      `SELECT service, vendor, priority, enabled, timeout_ms, max_retries, updated_at
       FROM dbo.vendor_route
       ORDER BY service ASC, priority ASC`,
    );
    console.table(res.recordset);
  } else if ((cmd === 'enable' || cmd === 'disable') && vendor && service) {
    const enabled = cmd === 'enable' ? 1 : 0;
    const upd = await query(
      `UPDATE dbo.vendor_route
       SET enabled = @enabled, updated_at = SYSUTCDATETIME()
       WHERE vendor = @vendor AND service = @service`,
      {
        enabled: [sql.Bit, enabled],
        vendor: [sql.VarChar(40), vendor],
        service: [sql.VarChar(40), service],
      },
    );
    console.log(
      upd.rowsAffected?.[0]
        ? `Updated ${vendor} for ${service} -> enabled=${Boolean(enabled)} (running servers refresh within ${env.VENDOR_ROUTE_CACHE_MS / 1000}s)`
        : `No route found for vendor=${vendor}, service=${service}`,
    );
  } else {
    console.log('Usage: npm run vendor:route -- list | enable <vendor> <service> | disable <vendor> <service>');
    process.exitCode = 1;
  }

  const pool = await getPool();
  await pool.close();
}

main().catch((err) => {
  console.error('vendor:route failed:', err.message);
  process.exit(1);
});

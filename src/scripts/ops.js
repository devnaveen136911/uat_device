/**
 * Demo/UAT Namra HO Ops CLI (writes loan_event + notification via opsService).
 *
 * Usage:
 *   npm run ops -- tvr approve <fileNo>
 *   npm run ops -- tvr fail <fileNo> [reason]
 *   npm run ops -- payout <fileNo> [utr]
 *
 * Refuses to run when NODE_ENV=production unless --force is supplied.
 */
import { env } from '../config/env.js';
import { getPool } from '../db/pool.js';
import {
  assertOpsAllowed,
  opsApproveTvr,
  opsCompletePayout,
  opsFailTvr,
} from '../services/opsService.js';

async function main() {
  const rawArgs = process.argv.slice(2);
  const force = rawArgs.includes('--force');
  const args = rawArgs.filter((a) => a !== '--force');

  assertOpsAllowed({ isProd: env.isProd, force });

  if (!env.DB_USER || !env.DB_PASSWORD) {
    console.error('Set DB_USER and DB_PASSWORD in server/.env first.');
    process.exit(1);
  }

  const [group, sub, arg3, ...rest] = args;

  let result;
  if (group === 'tvr' && sub === 'approve' && arg3) {
    result = await opsApproveTvr({ fileNo: arg3 });
  } else if (group === 'tvr' && sub === 'fail' && arg3) {
    result = await opsFailTvr({ fileNo: arg3, reason: rest.join(' ') || undefined });
  } else if (group === 'payout' && sub) {
    result = await opsCompletePayout({ fileNo: sub, utr: arg3 || undefined });
  } else {
    console.log('Usage:');
    console.log('  npm run ops -- tvr approve <fileNo>');
    console.log('  npm run ops -- tvr fail <fileNo> [reason]');
    console.log('  npm run ops -- payout <fileNo> [utr]');
    process.exitCode = 1;
    return;
  }

  console.log('OPS_OK:', JSON.stringify(result));
  const pool = await getPool();
  await pool.close();
}

main().catch((err) => {
  console.error('Ops command failed:', err.message);
  process.exit(1);
});

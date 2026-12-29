/**
 * Shared Namra HO ops service (used by npm run ops -- ...).
 * Reuses the same repository helpers as the HTTP API so audit events
 * (dbo.loan_event) and retailer notifications (dbo.notification) stay consistent.
 */
import { sql } from '../db/pool.js';
import { appendLoanEvent, findLoanByFileNo, updateLoanFileFields } from '../repositories/loanRepo.js';
import { createNotificationRow } from '../repositories/workspaceRepo.js';
import { AppError } from '../utils/errors.js';

export function assertOpsAllowed({ isProd, force = false }) {
  if (isProd && !force) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Refusing to run demo ops command when NODE_ENV=production. Pass --force only if explicitly approved.',
    );
  }
}

export async function opsApproveTvr({ fileNo, actorId = 'ops-cli', deps = {} }) {
  const find = deps.findLoanByFileNo || findLoanByFileNo;
  const update = deps.updateLoanFileFields || updateLoanFileFields;
  const logEvent = deps.appendLoanEvent || appendLoanEvent;
  const notify = deps.createNotificationRow || createNotificationRow;

  const file = await find(fileNo);
  if (!file) throw new AppError(404, 'FILE_NOT_FOUND', `Loan file ${fileNo} not found.`);

  const now = new Date();
  await update({
    fileNo: file.file_no,
    retailerId: file.retailer_id,
    fields: {
      tvr_approved: [sql.Bit, 1],
      tvr_approved_at: [sql.DateTime2, now],
      current_step: [sql.Int, Math.max(Number(file.current_step || 1), 15)],
      status: [sql.VarChar(20), 'process'],
      status_label: [sql.NVarChar(60), 'TVR approved'],
      next_action: [sql.NVarChar(120), 'Awaiting payout'],
    },
  });

  await logEvent({
    fileNo: file.file_no,
    eventType: 'TVR_APPROVED',
    actorType: 'OPS',
    actorId,
    details: { at: now.toISOString() },
  });

  await notify({
    retailerId: file.retailer_id,
    title: `TVR approved: ${file.file_no}`,
    body: `Tele-verification approved for ${file.customer_name}. Ready for payout.`,
    link: `/files/${file.file_no}`,
  });

  return { fileNo: file.file_no, tvrApproved: true, at: now.toISOString() };
}

export async function opsFailTvr({ fileNo, reason = 'Verification failed', actorId = 'ops-cli', deps = {} }) {
  const find = deps.findLoanByFileNo || findLoanByFileNo;
  const update = deps.updateLoanFileFields || updateLoanFileFields;
  const logEvent = deps.appendLoanEvent || appendLoanEvent;
  const notify = deps.createNotificationRow || createNotificationRow;

  const file = await find(fileNo);
  if (!file) throw new AppError(404, 'FILE_NOT_FOUND', `Loan file ${fileNo} not found.`);

  const cleanReason = String(reason || 'Verification failed').trim().slice(0, 400);
  await update({
    fileNo: file.file_no,
    retailerId: file.retailer_id,
    fields: {
      tvr_approved: [sql.Bit, 0],
      status: [sql.VarChar(20), 'rejected'],
      status_label: [sql.NVarChar(60), 'TVR failed'],
      reject_reason: [sql.NVarChar(400), cleanReason],
      next_action: [sql.NVarChar(120), 'Review reason'],
    },
  });

  await logEvent({
    fileNo: file.file_no,
    eventType: 'TVR_FAILED',
    actorType: 'OPS',
    actorId,
    details: { reason: cleanReason },
  });

  await notify({
    retailerId: file.retailer_id,
    title: `TVR failed: ${file.file_no}`,
    body: `${file.customer_name}: ${cleanReason}`,
    link: `/files/${file.file_no}`,
  });

  return { fileNo: file.file_no, tvrApproved: false, reason: cleanReason };
}

export async function opsCompletePayout({ fileNo, utr, actorId = 'ops-cli', deps = {} }) {
  const find = deps.findLoanByFileNo || findLoanByFileNo;
  const update = deps.updateLoanFileFields || updateLoanFileFields;
  const logEvent = deps.appendLoanEvent || appendLoanEvent;
  const notify = deps.createNotificationRow || createNotificationRow;

  const file = await find(fileNo);
  if (!file) throw new AppError(404, 'FILE_NOT_FOUND', `Loan file ${fileNo} not found.`);

  const finalUtr = String(utr || `DEMO${Date.now()}`).trim().slice(0, 60);
  const now = new Date();
  await update({
    fileNo: file.file_no,
    retailerId: file.retailer_id,
    fields: {
      tvr_approved: [sql.Bit, 1],
      utr: [sql.VarChar(60), finalUtr],
      paid_at: [sql.DateTime2, now],
      current_step: [sql.Int, 15],
      status: [sql.VarChar(20), 'approved'],
      status_label: [sql.NVarChar(60), 'Paid'],
      next_action: [sql.NVarChar(120), 'View payout details'],
    },
  });

  await logEvent({
    fileNo: file.file_no,
    eventType: 'PAYOUT_COMPLETED',
    actorType: 'OPS',
    actorId,
    details: { utr: finalUtr, amount: Number(file.loan_amount || 0) },
  });

  await notify({
    retailerId: file.retailer_id,
    title: `Payout credited: ${file.file_no}`,
    body: `Rs ${Number(file.loan_amount || 0).toLocaleString('en-IN')} credited via NEFT (${finalUtr}).`,
    link: `/files/${file.file_no}`,
  });

  return { fileNo: file.file_no, utr: finalUtr, paidAt: now.toISOString(), status: 'approved' };
}

import { query, sql } from '../db/pool.js';

export async function findLoanByFileNo(fileNo) {
  const res = await query(
    `SELECT TOP 1 * FROM dbo.loan_file WHERE file_no = @fileNo`,
    { fileNo: [sql.VarChar(30), fileNo] },
  );
  return res.recordset[0] || null;
}

export async function findActiveLoanByMobileHash({ retailerId, mobileHash }) {
  const res = await query(
    `SELECT TOP 1 file_no, status
     FROM dbo.loan_file
     WHERE retailer_id = @retailerId
       AND mobile_hash = @mobileHash
       AND status IN ('pending', 'process')`,
    {
      retailerId: [sql.Int, retailerId],
      mobileHash: [sql.Char(64), mobileHash],
    },
  );
  return res.recordset[0] || null;
}

export async function createLoanFileRow({
  fileNo,
  retailerId,
  customerName,
  mobileHash,
  mobileMasked,
  productId = null,
  productName = null,
  price = 0,
}) {
  const res = await query(
    `INSERT INTO dbo.loan_file (
       file_no, retailer_id, customer_name, mobile_hash, mobile_masked,
       product_id, product_name, price, current_step, status, status_label, next_action
     )
     OUTPUT INSERTED.*
     VALUES (
       @fileNo, @retailerId, @customerName, @mobileHash, @mobileMasked,
       @productId, @productName, @price, 1, 'pending', N'KYC pending', N'Complete customer KYC'
     )`,
    {
      fileNo: [sql.VarChar(30), fileNo],
      retailerId: [sql.Int, retailerId],
      customerName: [sql.NVarChar(120), customerName],
      mobileHash: [sql.Char(64), mobileHash],
      mobileMasked: [sql.VarChar(16), mobileMasked],
      productId: [sql.VarChar(40), productId],
      productName: [sql.NVarChar(160), productName],
      price: [sql.Int, price],
    },
  );
  return res.recordset[0];
}

export async function updateLoanFileFields({ fileNo, retailerId, fields }) {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    const cur = await query(
      `SELECT TOP 1 * FROM dbo.loan_file WHERE file_no = @fileNo AND retailer_id = @retailerId`,
      { fileNo: [sql.VarChar(30), fileNo], retailerId: [sql.Int, retailerId] },
    );
    return cur.recordset[0] || null;
  }

  const sets = [];
  const params = {
    fileNo: [sql.VarChar(30), fileNo],
    retailerId: [sql.Int, retailerId],
  };

  for (const [col, val] of entries) {
    sets.push(`${col} = @p_${col}`);
    params[`p_${col}`] = val;
  }
  sets.push('updated_at = SYSUTCDATETIME()');

  const res = await query(
    `UPDATE dbo.loan_file
     SET ${sets.join(', ')}
     OUTPUT INSERTED.*
     WHERE file_no = @fileNo AND retailer_id = @retailerId`,
    params,
  );
  return res.recordset[0] || null;
}

export async function appendLoanEvent({ fileNo, eventType, actorType = 'RETAILER', actorId = null, details = null, requestId = null }) {
  await query(
    `INSERT INTO dbo.loan_event (file_no, event_type, actor_type, actor_id, details_json, request_id)
     VALUES (@fileNo, @eventType, @actorType, @actorId, @details, @requestId)`,
    {
      fileNo: [sql.VarChar(30), fileNo],
      eventType: [sql.VarChar(40), eventType],
      actorType: [sql.VarChar(20), actorType],
      actorId: [sql.VarChar(64), actorId ? String(actorId) : null],
      details: [sql.NVarChar(sql.MAX), details ? JSON.stringify(details) : null],
      requestId: [sql.VarChar(64), requestId ? String(requestId).slice(0, 64) : null],
    },
  );
}

export async function findDuplicateImei({ imei1, excludeFileNo }) {
  const res = await query(
    `SELECT TOP 1 file_no
     FROM dbo.loan_file
     WHERE imei1 = @imei1
       AND file_no <> @excludeFileNo
       AND status IN ('pending', 'process', 'approved')`,
    {
      imei1: [sql.Char(15), imei1],
      excludeFileNo: [sql.VarChar(30), excludeFileNo],
    },
  );
  return res.recordset[0] || null;
}

export async function getRecentCreditCheck(mobileHash, hours = 24) {
  const res = await query(
    `SELECT TOP 1
        credit_check_id, file_no, bureau, fallback_used, score, decision,
        approved_limit, reasons_json, checked_at
     FROM dbo.credit_check
     WHERE customer_mobile_hash = @mobileHash
       AND checked_at >= DATEADD(HOUR, @negHours, SYSUTCDATETIME())
     ORDER BY checked_at DESC`,
    {
      mobileHash: [sql.Char(64), mobileHash],
      negHours: [sql.Int, -Math.abs(hours)],
    },
  );
  return res.recordset[0] || null;
}

export async function getCreditPolicies() {
  const res = await query(
    `SELECT band_code, min_score, max_score, decision, approved_limit, min_down_pct, max_tenure, reason_text
     FROM dbo.credit_policy
     WHERE is_active = 1
     ORDER BY CASE WHEN min_score IS NULL THEN -1 ELSE min_score END DESC`,
  );
  return res.recordset;
}

export async function insertCreditCheck({
  fileNo,
  mobileHash,
  bureau,
  fallbackUsed,
  score,
  decision,
  approvedLimit,
  reasons,
  rawReportEnc,
}) {
  const res = await query(
    `INSERT INTO dbo.credit_check (
       file_no, customer_mobile_hash, bureau, fallback_used, score,
       decision, approved_limit, reasons_json, raw_report_enc
     )
     OUTPUT INSERTED.checked_at
     VALUES (
       @fileNo, @mobileHash, @bureau, @fallbackUsed, @score,
       @decision, @approvedLimit, @reasons, @rawEnc
     )`,
    {
      fileNo: [sql.VarChar(30), fileNo],
      mobileHash: [sql.Char(64), mobileHash],
      bureau: [sql.VarChar(20), bureau],
      fallbackUsed: [sql.Bit, fallbackUsed ? 1 : 0],
      score: [sql.Int, score ?? null],
      decision: [sql.VarChar(20), decision],
      approvedLimit: [sql.Int, approvedLimit],
      reasons: [sql.NVarChar(sql.MAX), JSON.stringify(reasons || [])],
      rawEnc: [sql.NVarChar(sql.MAX), rawReportEnc || null],
    },
  );
  return res.recordset[0];
}

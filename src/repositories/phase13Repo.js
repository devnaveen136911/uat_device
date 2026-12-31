import { query, sql, withTransaction } from '../db/pool.js';

export async function updateLoanEsignSigned({ fileNo, esignSessionId, refId }) {
  return withTransaction(async (tx) => {
    const signedAt = new Date();
    await query(
      `UPDATE dbo.esign_session
       SET status = 'SIGNED', ref_id = @refId, signed_at = @signedAt, updated_at = SYSUTCDATETIME()
       WHERE esign_session_id = @id`,
      {
        id: [sql.VarChar(64), esignSessionId],
        refId: [sql.VarChar(100), refId || null],
        signedAt: [sql.DateTime2, signedAt],
      },
      tx,
    );

    const res = await query(
      `UPDATE dbo.loan_file
       SET esign_signed = 1,
           esign_signed_at = @signedAt,
           esign_ref_id = @refId,
           current_step = CASE WHEN current_step < 8 THEN 8 ELSE current_step END,
           status_label = CASE WHEN current_step < 8 THEN N'Mandate pending' ELSE status_label END,
           next_action = CASE WHEN current_step < 8 THEN N'Set up bank mandate' ELSE next_action END,
           updated_at = SYSUTCDATETIME()
       OUTPUT INSERTED.*
       WHERE file_no = @fileNo`,
      {
        fileNo: [sql.VarChar(30), fileNo],
        refId: [sql.VarChar(100), refId || null],
        signedAt: [sql.DateTime2, signedAt],
      },
      tx,
    );
    return { signedAt, file: res.recordset[0] || null };
  });
}

export async function getActiveOrPendingMandates(fileNo) {
  const res = await query(
    `SELECT * FROM dbo.mandate
     WHERE file_no = @fileNo AND status IN ('PENDING', 'ACTIVE')
     ORDER BY created_at DESC`,
    { fileNo: [sql.VarChar(30), fileNo] },
  );
  return res.recordset;
}

export async function cancelPendingMandates(fileNo, reason = 'Replaced by new mandate attempt') {
  await query(
    `UPDATE dbo.mandate
     SET status = 'CANCELLED', reason = @reason, updated_at = SYSUTCDATETIME()
     WHERE file_no = @fileNo AND status = 'PENDING'`,
    {
      fileNo: [sql.VarChar(30), fileNo],
      reason: [sql.NVarChar(300), reason],
    },
  );
}

export async function createMandateRow({
  mandateId,
  fileNo,
  method,
  vendor,
  vendorRef,
  status = 'PENDING',
  umrn = null,
  idempotencyKey = null,
}) {
  const res = await query(
    `INSERT INTO dbo.mandate
       (mandate_id, file_no, method, vendor, vendor_ref, status, umrn, idempotency_key)
     OUTPUT INSERTED.*
     VALUES
       (@mandateId, @fileNo, @method, @vendor, @vendorRef, @status, @umrn, @idemKey)`,
    {
      mandateId: [sql.VarChar(64), mandateId],
      fileNo: [sql.VarChar(30), fileNo],
      method: [sql.VarChar(30), method],
      vendor: [sql.VarChar(40), vendor || null],
      vendorRef: [sql.VarChar(120), vendorRef || null],
      status: [sql.VarChar(20), status],
      umrn: [sql.VarChar(80), umrn],
      idemKey: [sql.VarChar(80), idempotencyKey],
    },
  );
  return res.recordset[0];
}

export async function getMandateRow(mandateId) {
  const res = await query(
    `SELECT TOP 1 * FROM dbo.mandate WHERE mandate_id = @id`,
    { id: [sql.VarChar(64), mandateId] },
  );
  return res.recordset[0] || null;
}

export async function updateMandateStatusRow({ mandateId, fileNo, status, umrn = null, reason = null }) {
  return withTransaction(async (tx) => {
    const regAt = status === 'ACTIVE' ? new Date() : null;
    await query(
      `UPDATE dbo.mandate
       SET status = @status,
           umrn = COALESCE(@umrn, umrn),
           reason = COALESCE(@reason, reason),
           registered_at = COALESCE(@regAt, registered_at),
           updated_at = SYSUTCDATETIME()
       WHERE mandate_id = @id`,
      {
        id: [sql.VarChar(64), mandateId],
        status: [sql.VarChar(20), status],
        umrn: [sql.VarChar(80), umrn],
        reason: [sql.NVarChar(300), reason],
        regAt: [sql.DateTime2, regAt],
      },
      tx,
    );

    if (fileNo) {
      await query(
        `UPDATE dbo.loan_file
         SET mandate_status = @status,
             mandate_umrn = COALESCE(@umrn, mandate_umrn),
             current_step = CASE WHEN @status = 'ACTIVE' AND current_step < 9 THEN 9 ELSE current_step END,
             status_label = CASE WHEN @status = 'ACTIVE' AND current_step < 9 THEN N'Lock pending' ELSE status_label END,
             next_action = CASE WHEN @status = 'ACTIVE' AND current_step < 9 THEN N'Install device lock' ELSE next_action END,
             updated_at = SYSUTCDATETIME()
         WHERE file_no = @fileNo`,
        {
          fileNo: [sql.VarChar(30), fileNo],
          status: [sql.VarChar(20), status],
          umrn: [sql.VarChar(80), umrn],
        },
        tx,
      );
    }
    return regAt;
  });
}

export async function upsertLockDeviceRow({ fileNo, deviceId, imei1, vendor = 'rocketpay', stage = 'REGISTERED', policyName = 'Arman Standard EMI Lock' }) {
  await query(
    `MERGE dbo.lock_device AS target
     USING (SELECT @fileNo AS file_no) AS src
       ON target.file_no = src.file_no
     WHEN MATCHED THEN
       UPDATE SET device_id = @deviceId, imei1 = @imei1, vendor = @vendor, stage = @stage,
                  policy_name = @policyName, updated_at = SYSUTCDATETIME()
     WHEN NOT MATCHED THEN
       INSERT (file_no, device_id, imei1, vendor, stage, policy_name)
       VALUES (@fileNo, @deviceId, @imei1, @vendor, @stage, @policyName);`,
    {
      fileNo: [sql.VarChar(30), fileNo],
      deviceId: [sql.VarChar(80), deviceId],
      imei1: [sql.Char(15), imei1],
      vendor: [sql.VarChar(40), vendor],
      stage: [sql.VarChar(20), stage],
      policyName: [sql.NVarChar(100), policyName],
    },
  );
}

export async function getLockDeviceByFile(fileNo) {
  const res = await query(
    `SELECT TOP 1 * FROM dbo.lock_device WHERE file_no = @fileNo`,
    { fileNo: [sql.VarChar(30), fileNo] },
  );
  return res.recordset[0] || null;
}

export async function markLockEnrolled({ fileNo, stage = 'ENROLLED' }) {
  return withTransaction(async (tx) => {
    const enrolledAt = stage === 'ENROLLED' ? new Date() : null;
    await query(
      `UPDATE dbo.lock_device
       SET stage = @stage,
           enrolled_at = COALESCE(@enrolledAt, enrolled_at),
           updated_at = SYSUTCDATETIME()
       WHERE file_no = @fileNo`,
      {
        fileNo: [sql.VarChar(30), fileNo],
        stage: [sql.VarChar(20), stage],
        enrolledAt: [sql.DateTime2, enrolledAt],
      },
      tx,
    );

    if (stage === 'ENROLLED') {
      await query(
        `UPDATE dbo.loan_file
         SET lock_enrolled = 1,
             lock_enrolled_at = @enrolledAt,
             current_step = CASE WHEN current_step < 10 THEN 10 ELSE current_step END,
             status_label = CASE WHEN current_step < 10 THEN N'Docs pending' ELSE status_label END,
             next_action = CASE WHEN current_step < 10 THEN N'Upload invoice & photos' ELSE next_action END,
             updated_at = SYSUTCDATETIME()
         WHERE file_no = @fileNo`,
        {
          fileNo: [sql.VarChar(30), fileNo],
          enrolledAt: [sql.DateTime2, enrolledAt],
        },
        tx,
      );
    }
    return enrolledAt;
  });
}

/* ---------------- Support tickets ---------------- */

function mapTicketRow(row, messages = []) {
  return {
    id: row.ticket_id,
    subject: row.subject,
    category: row.category,
    status: row.status,
    statusLabel: row.status_label,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    fileNo: row.file_no || null,
    description: row.description || '',
    messages: messages.map((m) => ({
      from: m.sender,
      text: m.body,
      at: m.created_at instanceof Date ? m.created_at.toISOString() : m.created_at,
      ...(m.photo_id ? { photoId: m.photo_id } : {}),
    })),
  };
}

export async function listTicketsForRetailer({ retailerId, status }) {
  const params = { retailerId: [sql.Int, retailerId] };
  const whereStatus = status ? ' AND status = @status' : '';
  if (status) params.status = [sql.VarChar(20), status];

  const res = await query(
    `SELECT * FROM dbo.ticket
     WHERE retailer_id = @retailerId${whereStatus}
     ORDER BY updated_at DESC`,
    params,
  );
  const tickets = [];
  for (const row of res.recordset) {
    const msgs = await query(
      `SELECT sender, body, photo_id, created_at
       FROM dbo.ticket_message
       WHERE ticket_id = @ticketId
       ORDER BY created_at ASC, message_id ASC`,
      { ticketId: [sql.VarChar(30), row.ticket_id] },
    );
    tickets.push(mapTicketRow(row, msgs.recordset));
  }
  return tickets;
}

export async function getTicketForRetailer({ retailerId, ticketId }) {
  const res = await query(
    `SELECT TOP 1 * FROM dbo.ticket WHERE ticket_id = @ticketId AND retailer_id = @retailerId`,
    { ticketId: [sql.VarChar(30), ticketId], retailerId: [sql.Int, retailerId] },
  );
  const row = res.recordset[0];
  if (!row) return null;
  const msgs = await query(
    `SELECT sender, body, photo_id, created_at
     FROM dbo.ticket_message
     WHERE ticket_id = @ticketId
     ORDER BY created_at ASC, message_id ASC`,
    { ticketId: [sql.VarChar(30), ticketId] },
  );
  return mapTicketRow(row, msgs.recordset);
}

export async function createTicketRow({ ticketId, retailerId, fileNo, category, subject, description, photoId = null }) {
  return withTransaction(async (tx) => {
    const ins = await query(
      `INSERT INTO dbo.ticket (ticket_id, retailer_id, file_no, category, subject, description, status, status_label)
       OUTPUT INSERTED.*
       VALUES (@ticketId, @retailerId, @fileNo, @category, @subject, @description, 'pending', N'Open')`,
      {
        ticketId: [sql.VarChar(30), ticketId],
        retailerId: [sql.Int, retailerId],
        fileNo: [sql.VarChar(30), fileNo || null],
        category: [sql.NVarChar(60), category],
        subject: [sql.NVarChar(180), subject],
        description: [sql.NVarChar(1000), description || ''],
      },
      tx,
    );

    await query(
      `INSERT INTO dbo.ticket_message (ticket_id, sender, body, photo_id)
       VALUES (@ticketId, 'me', @body, @photoId)`,
      {
        ticketId: [sql.VarChar(30), ticketId],
        body: [sql.NVarChar(1500), description || subject],
        photoId: [sql.VarChar(64), photoId],
      },
      tx,
    );

    return mapTicketRow(ins.recordset[0], [
      { sender: 'me', body: description || subject, photo_id: photoId, created_at: new Date() },
    ]);
  });
}

export async function addTicketMessageRow({ retailerId, ticketId, text }) {
  const existing = await query(
    `SELECT TOP 1 ticket_id FROM dbo.ticket WHERE ticket_id = @ticketId AND retailer_id = @retailerId`,
    { ticketId: [sql.VarChar(30), ticketId], retailerId: [sql.Int, retailerId] },
  );
  if (!existing.recordset[0]) return null;

  await query(
    `INSERT INTO dbo.ticket_message (ticket_id, sender, body) VALUES (@ticketId, 'me', @body)`,
    { ticketId: [sql.VarChar(30), ticketId], body: [sql.NVarChar(1500), text] },
  );
  await query(
    `UPDATE dbo.ticket SET updated_at = SYSUTCDATETIME() WHERE ticket_id = @ticketId`,
    { ticketId: [sql.VarChar(30), ticketId] },
  );
  return getTicketForRetailer({ retailerId, ticketId });
}

export async function updateTicketStatusRow({ retailerId, ticketId, status }) {
  const label = status === 'approved' ? 'Resolved' : 'Open';
  const upd = await query(
    `UPDATE dbo.ticket
     SET status = @status, status_label = @label, updated_at = SYSUTCDATETIME()
     WHERE ticket_id = @ticketId AND retailer_id = @retailerId`,
    {
      ticketId: [sql.VarChar(30), ticketId],
      retailerId: [sql.Int, retailerId],
      status: [sql.VarChar(20), status],
      label: [sql.NVarChar(40), label],
    },
  );
  if (!upd.rowsAffected?.[0]) return null;
  return getTicketForRetailer({ retailerId, ticketId });
}

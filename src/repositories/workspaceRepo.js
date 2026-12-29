import { query, sql } from '../db/pool.js';

export async function listFilesForRetailer({ retailerId, status, q }) {
  const clauses = ['retailer_id = @retailerId'];
  const params = { retailerId: [sql.Int, retailerId] };

  if (status) {
    clauses.push('status = @status');
    params.status = [sql.VarChar(20), status];
  }
  if (q) {
    clauses.push(
      '(file_no LIKE @q OR customer_name LIKE @q OR product_name LIKE @q OR mobile_masked LIKE @q)',
    );
    params.q = [sql.NVarChar(140), `%${q}%`];
  }

  const res = await query(
    `SELECT file_no, customer_name, mobile_masked, product_name, price, loan_amount,
            status, status_label, next_action, current_step, created_at, updated_at
     FROM dbo.loan_file
     WHERE ${clauses.join(' AND ')}
     ORDER BY updated_at DESC`,
    params,
  );
  return res.recordset;
}

export async function getFileForRetailer({ retailerId, fileNo }) {
  const res = await query(
    `SELECT TOP 1 *
     FROM dbo.loan_file
     WHERE file_no = @fileNo AND retailer_id = @retailerId`,
    {
      fileNo: [sql.VarChar(30), fileNo],
      retailerId: [sql.Int, retailerId],
    },
  );
  return res.recordset[0] || null;
}

export async function getDashboardData(retailerId) {
  const [activeRes, metricsRes, unreadRes] = await Promise.all([
    query(
      `SELECT file_no, customer_name, mobile_masked, product_name, price, loan_amount,
              status, status_label, next_action, current_step, created_at, updated_at
       FROM dbo.loan_file
       WHERE retailer_id = @retailerId AND status IN ('pending', 'process')
       ORDER BY updated_at DESC`,
      { retailerId: [sql.Int, retailerId] },
    ),
    query(
      `SELECT
          COUNT(*) AS total_files,
          SUM(CASE WHEN status = 'approved' THEN ISNULL(loan_amount, 0) ELSE 0 END) AS disbursed_total,
          SUM(CASE WHEN status IN ('pending', 'process') THEN 1 ELSE 0 END) AS in_progress,
          SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved
       FROM dbo.loan_file
       WHERE retailer_id = @retailerId
         AND created_at >= DATEFROMPARTS(YEAR(SYSUTCDATETIME()), MONTH(SYSUTCDATETIME()), 1)`,
      { retailerId: [sql.Int, retailerId] },
    ),
    query(
      `SELECT COUNT(*) AS cnt
       FROM dbo.notification
       WHERE retailer_id = @retailerId AND is_read = 0`,
      { retailerId: [sql.Int, retailerId] },
    ),
  ]);

  const m = metricsRes.recordset[0] || {};
  return {
    activeFiles: activeRes.recordset,
    unreadCount: Number(unreadRes.recordset[0]?.cnt || 0),
    metrics: {
      totalFiles: Number(m.total_files || 0),
      disbursedTotal: Number(m.disbursed_total || 0),
      inProgress: Number(m.in_progress || 0),
      approved: Number(m.approved || 0),
    },
  };
}

export async function listNotificationsForRetailer({ retailerId, unreadOnly = false }) {
  const whereUnread = unreadOnly ? ' AND is_read = 0' : '';
  const res = await query(
    `SELECT notification_id, title, body, link, is_read, created_at
     FROM dbo.notification
     WHERE retailer_id = @retailerId${whereUnread}
     ORDER BY created_at DESC, notification_id DESC`,
    { retailerId: [sql.Int, retailerId] },
  );
  return res.recordset;
}

export async function markAllNotificationsReadForRetailer(retailerId) {
  await query(
    `UPDATE dbo.notification
     SET is_read = 1
     WHERE retailer_id = @retailerId AND is_read = 0`,
    { retailerId: [sql.Int, retailerId] },
  );
  return listNotificationsForRetailer({ retailerId });
}

export async function markNotificationReadForRetailer({ retailerId, notificationId }) {
  await query(
    `UPDATE dbo.notification
     SET is_read = 1
     WHERE notification_id = @notificationId AND retailer_id = @retailerId`,
    {
      notificationId: [sql.BigInt, notificationId],
      retailerId: [sql.Int, retailerId],
    },
  );
  return listNotificationsForRetailer({ retailerId });
}

export async function createNotificationRow({ retailerId, title, body, link = null }) {
  const res = await query(
    `INSERT INTO dbo.notification (retailer_id, title, body, link, is_read)
     OUTPUT INSERTED.*
     VALUES (@retailerId, @title, @body, @link, 0)`,
    {
      retailerId: [sql.Int, retailerId],
      title: [sql.NVarChar(180), String(title).slice(0, 180)],
      body: [sql.NVarChar(400), String(body).slice(0, 400)],
      link: [sql.NVarChar(200), link ? String(link).slice(0, 200) : null],
    },
  );
  return res.recordset[0] || null;
}

export async function listProducts({ brand, q }) {
  const clauses = ['is_active = 1'];
  const params = {};

  if (brand) {
    clauses.push('brand = @brand');
    params.brand = [sql.NVarChar(60), brand];
  }
  if (q) {
    clauses.push('(brand LIKE @q OR model LIKE @q OR variant LIKE @q)');
    params.q = [sql.NVarChar(140), `%${q}%`];
  }

  const res = await query(
    `SELECT *
     FROM dbo.product
     WHERE ${clauses.join(' AND ')}
     ORDER BY brand ASC, price ASC`,
    params,
  );
  return res.recordset;
}

export async function getProductById(productId) {
  const res = await query(
    `SELECT TOP 1 *
     FROM dbo.product
     WHERE product_id = @productId AND is_active = 1`,
    { productId: [sql.VarChar(40), productId] },
  );
  return res.recordset[0] || null;
}

export async function listSchemes() {
  const res = await query(
    `SELECT *
     FROM dbo.scheme
     WHERE is_active = 1
     ORDER BY tenure_months ASC`,
  );
  return res.recordset;
}

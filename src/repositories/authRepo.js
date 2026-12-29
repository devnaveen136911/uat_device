import { query, sql, withTransaction } from '../db/pool.js';

const RETAILER_COLS = `
  r.retailer_id, r.retailer_code, r.shop_name, r.owner_name,
  r.mobile_hash, r.mobile_masked, r.email, r.has_gst, r.gstin, r.pan,
  r.aadhaar_last4, r.city, r.state, r.bank_name, r.bank_ifsc, r.bank_account_last4,
  r.rm_name, r.rm_phone_display, r.status, r.agreement_signed
`;

export async function findAuthByIdentifier({ loginId, mobileHash }) {
  const res = await query(
    `SELECT TOP 1
        a.auth_id, a.login_id, a.password_hash, a.mpin_hash,
        a.device_id, a.token_version, a.failed_attempts, a.is_active,
        CASE WHEN a.locked_until IS NOT NULL AND a.locked_until > SYSUTCDATETIME() THEN 1 ELSE 0 END AS is_locked,
        ${RETAILER_COLS}
     FROM dbo.retailer_auth a
     INNER JOIN dbo.retailer r ON r.retailer_id = a.retailer_id
     WHERE a.login_id = @loginId
        OR r.retailer_code = @loginId
        OR (@mobileHash IS NOT NULL AND r.mobile_hash = @mobileHash)
     ORDER BY a.auth_id ASC`,
    {
      loginId: [sql.VarChar(40), loginId],
      mobileHash: [sql.Char(64), mobileHash || null],
    },
  );
  return res.recordset[0] || null;
}

export async function findAuthByDeviceId(deviceId) {
  const res = await query(
    `SELECT TOP 1
        a.auth_id, a.login_id, a.mpin_hash, a.device_id,
        a.token_version, a.failed_attempts, a.is_active,
        CASE WHEN a.locked_until IS NOT NULL AND a.locked_until > SYSUTCDATETIME() THEN 1 ELSE 0 END AS is_locked,
        ${RETAILER_COLS}
     FROM dbo.retailer_auth a
     INNER JOIN dbo.retailer r ON r.retailer_id = a.retailer_id
     WHERE a.device_id = @deviceId AND a.mpin_hash IS NOT NULL
     ORDER BY a.updated_at DESC, a.auth_id DESC`,
    { deviceId: [sql.VarChar(100), deviceId] },
  );
  return res.recordset[0] || null;
}

export async function findAuthByMobileHash(mobileHash) {
  const res = await query(
    `SELECT TOP 1
        a.auth_id, a.retailer_id, a.login_id, a.token_version, a.is_active,
        r.mobile_masked, r.retailer_code, r.status
     FROM dbo.retailer_auth a
     INNER JOIN dbo.retailer r ON r.retailer_id = a.retailer_id
     WHERE r.mobile_hash = @mobileHash`,
    { mobileHash: [sql.Char(64), mobileHash] },
  );
  return res.recordset[0] || null;
}

export async function getTokenState(retailerId) {
  const res = await query(
    `SELECT TOP 1 a.token_version, a.is_active, r.status
     FROM dbo.retailer_auth a
     INNER JOIN dbo.retailer r ON r.retailer_id = a.retailer_id
     WHERE a.retailer_id = @retailerId`,
    { retailerId: [sql.Int, retailerId] },
  );
  return res.recordset[0] || null;
}

export async function getRetailerById(retailerId) {
  const res = await query(
    `SELECT ${RETAILER_COLS}
     FROM dbo.retailer r
     WHERE r.retailer_id = @retailerId`,
    { retailerId: [sql.Int, retailerId] },
  );
  return res.recordset[0] || null;
}

export async function recordFailedLogin(authId, maxAttempts = 5, lockMinutes = 15) {
  const res = await query(
    `UPDATE dbo.retailer_auth
     SET failed_attempts = failed_attempts + 1,
         locked_until = CASE
           WHEN failed_attempts + 1 >= @maxAttempts THEN DATEADD(MINUTE, @lockMinutes, SYSUTCDATETIME())
           ELSE locked_until
         END,
         updated_at = SYSUTCDATETIME()
     OUTPUT INSERTED.failed_attempts,
            CASE WHEN INSERTED.locked_until IS NOT NULL AND INSERTED.locked_until > SYSUTCDATETIME() THEN 1 ELSE 0 END AS is_locked
     WHERE auth_id = @authId`,
    {
      authId: [sql.Int, authId],
      maxAttempts: [sql.Int, maxAttempts],
      lockMinutes: [sql.Int, lockMinutes],
    },
  );
  return res.recordset[0] || { failed_attempts: maxAttempts, is_locked: 1 };
}

export async function recordSuccessfulLogin(authId) {
  await query(
    `UPDATE dbo.retailer_auth
     SET failed_attempts = 0,
         locked_until = NULL,
         last_login_at = SYSUTCDATETIME(),
         updated_at = SYSUTCDATETIME()
     WHERE auth_id = @authId`,
    { authId: [sql.Int, authId] },
  );
}

export async function createRefreshToken({ retailerId, deviceId, tokenHash, expiresDays }) {
  await query(
    `INSERT INTO dbo.refresh_token (retailer_id, device_id, token_hash, expires_at)
     VALUES (@retailerId, @deviceId, @tokenHash, DATEADD(DAY, @expiresDays, SYSUTCDATETIME()))`,
    {
      retailerId: [sql.Int, retailerId],
      deviceId: [sql.VarChar(100), deviceId || null],
      tokenHash: [sql.Char(64), tokenHash],
      expiresDays: [sql.Int, expiresDays],
    },
  );
}

export async function findRefreshToken(tokenHash) {
  const res = await query(
    `SELECT TOP 1
        t.token_id, t.retailer_id, t.device_id, t.token_hash, t.revoked_at,
        CASE WHEN t.expires_at <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS is_expired,
        a.login_id, a.token_version, a.is_active,
        r.retailer_code, r.status
     FROM dbo.refresh_token t
     INNER JOIN dbo.retailer r ON r.retailer_id = t.retailer_id
     INNER JOIN dbo.retailer_auth a ON a.retailer_id = t.retailer_id
     WHERE t.token_hash = @tokenHash`,
    { tokenHash: [sql.Char(64), tokenHash] },
  );
  return res.recordset[0] || null;
}

export async function rotateRefreshToken({ oldTokenHash, newTokenHash, retailerId, deviceId, expiresDays }) {
  return withTransaction(async (tx) => {
    const upd = await query(
      `UPDATE dbo.refresh_token
       SET revoked_at = SYSUTCDATETIME(),
           replaced_by_hash = @newTokenHash
       WHERE token_hash = @oldTokenHash AND revoked_at IS NULL`,
      {
        oldTokenHash: [sql.Char(64), oldTokenHash],
        newTokenHash: [sql.Char(64), newTokenHash],
      },
      tx,
    );
    if (!upd.rowsAffected?.[0]) return false;

    await query(
      `INSERT INTO dbo.refresh_token (retailer_id, device_id, token_hash, expires_at)
       VALUES (@retailerId, @deviceId, @newTokenHash, DATEADD(DAY, @expiresDays, SYSUTCDATETIME()))`,
      {
        retailerId: [sql.Int, retailerId],
        deviceId: [sql.VarChar(100), deviceId || null],
        newTokenHash: [sql.Char(64), newTokenHash],
        expiresDays: [sql.Int, expiresDays],
      },
      tx,
    );
    return true;
  });
}

export async function revokeRefreshToken(tokenHash) {
  await query(
    `UPDATE dbo.refresh_token
     SET revoked_at = SYSUTCDATETIME()
     WHERE token_hash = @tokenHash AND revoked_at IS NULL`,
    { tokenHash: [sql.Char(64), tokenHash] },
  );
}

export async function revokeAllRetailerRefreshTokens(retailerId) {
  await query(
    `UPDATE dbo.refresh_token
     SET revoked_at = SYSUTCDATETIME()
     WHERE retailer_id = @retailerId AND revoked_at IS NULL`,
    { retailerId: [sql.Int, retailerId] },
  );
}

export async function countRecentOtps(mobileHash, windowMinutes = 10) {
  const res = await query(
    `SELECT COUNT(*) AS cnt
     FROM dbo.otp_request
     WHERE mobile_hash = @mobileHash
       AND created_at >= DATEADD(MINUTE, @negWindow, SYSUTCDATETIME())`,
    {
      mobileHash: [sql.Char(64), mobileHash],
      negWindow: [sql.Int, -Math.abs(windowMinutes)],
    },
  );
  return Number(res.recordset[0]?.cnt || 0);
}

export async function insertOtpRequest({
  otpRef,
  mobileHash,
  mobileMasked,
  purpose,
  otpHash,
  channel,
  expiresSec,
}) {
  await query(
    `INSERT INTO dbo.otp_request (otp_ref, mobile_hash, mobile_masked, purpose, otp_hash, channel, expires_at)
     VALUES (@otpRef, @mobileHash, @mobileMasked, @purpose, @otpHash, @channel, DATEADD(SECOND, @expiresSec, SYSUTCDATETIME()))`,
    {
      otpRef: [sql.VarChar(64), otpRef],
      mobileHash: [sql.Char(64), mobileHash],
      mobileMasked: [sql.VarChar(16), mobileMasked],
      purpose: [sql.VarChar(30), purpose],
      otpHash: [sql.Char(64), otpHash],
      channel: [sql.VarChar(20), channel],
      expiresSec: [sql.Int, expiresSec],
    },
  );
}

export async function findOtpByRef(otpRef) {
  const res = await query(
    `SELECT TOP 1
        otp_id, otp_ref, mobile_hash, mobile_masked, purpose, otp_hash, channel,
        attempts, verified_at,
        CASE WHEN locked_until IS NOT NULL AND locked_until > SYSUTCDATETIME() THEN 1 ELSE 0 END AS is_locked,
        CASE WHEN expires_at <= SYSUTCDATETIME() THEN 1 ELSE 0 END AS is_expired
     FROM dbo.otp_request
     WHERE otp_ref = @otpRef`,
    { otpRef: [sql.VarChar(64), otpRef] },
  );
  return res.recordset[0] || null;
}

export async function recordFailedOtpAttempt(otpId, maxAttempts = 5, lockMinutes = 15) {
  const res = await query(
    `UPDATE dbo.otp_request
     SET attempts = attempts + 1,
         locked_until = CASE
           WHEN attempts + 1 >= @maxAttempts THEN DATEADD(MINUTE, @lockMinutes, SYSUTCDATETIME())
           ELSE locked_until
         END
     OUTPUT INSERTED.attempts,
            CASE WHEN INSERTED.locked_until IS NOT NULL AND INSERTED.locked_until > SYSUTCDATETIME() THEN 1 ELSE 0 END AS is_locked
     WHERE otp_id = @otpId`,
    {
      otpId: [sql.BigInt, otpId],
      maxAttempts: [sql.Int, maxAttempts],
      lockMinutes: [sql.Int, lockMinutes],
    },
  );
  return res.recordset[0] || { attempts: maxAttempts, is_locked: 1 };
}

export async function markOtpVerified({ otpId, verificationTokenHash, tokenTtlSec = 300 }) {
  await query(
    `UPDATE dbo.otp_request
     SET verified_at = SYSUTCDATETIME(),
         verification_token_hash = @tokenHash,
         token_expires_at = DATEADD(SECOND, @tokenTtlSec, SYSUTCDATETIME())
     WHERE otp_id = @otpId`,
    {
      otpId: [sql.BigInt, otpId],
      tokenHash: [sql.Char(64), verificationTokenHash],
      tokenTtlSec: [sql.Int, tokenTtlSec],
    },
  );
}

export async function findValidVerificationToken(tokenHash, purpose) {
  const res = await query(
    `SELECT TOP 1 otp_id, mobile_hash, mobile_masked, purpose
     FROM dbo.otp_request
     WHERE verification_token_hash = @tokenHash
       AND purpose = @purpose
       AND verified_at IS NOT NULL
       AND token_expires_at > SYSUTCDATETIME()`,
    {
      tokenHash: [sql.Char(64), tokenHash],
      purpose: [sql.VarChar(30), purpose],
    },
  );
  return res.recordset[0] || null;
}

export async function resetPasswordAndInvalidateSessions({ otpId, retailerId, passwordHash }) {
  await withTransaction(async (tx) => {
    await query(
      `UPDATE dbo.retailer_auth
       SET password_hash = @passwordHash,
           token_version = token_version + 1,
           failed_attempts = 0,
           locked_until = NULL,
           updated_at = SYSUTCDATETIME()
       WHERE retailer_id = @retailerId`,
      {
        retailerId: [sql.Int, retailerId],
        passwordHash: [sql.VarChar(100), passwordHash],
      },
      tx,
    );

    await query(
      `UPDATE dbo.refresh_token
       SET revoked_at = SYSUTCDATETIME()
       WHERE retailer_id = @retailerId AND revoked_at IS NULL`,
      { retailerId: [sql.Int, retailerId] },
      tx,
    );

    await query(
      `UPDATE dbo.otp_request
       SET token_expires_at = SYSUTCDATETIME()
       WHERE otp_id = @otpId`,
      { otpId: [sql.BigInt, otpId] },
      tx,
    );
  });
}

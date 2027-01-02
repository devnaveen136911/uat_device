import { query, sql, withTransaction } from '../db/pool.js';
import { safeJsonParse } from '../utils/format.js';

export async function getOrCreateDraft({ mobileHash, mobileMasked }) {
  const existing = await query(
    `SELECT draft_id, mobile_hash, mobile_masked, step, has_gst, data_json, created_at, updated_at
     FROM dbo.onboarding_draft
     WHERE mobile_hash = @mobileHash`,
    { mobileHash: [sql.Char(64), mobileHash] },
  );
  if (existing.recordset[0]) return existing.recordset[0];

  const initial = {
    step: 1,
    mobile: mobileMasked,
    mobileVerified: true,
    consent: false,
    email: null,
    emailVerified: false,
    hasGst: true,
    gst: {},
    noGst: { proofs: [] },
    owner: {},
    bank: {},
    shop: { photos: {}, location: null, brands: [] },
    application: null,
    retailerCode: null,
    mpinSet: false,
    agreementRead: false,
    agreementSigned: false,
    signedAt: null,
  };

  const ins = await query(
    `INSERT INTO dbo.onboarding_draft (mobile_hash, mobile_masked, step, has_gst, data_json)
     OUTPUT INSERTED.draft_id, INSERTED.mobile_hash, INSERTED.mobile_masked,
            INSERTED.step, INSERTED.has_gst, INSERTED.data_json, INSERTED.created_at, INSERTED.updated_at
     VALUES (@mobileHash, @mobileMasked, 1, 1, @dataJson)`,
    {
      mobileHash: [sql.Char(64), mobileHash],
      mobileMasked: [sql.VarChar(16), mobileMasked],
      dataJson: [sql.NVarChar(sql.MAX), JSON.stringify(initial)],
    },
  );
  return ins.recordset[0];
}

export async function updateDraft({ draftId, step, hasGst, data }) {
  const stepInt = Number.isInteger(Number(step)) ? Number(step) : 1;
  const res = await query(
    `UPDATE dbo.onboarding_draft
     SET step = @step,
         has_gst = @hasGst,
         data_json = @dataJson,
         updated_at = SYSUTCDATETIME()
     OUTPUT INSERTED.draft_id, INSERTED.mobile_hash, INSERTED.mobile_masked,
            INSERTED.step, INSERTED.has_gst, INSERTED.data_json, INSERTED.created_at, INSERTED.updated_at
     WHERE draft_id = @draftId`,
    {
      draftId: [sql.Int, draftId],
      step: [sql.Int, stepInt],
      hasGst: [sql.Bit, hasGst === null || hasGst === undefined ? null : hasGst ? 1 : 0],
      dataJson: [sql.NVarChar(sql.MAX), JSON.stringify(data || {})],
    },
  );
  return res.recordset[0] || null;
}

export function formatDraftRow(row) {
  const data = safeJsonParse(row.data_json, {});
  return {
    ...data,
    step: data.step ?? row.step ?? 1,
    mobile: row.mobile_masked,
    mobileVerified: true,
  };
}

export async function savePhotoMetadata({
  photoId,
  ownerType,
  ownerRef,
  kind,
  retailerId = null,
  fileName,
  mimeType,
  sizeBytes,
  capturedLive = true,
  capturedAt,
  lat = null,
  lng = null,
  accuracy = null,
}) {
  await query(
    `INSERT INTO dbo.photo (
       photo_id, owner_type, owner_ref, kind, retailer_id,
       file_name, mime_type, size_bytes, captured_live, captured_at,
       latitude, longitude, accuracy_m
     ) VALUES (
       @photoId, @ownerType, @ownerRef, @kind, @retailerId,
       @fileName, @mimeType, @sizeBytes, @capturedLive, @capturedAt,
       @lat, @lng, @accuracy
     )`,
    {
      photoId: [sql.VarChar(64), photoId],
      ownerType: [sql.VarChar(20), ownerType],
      ownerRef: [sql.VarChar(64), String(ownerRef)],
      kind: [sql.VarChar(40), kind],
      retailerId: [sql.Int, retailerId],
      fileName: [sql.NVarChar(200), fileName],
      mimeType: [sql.VarChar(40), mimeType],
      sizeBytes: [sql.Int, sizeBytes],
      capturedLive: [sql.Bit, capturedLive ? 1 : 0],
      capturedAt: [sql.DateTime2, capturedAt ? new Date(capturedAt) : new Date()],
      lat: [sql.Decimal(9, 6), lat != null && Number.isFinite(Number(lat)) ? Number(lat) : null],
      lng: [sql.Decimal(9, 6), lng != null && Number.isFinite(Number(lng)) ? Number(lng) : null],
      accuracy: [sql.Int, accuracy != null && Number.isFinite(Number(accuracy)) ? Math.round(Number(accuracy)) : null],
    },
  );
}

export async function createKycSession({
  kycSessionId,
  ownerType,
  ownerRef,
  step,
  vendor,
  vendorRef,
  status = 'PENDING',
  idempotencyKey = null,
  resultSummary = null,
}) {
  await query(
    `INSERT INTO dbo.kyc_session
       (kyc_session_id, owner_type, owner_ref, step, vendor, vendor_ref, status, idempotency_key, result_summary_json)
     VALUES
       (@id, @ownerType, @ownerRef, @step, @vendor, @vendorRef, @status, @idemKey, @summary)`,
    {
      id: [sql.VarChar(64), kycSessionId],
      ownerType: [sql.VarChar(20), ownerType],
      ownerRef: [sql.VarChar(64), String(ownerRef)],
      step: [sql.VarChar(30), step],
      vendor: [sql.VarChar(40), vendor || null],
      vendorRef: [sql.VarChar(120), vendorRef || null],
      status: [sql.VarChar(20), status],
      idemKey: [sql.VarChar(80), idempotencyKey || null],
      summary: [sql.NVarChar(sql.MAX), resultSummary ? JSON.stringify(resultSummary) : null],
    },
  );
}

export async function getKycSession(kycSessionId) {
  const res = await query(
    `SELECT TOP 1 * FROM dbo.kyc_session WHERE kyc_session_id = @id`,
    { id: [sql.VarChar(64), kycSessionId] },
  );
  return res.recordset[0] || null;
}

/** Latest finished KYC session of one kind, for example the DigiLocker one that holds the KYC photo id. */
export async function getLatestDoneKycSession({ ownerType, ownerRef, step }) {
  const res = await query(
    `SELECT TOP 1 * FROM dbo.kyc_session
     WHERE owner_type = @ownerType AND owner_ref = @ownerRef AND step = @step AND status = 'DONE'
     ORDER BY updated_at DESC`,
    {
      ownerType: [sql.VarChar(20), ownerType],
      ownerRef: [sql.VarChar(64), String(ownerRef)],
      step: [sql.VarChar(30), step],
    },
  );
  return res.recordset[0] || null;
}

/** The newest KYC session of one kind, finished or not. */
export async function getLatestKycSession({ ownerType, ownerRef, step }) {
  const res = await query(
    `SELECT TOP 1 * FROM dbo.kyc_session
     WHERE owner_type = @ownerType AND owner_ref = @ownerRef AND step = @step
     ORDER BY created_at DESC`,
    {
      ownerType: [sql.VarChar(20), ownerType],
      ownerRef: [sql.VarChar(64), String(ownerRef)],
      step: [sql.VarChar(30), step],
    },
  );
  return res.recordset[0] || null;
}

export async function updateKycSessionStatus({ kycSessionId, status, resultSummary = null }) {
  await query(
    `UPDATE dbo.kyc_session
     SET status = @status,
         result_summary_json = COALESCE(@summary, result_summary_json),
         updated_at = SYSUTCDATETIME()
     WHERE kyc_session_id = @id`,
    {
      id: [sql.VarChar(64), kycSessionId],
      status: [sql.VarChar(20), status],
      summary: [sql.NVarChar(sql.MAX), resultSummary ? JSON.stringify(resultSummary) : null],
    },
  );
}

export async function createApplication({ appNo, draftId, manualReviewFlag = false }) {
  const res = await query(
    `INSERT INTO dbo.onboarding_application (app_no, draft_id, status, manual_review_flag)
     OUTPUT INSERTED.*
     VALUES (@appNo, @draftId, 'UNDER_REVIEW', @manualFlag)`,
    {
      appNo: [sql.VarChar(32), appNo],
      draftId: [sql.Int, draftId],
      manualFlag: [sql.Bit, manualReviewFlag ? 1 : 0],
    },
  );
  return res.recordset[0];
}

export async function getLatestApplicationForDraft(draftId) {
  const res = await query(
    `SELECT TOP 1 *
     FROM dbo.onboarding_application
     WHERE draft_id = @draftId
     ORDER BY application_id DESC`,
    { draftId: [sql.Int, draftId] },
  );
  return res.recordset[0] || null;
}

export async function resubmitApplicationRow(applicationId) {
  const res = await query(
    `UPDATE dbo.onboarding_application
     SET status = 'UNDER_REVIEW', reason = NULL, updated_at = SYSUTCDATETIME()
     OUTPUT INSERTED.*
     WHERE application_id = @id`,
    { id: [sql.Int, applicationId] },
  );
  return res.recordset[0] || null;
}

export async function activateRetailerAccount({
  draftRow,
  draftData,
  applicationId,
  retailerCode,
  mpinHash,
  deviceId,
}) {
  return withTransaction(async (tx) => {
    const existing = await query(
      `SELECT TOP 1 retailer_id, retailer_code FROM dbo.retailer WHERE mobile_hash = @mobileHash`,
      { mobileHash: [sql.Char(64), draftRow.mobile_hash] },
      tx,
    );

    let retailerId;
    let finalCode = retailerCode;
    if (existing.recordset[0]) {
      retailerId = existing.recordset[0].retailer_id;
      finalCode = existing.recordset[0].retailer_code;
      await query(
        `UPDATE dbo.retailer_auth
         SET mpin_hash = @mpinHash, device_id = @deviceId, is_active = 1, updated_at = SYSUTCDATETIME()
         WHERE retailer_id = @retailerId`,
        {
          retailerId: [sql.Int, retailerId],
          mpinHash: [sql.VarChar(100), mpinHash],
          deviceId: [sql.VarChar(100), deviceId],
        },
        tx,
      );
    } else {
      const shopName = draftData.hasGst
        ? draftData.gst?.tradeName || draftData.gst?.legalName || 'New Retailer Shop'
        : draftData.noGst?.shopName || 'New Retailer Shop';
      const ownerName = draftData.owner?.name || draftData.noGst?.panName || 'Retailer Owner';
      const pan = draftData.hasGst ? draftData.gst?.pan : draftData.noGst?.pan;

      const ins = await query(
        `INSERT INTO dbo.retailer (
           retailer_code, shop_name, owner_name, mobile_hash, mobile_masked,
           email, has_gst, gstin, pan, aadhaar_last4,
           bank_name, bank_ifsc, bank_account_last4, status, agreement_signed
         )
         OUTPUT INSERTED.retailer_id
         VALUES (
           @code, @shopName, @ownerName, @mobileHash, @mobileMasked,
           @email, @hasGst, @gstin, @pan, @aadhaarLast4,
           @bankName, @bankIfsc, @bankAcctLast4, 'APPROVED', 0
         )`,
        {
          code: [sql.VarChar(30), finalCode],
          shopName: [sql.NVarChar(150), shopName],
          ownerName: [sql.NVarChar(120), ownerName],
          mobileHash: [sql.Char(64), draftRow.mobile_hash],
          mobileMasked: [sql.VarChar(16), draftRow.mobile_masked],
          email: [sql.NVarChar(150), draftData.email || null],
          hasGst: [sql.Bit, draftData.hasGst ? 1 : 0],
          gstin: [sql.Char(15), draftData.gst?.gstin || null],
          pan: [sql.Char(10), pan || null],
          aadhaarLast4: [sql.Char(4), draftData.owner?.aadhaarLast4 || null],
          bankName: [sql.NVarChar(120), draftData.bank?.bankName || null],
          bankIfsc: [sql.VarChar(15), draftData.bank?.ifsc || null],
          bankAcctLast4: [sql.Char(4), draftData.bank?.accountLast4 || null],
        },
        tx,
      );
      retailerId = ins.recordset[0].retailer_id;

      await query(
        `INSERT INTO dbo.retailer_auth (retailer_id, login_id, mpin_hash, device_id, is_active)
         VALUES (@retailerId, @loginId, @mpinHash, @deviceId, 1)`,
        {
          retailerId: [sql.Int, retailerId],
          loginId: [sql.VarChar(40), finalCode],
          mpinHash: [sql.VarChar(100), mpinHash],
          deviceId: [sql.VarChar(100), deviceId],
        },
        tx,
      );
    }

    if (applicationId) {
      await query(
        `UPDATE dbo.onboarding_application SET retailer_id = @retailerId, status = 'APPROVED', updated_at = SYSUTCDATETIME()
         WHERE application_id = @appId`,
        { retailerId: [sql.Int, retailerId], appId: [sql.Int, applicationId] },
        tx,
      );
    }

    return { retailerId, retailerCode: finalCode };
  });
}

export async function createEsignSession({ esignSessionId, ownerType, ownerRef, vendor, vendorRef, status = 'OTP_SENT' }) {
  await query(
    `INSERT INTO dbo.esign_session (esign_session_id, owner_type, owner_ref, vendor, vendor_ref, status)
     VALUES (@id, @ownerType, @ownerRef, @vendor, @vendorRef, @status)`,
    {
      id: [sql.VarChar(64), esignSessionId],
      ownerType: [sql.VarChar(20), ownerType],
      ownerRef: [sql.VarChar(64), String(ownerRef)],
      vendor: [sql.VarChar(40), vendor || null],
      vendorRef: [sql.VarChar(120), vendorRef || null],
      status: [sql.VarChar(20), status],
    },
  );
}

export async function getEsignSession(esignSessionId) {
  const res = await query(
    `SELECT TOP 1 * FROM dbo.esign_session WHERE esign_session_id = @id`,
    { id: [sql.VarChar(64), esignSessionId] },
  );
  return res.recordset[0] || null;
}

/** The retailer's latest signed agreement, or null. */
export async function getSignedAgreementSession(retailerId) {
  const res = await query(
    `SELECT TOP 1 e.esign_session_id
     FROM dbo.esign_session e
     JOIN dbo.onboarding_application a ON e.owner_ref = CAST(a.draft_id AS VARCHAR(64))
     WHERE a.retailer_id = @retailerId AND e.owner_type = 'ONBOARDING' AND e.status = 'SIGNED'
     ORDER BY e.signed_at DESC`,
    { retailerId: [sql.Int, retailerId] },
  );
  return res.recordset[0] || null;
}

export async function markAgreementSigned({ esignSessionId, refId, retailerCode }) {
  return withTransaction(async (tx) => {
    await query(
      `UPDATE dbo.esign_session
       SET status = 'SIGNED', ref_id = @refId, signed_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME()
       WHERE esign_session_id = @id`,
      { id: [sql.VarChar(64), esignSessionId], refId: [sql.VarChar(100), refId || null] },
      tx,
    );

    const res = await query(
      `UPDATE dbo.retailer
       SET agreement_signed = 1, agreement_signed_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME()
       OUTPUT INSERTED.*
       WHERE retailer_code = @code`,
      { code: [sql.VarChar(30), retailerCode] },
      tx,
    );
    const retailer = res.recordset[0];
    const authRes = await query(
      `SELECT TOP 1 auth_id, login_id, token_version, device_id
       FROM dbo.retailer_auth
       WHERE retailer_id = @retailerId`,
      { retailerId: [sql.Int, retailer.retailer_id] },
      tx,
    );
    return { retailer, auth: authRes.recordset[0] };
  });
}

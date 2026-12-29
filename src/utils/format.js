/**
 * Formatting helpers and DB-row -> API_CONTRACT camelCase mappers.
 * Money is always returned in whole rupees (integer); mobiles masked XXXXXX1234.
 */

export function normalizeMobile(input) {
  const digits = String(input || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

export function isValidMobile(digits) {
  return /^[6-9]\d{9}$/.test(digits);
}

export function maskMobile(digits) {
  const d = String(digits || '').replace(/\D/g, '');
  if (d.length < 4) return 'XXXXXX';
  return `XXXXXX${d.slice(-4)}`;
}

export function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

export function toNum(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function getInitials(name) {
  if (!name) return '';
  return String(name)
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
}

export function mapRetailer(row) {
  if (!row) return null;
  return {
    code: row.retailer_code,
    shopName: row.shop_name,
    ownerName: row.owner_name,
    mobileMasked: row.mobile_masked,
    email: row.email || null,
    city: row.city || null,
    state: row.state || null,
    hasGst: Boolean(row.has_gst),
    ...(row.gstin ? { gstin: row.gstin } : {}),
    pan: row.pan || null,
    aadhaarLast4: row.aadhaar_last4 || null,
    bank: {
      bankName: row.bank_name || null,
      accountLast4: row.bank_account_last4 || null,
      ifsc: row.bank_ifsc || null,
    },
    rm: {
      name: row.rm_name || null,
      initials: getInitials(row.rm_name),
      phoneDisplay: row.rm_phone_display || null,
    },
    status: row.status,
    agreementSigned: Boolean(row.agreement_signed),
  };
}

export function mapProduct(row) {
  if (!row) return null;
  return {
    id: row.product_id,
    brand: row.brand,
    model: row.model,
    variant: row.variant,
    type: row.device_type,
    ram: row.ram || null,
    storage: row.storage || null,
    camera: row.camera || null,
    battery: row.battery || null,
    display: row.display_spec || null,
    processor: row.processor || null,
    is5G: Boolean(row.is_5g),
    price: toInt(row.price),
    mrp: row.mrp != null ? toInt(row.mrp) : null,
    colors: safeJsonParse(row.colors_json, []),
    priceUpdatedAt: toIso(row.price_updated_at),
  };
}

export function mapScheme(row) {
  if (!row) return null;
  return {
    id: row.scheme_id,
    label: row.label,
    tenureMonths: toInt(row.tenure_months),
    minDownPct: toNum(row.min_down_pct, 0),
    interestRatePa: toNum(row.interest_rate_pa, 0),
    processingFee: toInt(row.processing_fee),
  };
}

export function mapFileSummary(row) {
  if (!row) return null;
  return {
    fileNo: row.file_no,
    customerName: row.customer_name,
    mobileMasked: row.mobile_masked,
    productName: row.product_name || null,
    price: row.price != null ? toInt(row.price) : 0,
    loanAmount: row.loan_amount != null ? toInt(row.loan_amount) : 0,
    status: row.status,
    statusLabel: row.status_label,
    nextAction: row.next_action || null,
    currentStep: toInt(row.current_step, 1),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function mapFileDetail(row) {
  if (!row) return null;
  const moreDetails = safeJsonParse(row.more_details_json, null);
  return {
    fileNo: row.file_no,
    customerName: row.customer_name,
    mobileMasked: row.mobile_masked,
    pan: row.pan || null,
    panName: row.pan_name || null,
    panVerified: Boolean(row.pan_verified),
    aadhaarLast4: row.aadhaar_last4 || null,
    aadhaarVerified: Boolean(row.aadhaar_verified),
    dob: row.dob || null,
    address: row.address || null,
    existingEmi: row.existing_emi != null ? toInt(row.existing_emi) : null,
    creditBureau: row.credit_bureau || null,
    creditFallbackUsed: Boolean(row.credit_fallback_used),
    creditScore: row.credit_score != null ? toInt(row.credit_score) : null,
    creditDecision: row.credit_decision || null,
    creditReasons: safeJsonParse(row.credit_reasons_json, []),
    creditCheckedAt: toIso(row.credit_checked_at),
    creditMinDownPct: toNum(row.credit_min_down_pct, null),
    creditMaxTenure: row.credit_max_tenure != null ? toInt(row.credit_max_tenure) : null,
    approvedLimit: row.approved_limit != null ? toInt(row.approved_limit) : null,
    productId: row.product_id || null,
    productName: row.product_name || null,
    price: row.price != null ? toInt(row.price) : 0,
    schemeId: row.scheme_id || null,
    tenureMonths: row.tenure_months != null ? toInt(row.tenure_months) : null,
    interestRatePa: toNum(row.interest_rate_pa, null),
    downPayment: row.down_payment != null ? toInt(row.down_payment) : 0,
    processingFee: row.processing_fee != null ? toInt(row.processing_fee) : 0,
    processingGst: row.processing_gst != null ? toInt(row.processing_gst) : 0,
    loanAmount: row.loan_amount != null ? toInt(row.loan_amount) : 0,
    emiAmount: row.emi_amount != null ? toInt(row.emi_amount) : 0,
    planConfirmedAt: toIso(row.plan_confirmed_at),
    imei1: row.imei1 || null,
    imei2: row.imei2 || null,
    imeiScanned: Boolean(row.imei_scanned),
    imeiVerified: Boolean(row.imei_verified),
    esignSigned: Boolean(row.esign_signed),
    esignSignedAt: toIso(row.esign_signed_at),
    esignRefId: row.esign_ref_id || null,
    mandateMethod: row.mandate_method || null,
    mandateStatus: row.mandate_status || null,
    mandateUmrn: row.mandate_umrn || null,
    lockEnrolled: Boolean(row.lock_enrolled),
    lockEnrolledAt: toIso(row.lock_enrolled_at),
    moreDetails,
    chargesConfirmed: Boolean(row.charges_confirmed),
    submittedAt: toIso(row.submitted_at),
    tvrApproved: Boolean(row.tvr_approved),
    tvrApprovedAt: toIso(row.tvr_approved_at),
    utr: row.utr || null,
    paidAt: toIso(row.paid_at),
    currentStep: toInt(row.current_step, 1),
    status: row.status,
    statusLabel: row.status_label,
    nextAction: row.next_action || null,
    ...(row.cancel_reason ? { cancelReason: row.cancel_reason } : {}),
    ...(row.reject_reason ? { rejectReason: row.reject_reason } : {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function mapNotification(row) {
  if (!row) return null;
  return {
    id: String(row.notification_id),
    title: row.title,
    body: row.body,
    read: Boolean(row.is_read),
    at: toIso(row.created_at),
    link: row.link || null,
  };
}

/**
 * Development-only seed script (fake data only).
 * Inserts two fake retailers (NDP-R-1045 & NDP-R-2001), auth rows, sample loan files,
 * and notifications matching pwa/src/adapters/mock/seed.js + seedV2.js.
 * Idempotent: safe to re-run. Refuses to run in production.
 */
import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { getPool, query, sql } from './pool.js';
import { sha256 } from '../utils/crypto.js';

if (env.isProd) {
  console.error('Refusing to run dev seed in production.');
  process.exit(1);
}

const DEMO_PASSWORD_A = 'DemoPass@123';
const DEMO_MPIN_A = '1234';
const DEMO_MOBILE_A = '9876544321'; // masked: XXXXXX4321
const DEMO_MOBILE_B = '9876549999'; // masked: XXXXXX9999

async function ensureRetailer({
  code,
  shopName,
  ownerName,
  mobile,
  email,
  gstin,
  pan,
  aadhaarLast4,
  city,
  state,
  bankName,
  bankIfsc,
  bankAccountLast4,
  rmName,
  rmPhoneDisplay,
  password,
  mpin,
  deviceId,
}) {
  const existing = await query(
    'SELECT retailer_id FROM dbo.retailer WHERE retailer_code = @code',
    { code: [sql.VarChar(30), code] },
  );

  let retailerId;
  if (existing.recordset[0]) {
    retailerId = existing.recordset[0].retailer_id;
  } else {
    const ins = await query(
      `INSERT INTO dbo.retailer (
         retailer_code, shop_name, owner_name, mobile_hash, mobile_masked,
         email, has_gst, gstin, pan, aadhaar_last4, city, state,
         bank_name, bank_ifsc, bank_account_last4, rm_name, rm_phone_display,
         status, agreement_signed, agreement_signed_at
       )
       OUTPUT INSERTED.retailer_id
       VALUES (
         @code, @shopName, @ownerName, @mobileHash, @mobileMasked,
         @email, 1, @gstin, @pan, @aadhaarLast4, @city, @state,
         @bankName, @bankIfsc, @bankAccountLast4, @rmName, @rmPhoneDisplay,
         'APPROVED', 1, SYSUTCDATETIME()
       )`,
      {
        code: [sql.VarChar(30), code],
        shopName: [sql.NVarChar(150), shopName],
        ownerName: [sql.NVarChar(120), ownerName],
        mobileHash: [sql.Char(64), sha256(mobile)],
        mobileMasked: [sql.VarChar(16), `XXXXXX${mobile.slice(-4)}`],
        email: [sql.NVarChar(150), email],
        gstin: [sql.Char(15), gstin],
        pan: [sql.Char(10), pan],
        aadhaarLast4: [sql.Char(4), aadhaarLast4],
        city: [sql.NVarChar(100), city],
        state: [sql.NVarChar(100), state],
        bankName: [sql.NVarChar(120), bankName],
        bankIfsc: [sql.VarChar(15), bankIfsc],
        bankAccountLast4: [sql.Char(4), bankAccountLast4],
        rmName: [sql.NVarChar(100), rmName],
        rmPhoneDisplay: [sql.VarChar(16), rmPhoneDisplay],
      },
    );
    retailerId = ins.recordset[0].retailer_id;
  }

  const authExists = await query(
    'SELECT auth_id FROM dbo.retailer_auth WHERE login_id = @code',
    { code: [sql.VarChar(40), code] },
  );
  if (!authExists.recordset[0]) {
    const passwordHash = await bcrypt.hash(password, 10);
    const mpinHash = mpin ? await bcrypt.hash(mpin, 10) : null;
    await query(
      `INSERT INTO dbo.retailer_auth (retailer_id, login_id, password_hash, mpin_hash, device_id, is_active)
       VALUES (@retailerId, @loginId, @passwordHash, @mpinHash, @deviceId, 1)`,
      {
        retailerId: [sql.Int, retailerId],
        loginId: [sql.VarChar(40), code],
        passwordHash: [sql.VarChar(100), passwordHash],
        mpinHash: [sql.VarChar(100), mpinHash],
        deviceId: [sql.VarChar(100), deviceId || null],
      },
    );
  }

  return retailerId;
}

async function ensureFile(retailerId, f) {
  const exists = await query(
    'SELECT file_no FROM dbo.loan_file WHERE file_no = @fileNo',
    { fileNo: [sql.VarChar(30), f.fileNo] },
  );
  if (exists.recordset[0]) return;

  await query(
    `INSERT INTO dbo.loan_file (
       file_no, retailer_id, customer_name, mobile_hash, mobile_masked,
       pan, aadhaar_last4, product_id, product_name, price,
       scheme_id, down_payment, loan_amount, imei1, imei2,
       credit_score, approved_limit, utr, cancel_reason, reject_reason,
       current_step, status, status_label, next_action
     ) VALUES (
       @fileNo, @retailerId, @customerName, @mobileHash, @mobileMasked,
       @pan, @aadhaarLast4, @productId, @productName, @price,
       @schemeId, @downPayment, @loanAmount, @imei1, @imei2,
       @creditScore, @approvedLimit, @utr, @cancelReason, @rejectReason,
       @currentStep, @status, @statusLabel, @nextAction
     )`,
    {
      fileNo: [sql.VarChar(30), f.fileNo],
      retailerId: [sql.Int, retailerId],
      customerName: [sql.NVarChar(120), f.customerName],
      mobileHash: [sql.Char(64), sha256(f.mobile)],
      mobileMasked: [sql.VarChar(16), `XXXXXX${f.mobile.slice(-4)}`],
      pan: [sql.Char(10), f.pan || null],
      aadhaarLast4: [sql.Char(4), f.aadhaarLast4 || null],
      productId: [sql.VarChar(40), f.productId || null],
      productName: [sql.NVarChar(160), f.productName || null],
      price: [sql.Int, f.price ?? 0],
      schemeId: [sql.VarChar(40), f.schemeId || null],
      downPayment: [sql.Int, f.downPayment ?? 0],
      loanAmount: [sql.Int, f.loanAmount ?? 0],
      imei1: [sql.Char(15), f.imei1 || null],
      imei2: [sql.Char(15), f.imei2 || null],
      creditScore: [sql.Int, f.creditScore ?? null],
      approvedLimit: [sql.Int, f.approvedLimit ?? null],
      utr: [sql.VarChar(60), f.utr || null],
      cancelReason: [sql.NVarChar(400), f.cancelReason || null],
      rejectReason: [sql.NVarChar(400), f.rejectReason || null],
      currentStep: [sql.Int, f.currentStep],
      status: [sql.VarChar(20), f.status],
      statusLabel: [sql.NVarChar(60), f.statusLabel],
      nextAction: [sql.NVarChar(120), f.nextAction || null],
    },
  );
}

async function ensureNotifications(retailerId, list) {
  const existing = await query(
    'SELECT COUNT(*) AS cnt FROM dbo.notification WHERE retailer_id = @retailerId',
    { retailerId: [sql.Int, retailerId] },
  );
  if (Number(existing.recordset[0]?.cnt || 0) > 0) return;

  for (const n of list) {
    await query(
      `INSERT INTO dbo.notification (retailer_id, title, body, link, is_read)
       VALUES (@retailerId, @title, @body, @link, @isRead)`,
      {
        retailerId: [sql.Int, retailerId],
        title: [sql.NVarChar(180), n.title],
        body: [sql.NVarChar(400), n.body],
        link: [sql.NVarChar(200), n.link || null],
        isRead: [sql.Bit, n.read ? 1 : 0],
      },
    );
  }
}

async function run() {
  if (!env.DB_USER || !env.DB_PASSWORD) {
    console.error('Set DB_USER and DB_PASSWORD in server/.env before running db:seed-dev.');
    process.exit(1);
  }

  const retailerA = await ensureRetailer({
    code: 'NDP-R-1045',
    shopName: 'Shree Sai Mobile Point',
    ownerName: 'Ramesh Sharma',
    mobile: DEMO_MOBILE_A,
    email: 'shreesai.demo@example.com',
    gstin: '24ABCDE1234F1Z5',
    pan: 'ABCDE1234F',
    aadhaarLast4: '7890',
    city: 'Ahmedabad',
    state: 'Gujarat',
    bankName: 'State Bank of India',
    bankIfsc: 'SBIN0001234',
    bankAccountLast4: '4521',
    rmName: 'Amit Patel',
    rmPhoneDisplay: 'XXXXXX1122',
    password: DEMO_PASSWORD_A,
    mpin: DEMO_MPIN_A,
    deviceId: 'pwa-web',
  });

  const retailerB = await ensureRetailer({
    code: 'NDP-R-2001',
    shopName: 'Bharat Telecom Demo',
    ownerName: 'Suresh Desai',
    mobile: DEMO_MOBILE_B,
    email: 'bharat.demo@example.com',
    gstin: '24XYZAB5678G1Z9',
    pan: 'XYZAB5678G',
    aadhaarLast4: '4321',
    city: 'Surat',
    state: 'Gujarat',
    bankName: 'HDFC Bank',
    bankIfsc: 'HDFC0001234',
    bankAccountLast4: '8822',
    rmName: 'Priya Nair',
    rmPhoneDisplay: 'XXXXXX3344',
    password: DEMO_PASSWORD_A,
    mpin: '5678',
    deviceId: 'device-b-1',
  });

  const filesA = [
    { fileNo: 'NDP-4824', customerName: 'Pooja Rathod', mobile: '9800005530', pan: 'ABCDE5530R', aadhaarLast4: '8812', productId: 'prod-5', productName: 'Oppo A3x 5G', price: 12499, schemeId: 'sch-9', downPayment: 2500, loanAmount: 9999, creditScore: 748, approvedLimit: 35000, currentStep: 5, status: 'pending', statusLabel: 'Select scheme', nextAction: 'Choose EMI scheme' },
    { fileNo: 'NDP-4821', customerName: 'Rajesh Kumar', mobile: '9800001024', pan: 'ABCDE1024F', aadhaarLast4: '2341', productId: 'prod-1', productName: 'Samsung Galaxy A15 5G', price: 17999, schemeId: 'sch-9', downPayment: 3600, loanAmount: 14399, imei1: '860000000000017', imei2: '860000000000025', creditScore: 735, approvedLimit: 35000, currentStep: 6, status: 'pending', statusLabel: 'IMEI pending', nextAction: 'Scan & verify IMEI' },
    { fileNo: 'NDP-4819', customerName: 'Sunita Devi', mobile: '9800003388', pan: 'ABCDE3388K', aadhaarLast4: '5519', productId: 'prod-2', productName: 'Vivo Y28 5G', price: 15499, schemeId: 'sch-9', downPayment: 3100, loanAmount: 12399, imei1: '860000000000033', imei2: '860000000000041', creditScore: 760, approvedLimit: 45000, currentStep: 9, status: 'pending', statusLabel: 'Lock pending', nextAction: 'Install device lock' },
    { fileNo: 'NDP-4815', customerName: 'Manoj Verma', mobile: '9800007712', pan: 'ABCDE7712M', aadhaarLast4: '9082', productId: 'prod-3', productName: 'Redmi 13C 5G', price: 11999, schemeId: 'sch-6', downPayment: 3000, loanAmount: 8999, imei1: '860000000000058', imei2: '860000000000066', creditScore: 690, approvedLimit: 25000, currentStep: 14, status: 'process', statusLabel: 'TVR in progress', nextAction: 'Verification call active' },
    { fileNo: 'NDP-4808', customerName: 'Kavita Patel', mobile: '9800006420', pan: 'ABCDE6420P', aadhaarLast4: '3107', productId: 'prod-6', productName: 'Samsung Galaxy M35 5G', price: 19999, schemeId: 'sch-12', downPayment: 4000, loanAmount: 15999, imei1: '860000000000074', imei2: '860000000000082', creditScore: 782, approvedLimit: 45000, utr: 'DEMO202612250019', currentStep: 15, status: 'approved', statusLabel: 'Paid', nextAction: 'View payout details' },
    { fileNo: 'NDP-4803', customerName: 'Deepak Joshi', mobile: '9800009150', pan: 'ABCDE9150J', aadhaarLast4: '6642', productId: 'prod-4', productName: 'Realme Narzo 70x 5G', price: 13499, schemeId: 'sch-9', downPayment: 2700, loanAmount: 10799, currentStep: 3, status: 'pending', statusLabel: 'Credit check', nextAction: 'Resume credit check' },
    { fileNo: 'NDP-4799', customerName: 'Meena Chauhan', mobile: '9800004501', pan: 'ABCDE4501C', aadhaarLast4: '1498', productId: 'prod-7', productName: 'Motorola G64 5G', price: 14999, schemeId: 'sch-9', downPayment: 3000, loanAmount: 11999, imei1: '860000000000090', imei2: '860000000000108', creditScore: 721, approvedLimit: 35000, utr: 'DEMO202612220084', currentStep: 15, status: 'approved', statusLabel: 'Paid', nextAction: 'View payout details' },
    { fileNo: 'NDP-4795', customerName: 'Imran Shaikh', mobile: '9800002276', pan: 'ABCDE2276S', aadhaarLast4: '4420', productId: 'prod-2', productName: 'Vivo Y28 5G', price: 15499, schemeId: 'sch-9', downPayment: 3100, loanAmount: 12399, creditScore: 712, approvedLimit: 35000, cancelReason: 'Customer cancelled before e-Sign.', currentStep: 7, status: 'cancelled', statusLabel: 'Cancelled', nextAction: 'Customer changed mind' },
    { fileNo: 'NDP-4790', customerName: 'Rakesh Yadav', mobile: '9800008841', pan: 'ABCDE8841Y', aadhaarLast4: '3390', productId: 'prod-3', productName: 'Redmi 13C 5G', price: 11999, schemeId: 'sch-6', downPayment: 0, loanAmount: 0, creditScore: 612, approvedLimit: 0, rejectReason: 'Credit score below the Namra policy (demo).', currentStep: 4, status: 'rejected', statusLabel: 'Credit rejected', nextAction: 'Not eligible now' },
  ];
  for (const f of filesA) await ensureFile(retailerA, f);

  await ensureFile(retailerB, {
    fileNo: 'NDP-9001',
    customerName: 'Vikram Solanki',
    mobile: '9800009001',
    pan: 'XYZAB9001K',
    aadhaarLast4: '9001',
    productId: 'prod-8',
    productName: 'OnePlus Nord CE4 Lite 5G',
    price: 20999,
    schemeId: 'sch-12',
    downPayment: 4200,
    loanAmount: 16799,
    creditScore: 745,
    approvedLimit: 40000,
    currentStep: 6,
    status: 'pending',
    statusLabel: 'IMEI pending',
    nextAction: 'Scan & verify IMEI',
  });

  await ensureNotifications(retailerA, [
    { title: 'TVR started for NDP-4815', body: 'Verification call is in progress for Manoj Verma.', link: '/files/NDP-4815', read: false },
    { title: 'Action needed: NDP-4821', body: 'Scan and verify IMEI for Samsung Galaxy A15 5G.', link: '/files/NDP-4821', read: false },
    { title: 'Lock pending for NDP-4819', body: 'Connect Vivo Y28 5G to Wi-Fi to finish enrolment.', link: '/files/NDP-4819', read: false },
    { title: 'Payout credited: NDP-4808', body: 'Rs 15,999 credited via NEFT (DEMO202612250019).', link: '/files/NDP-4808', read: true },
    { title: 'New phone prices updated', body: 'Check the updated 5G models in Products.', link: '/products', read: true },
    { title: 'Welcome to Namra Device Partner', body: 'Start your first customer loan in 15 simple steps.', link: null, read: true },
  ]);

  await ensureNotifications(retailerB, [
    { title: 'Welcome Bharat Telecom Demo', body: 'Your retailer account is active.', link: null, read: false },
  ]);

  console.log('Dev seed complete (fake retailers: NDP-R-1045, NDP-R-2001).');
  const pool = await getPool();
  await pool.close();
}

run().catch((err) => {
  console.error('Dev seed failed:', err.message);
  process.exit(1);
});

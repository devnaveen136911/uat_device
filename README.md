# Device Finance Backend (`server/`)

Node.js (ES modules) + Express + MSSQL backend for the **Namra Device Partner** PWA.
Spec: `plan/API_CONTRACT.md` · Failover design: `plan/VENDOR_FAILOVER_DESIGN.md`.

> Old vendor portal `backend/` is read-only reference only. Never import from it or edit it.

## Setup

1. Install dependencies:
   ```powershell
   cd server
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your local values (never commit `.env`):
   - `DB_NAME=DeviceFinance`
   - `VENDOR_MODE=fake` (default — no vendor keys needed for dev/test)
   - `VENDOR_MODE_PAN`, `_GST`, `_BANK`, `_DIGILOCKER`, `_AADHAAR`, `_FACE`, `_LIVENESS`: switch one KYC service to `real` (see `plan/GRIDLINES_SETUP.md`)
   - `UPLOAD_DIR` pointing outside the git repository
3. Run SQL migrations (creates `DeviceFinance` if missing and seeds 8 products + 3 schemes):
   ```powershell
   npm run db:migrate
   ```
   SQL scripts live in `database/device-finance/` and are idempotent (tracked in their own git repo).
4. Optional (development only — refuses to run in production): seed fake demo retailers (`NDP-R-1045`, `NDP-R-2001`), sample files, and notifications matching the PWA seed:
   ```powershell
   npm run db:seed-dev
   ```
   Demo login for `NDP-R-1045`: password `DemoPass@123`, MPIN `1234` (device `pwa-web`).

## Commands

- `npm run dev` — start with auto-reload on `PORT` (default `5100`)
- `npm start` — start in standard mode
- `npm test` — run Vitest + Supertest suite
- `npm run db:migrate` — apply `database/device-finance/*.sql` in order
- `npm run db:seed-dev` — insert idempotent fake dev data (non-production only)
- `npm run gridlines:check` — show KYC modes and missing Gridlines settings (no call); `-- pan|gst|bank <test value>` makes one sandbox call
- `npm run digio:check` — show missing Digio settings (no call); `-- pan <PAN>` makes one sandbox call and prints only the names of the fields returned
- `npm run vendor:route -- list | enable <vendor> <service> | disable <vendor> <service>` — toggle vendor routes in `dbo.vendor_route` without a release

## Implemented endpoints

- **Phase 9:** `GET /api/v1/health`, `GET /api/v1/photos/:photoId?exp=&sig=`
- **Phase 10:**
  - Auth: `GET /auth/session`, `POST /auth/login`, `POST /auth/login/mpin`, `POST /auth/otp/send`, `POST /auth/otp/verify`, `POST /auth/password/reset`, `POST /auth/refresh`, `POST /auth/logout`
  - Workspace: `GET /retailer/profile`, `GET /dashboard`, `GET /files`, `GET /files/:fileNo`, `GET /notifications`, `POST /notifications/read-all`, `POST /notifications/:id/read`
  - Catalogue: `GET /products`, `GET /products/:id`, `GET /schemes`
- **Phase 11 (Integration Gateway & Failover):**
  - `src/integrations/gateway.js` with `opossum` circuit breakers per `(vendor, service)`, 30 s cached `dbo.vendor_route`, `dbo.vendor_health` mirroring, `dbo.vendor_call_log`, alert hook on circuit open.
  - Adapters (fake + real mode): `smartflo` (OTP: SMS primary + WhatsApp backup; falls back to fake if env keys missing; SMS path kept in fake fallback until `SMARTFLO_SMS_SEND_PATH` is confirmed from Smartflo portal), `gridlines`, `digio`, `cersai`, `crif`, `cibil`, `rocketpay`.
- **Phase 12 (Onboarding, Loan & Credit):**
  - Onboarding: `GET/PATCH/DELETE /onboarding/draft` (strict §2 whitelist), email send/verify, GST/PAN/Aadhaar OTP+verify (fuzzy name match ≥ 80 else `manual_review_flag`), live selfie & photos, bank verify, submit, status, resubmit, activate (MPIN), agreement e-Sign, `GET /ifsc/:ifsc`, `GET /geo/reverse`.
  - Loans & credit: `POST/GET/PATCH /loans` (server-owned state machine, §6 whitelist, server-computed EMI), PAN, CKYC search/verify, DigiLocker start/status, Aadhaar OTP+verify, live selfie, `POST /loans/:fileNo/credit-check` (CRIF → CIBIL, 24 h cache, `dbo.credit_policy`, encrypted raw report), IMEI (Luhn + duplicate check), live photos, submit, TVR status, cancel (blocked after e-Sign), `dbo.loan_event` audit trail.
- **Phase 13 (Documents, e-Sign, Mandate, Lock, Support, Webhooks):**
  - Loan docs & closing: `GET /loans/:fileNo/documents`, `GET /loans/:fileNo/documents/:type/pdf` (real PDF via `pdfkit`), `POST /loans/:fileNo/esign`, `POST /loans/:fileNo/esign/verify`, `GET /loans/:fileNo/esign/:esignSessionId`, `POST /loans/:fileNo/mandate` (single active mandate per file), `GET /loans/:fileNo/mandate/:mandateId`, `POST /loans/:fileNo/lock`, `GET /loans/:fileNo/lock`.
  - Support: `GET /tickets`, `GET /tickets/:id`, `POST /tickets` (JSON or multipart live photo), `POST /tickets/:id/messages`, `POST /tickets/:id/status`.
  - Webhooks: `POST /webhooks/{digilocker/:vendor,esign/digio,mandate/digio,lock/rocketpay,sms/:vendor}` (HMAC signature check with `WEBHOOK_SECRET`, idempotent dedupe, fast 200 + background processing, late-event protection).

## Notes

- Uses `bcryptjs` (pure JS, same as `backend/`) so installs need no native build tools on Windows.
- Every response uses the contract envelope `{ ok: true, data }` or `{ ok: false, code, message, requestId }`.
- Refresh tokens are stored SHA-256 hashed in `dbo.refresh_token`, sent as an httpOnly cookie, rotated on every refresh, and revoked on logout/password reset.
- OTPs are 6 digits, SHA-256 hashed in `dbo.otp_request`, expire in 5 min, rate-limited to 3 sends / 10 min per mobile, and locked for 15 min after 5 wrong tries. `VENDOR_MODE=fake` logs `"OTP sent"` with no OTP or raw mobile.
- Every `/files`, `/dashboard`, and `/notifications` query is strictly scoped to the `retailerId` from the verified token.
- Photos are stored under `UPLOAD_DIR` (outside the repo) and served only via HMAC-signed short-lived URLs (`/api/v1/photos/:photoId?exp=...&sig=...`).
- Structured logs (`pino`) redact secrets, OTPs, Aadhaar numbers, tokens, photos, and bureau reports.
- See `requests.http` for sample API calls.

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

## Implemented endpoints

- **Phase 9:** `GET /api/v1/health`, `GET /api/v1/photos/:photoId?exp=&sig=`
- **Phase 10:**
  - Auth: `GET /auth/session`, `POST /auth/login`, `POST /auth/login/mpin`, `POST /auth/otp/send`, `POST /auth/otp/verify`, `POST /auth/password/reset`, `POST /auth/refresh`, `POST /auth/logout`
  - Workspace: `GET /retailer/profile`, `GET /dashboard`, `GET /files`, `GET /files/:fileNo`, `GET /notifications`, `POST /notifications/read-all`, `POST /notifications/:id/read`
  - Catalogue: `GET /products`, `GET /products/:id`, `GET /schemes`

## Notes

- Uses `bcryptjs` (pure JS, same as `backend/`) so installs need no native build tools on Windows.
- Every response uses the contract envelope `{ ok: true, data }` or `{ ok: false, code, message, requestId }`.
- Refresh tokens are stored SHA-256 hashed in `dbo.refresh_token`, sent as an httpOnly cookie, rotated on every refresh, and revoked on logout/password reset.
- OTPs are 6 digits, SHA-256 hashed in `dbo.otp_request`, expire in 5 min, rate-limited to 3 sends / 10 min per mobile, and locked for 15 min after 5 wrong tries. `VENDOR_MODE=fake` logs `"OTP sent"` with no OTP or raw mobile.
- Every `/files`, `/dashboard`, and `/notifications` query is strictly scoped to the `retailerId` from the verified token.
- Photos are stored under `UPLOAD_DIR` (outside the repo) and served only via HMAC-signed short-lived URLs (`/api/v1/photos/:photoId?exp=...&sig=...`).
- Structured logs (`pino`) redact secrets, OTPs, Aadhaar numbers, tokens, photos, and bureau reports.
- See `requests.http` for sample API calls.

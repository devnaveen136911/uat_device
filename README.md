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
   SQL scripts live in `database/device-finance/` and are idempotent.

## Commands

- `npm run dev` — start with auto-reload on `PORT` (default `5100`)
- `npm start` — start in standard mode
- `npm test` — run Vitest + Supertest suite
- `npm run db:migrate` — apply `database/device-finance/*.sql` in order

## Notes

- Uses `bcryptjs` (pure JS, same as `backend/`) so installs need no native build tools on Windows.
- Every response uses the contract envelope `{ ok: true, data }` or `{ ok: false, code, message, requestId }`.
- Photos are stored under `UPLOAD_DIR` (outside the repo) and served only via HMAC-signed short-lived URLs (`/api/v1/photos/:photoId?exp=...&sig=...`).
- Structured logs (`pino`) redact secrets, OTPs, Aadhaar numbers, tokens, photos, and bureau reports.
- See `requests.http` for sample API calls.

# FlowLedger Operations, Deployment & Mobile Runbook

This runbook covers environment configuration, production hosting, backups/recovery, database migrations, AI data-flow disclosures, and Capacitor native mobile builds.

---

## 1. Environment Variable Matrix

| Variable | Local | Production (Web) | Feature / Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | `production` (Required) | Enables Secure cookies, HSTS, strict checks |
| `PORT` | `3001` | Set by host | HTTP listen port |
| `DATABASE_URL` | Required | Required | PostgreSQL connection string |
| `JWT_SECRET` | Required | Required (64+ hex chars) | Refuses startup if missing or placeholder |
| `APP_URL` | Optional (`http://localhost:3001`) | Required (or `RENDER_EXTERNAL_URL`) | Used in password reset links & CORS |
| `ALLOWED_ORIGINS` | Optional | Required for cross-origin/mobile | Comma-separated origins (e.g. `https://app.example.com`) |
| `DB_SSL` | `false` | `true` (or `false` for internal Render DB) | TLS verification for Postgres |
| `DB_SSL_CA` / `DB_SSL_REJECT_UNAUTHORIZED` | Optional | Optional | Custom CA cert or last-resort TLS override |
| `RESEND_API_KEY` / `EMAIL_FROM` | Optional | Recommended | Transactional password reset emails via Resend |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | Optional | Alternative to Resend | Nodemailer SMTP fallback |
| `GROQ_API_KEY` | Optional | Optional | Enables Groq AI chat, receipt scan, audit |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | Optional | Optional | Optional AI observability tracing |
| `ENABLE_DEMO` / `DEMO_PASSWORD` | Optional | Optional | Demo login mode (`DEMO_PASSWORD` required if enabled) |
| `COOKIE_SECURE` | `false` | `true` | Set `false` only when testing prod build over `http://localhost` |

On startup, `server.js` logs a `[Readiness]` summary line showing active environment, DB readiness, email mode, AI mode, demo mode, and CORS origin count without exposing secrets.

---

## 2. Production Hosting & Render Tiers

`render.yaml` is configured with `plan: free` for rapid demo evaluation:
- **Demo/Free tier caveats**: Render free web services sleep after inactivity (cold starts delay requests and recurring catch-up), and free PostgreSQL databases have limited storage/retention and no automated long-term backups.
- **Production recommendation**: Upgrade both the web service and PostgreSQL database to paid plans with automated daily backups and point-in-time recovery. Keep demo environments (`ENABLE_DEMO=true`) strictly separated from production user data.
- **Health monitoring**: Monitor `GET /api/health` (excluded from API rate limits).

---

## 3. Backups, Restore & Migration Runbook

### Backup & Restore
1. **Manual logical backup**:
   ```bash
   pg_dump "$DATABASE_URL" --format=custom --no-owner --no-acl -f flowledger-$(date +%F).dump
   ```
2. **Restore into staging (rehearse regularly)**:
   ```bash
   pg_restore --dbname="$STAGING_DATABASE_URL" --clean --if-exists --no-owner --no-acl flowledger-YYYY-MM-DD.dump
   ```
3. **Verification**: Log in, verify transaction totals, account balances, and recurring `next_date` values.

### Schema Migrations
- `initDB()` runs idempotent `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements on startup.
- **Before any schema change**: Take a `pg_dump` snapshot.
- **Rollback / Forward-fix**: Because `initDB()` is additive/idempotent, prefer forward-fix migrations over destructive rollbacks in production. If a release must be reverted, restore from the pre-deploy snapshot into a fresh DB or apply a compensating `ALTER` script.

---

## 4. Native Mobile (Capacitor) Build & Backend URL Guide

`capacitor.config.json` sets `cleartext: false` and `androidScheme: https`.

1. **Host your backend over HTTPS** (e.g., `https://api.yourdomain.com`). Do **not** point a physical phone at `http://localhost:3001` — `localhost` on a phone refers to the phone itself, not your development PC.
2. **Configure CORS on the backend**:
   Add `capacitor://localhost`, `http://localhost`, and `https://localhost` (already included by default in `backend/src/middleware/security.js`), plus any custom web origin in `ALLOWED_ORIGINS`.
3. **Configure the frontend API base URL** before running `npm run cap:sync`:
   - Option A (Recommended for builds): Add `<meta name="api-base-url" content="https://api.yourdomain.com" />` in `frontend/index.html`.
   - Option B (Runtime override): Set `localStorage.setItem('fl_api_url', 'https://api.yourdomain.com')` in the WebView.
4. **Build & sync**:
   ```bash
   npm install
   npm run cap:add:android   # or cap:add:ios
   npm run cap:sync
   npm run cap:open:android  # or cap:open:ios
   ```
5. **Verify on device**: Test login, token persistence across app restarts, and logout (which clears native storage and `localStorage`).

---

## 5. AI & External Provider Privacy

- **Consent-gated**: External AI calls to Groq are disabled unless the user enables **AI Data Sharing** (`ai_consent`) in Profile settings.
- **What is sent when enabled**: Relevant transaction descriptions, amounts, categories, and receipt/SMS text needed to answer the user's request. Account numbers are redacted before sending, and the user's name is omitted.
- **Fallback behavior**: When `ai_consent` is off or `GROQ_API_KEY` is unset, FlowLedger uses local heuristics (e.g., SMS/receipt parsing) with no external AI calls.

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
| `RATE_LIMIT_STORE` | `memory` | `postgres` (default in prod) | Shared PostgreSQL rate-limit store across instances |
| `SKIP_AUTO_MIGRATE` | `false` | `true` (recommended) | Skip startup `initDB()` when running `npm run migrate` in deploy |
| `ALLOW_STALE_FX` | `true` | `false` (optional strict) | Reject foreign-currency writes using fallback/stale FX unless `confirm_stale_fx: true` |

On startup, `server.js` logs a `[Readiness]` summary line showing active environment, DB readiness, email mode, AI mode, demo mode, and CORS origin count without exposing secrets.

---

## 2. Production Hosting & Render Tiers

`render.yaml` is configured for `plan: starter` (always-on web + managed PostgreSQL with automated backups) for real-user production:
- **Free tier caveats**: Render free web services sleep after inactivity (cold starts delay requests and recurring catch-up), and free PostgreSQL databases have limited storage/retention and no automated long-term backups. Do not use `plan: free` for real-user financial data.
- **Recovery objectives & monitoring**: Target RPO <= 24h (daily automated backups + PITR on paid DB plans) and RTO <= 1h. Monitor `GET /api/health` (excluded from API rate limits), DB disk capacity, email delivery errors, and recurring job lag. Keep demo environments (`ENABLE_DEMO=true`) strictly separated from production user data.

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
- **Explicit production migration command**: Run `npm --prefix backend run migrate` (configured as `preDeployCommand` in `render.yaml`) and set `SKIP_AUTO_MIGRATE=true` on the web service so schema changes are applied once before instances boot.
- `initDB()` uses a PostgreSQL advisory lock (`MIGRATION_LOCK_KEY`) and records applied versions in `schema_migrations`.
- **Before any schema change**: Take a `pg_dump` snapshot and test the upgrade path against a staging snapshot.
- **Rollback / Forward-fix**: Retain expand/contract compatibility across releases and prefer forward-fix migrations over destructive rollbacks in production. If a release must be reverted, restore from the pre-deploy snapshot into a fresh DB or apply a compensating `ALTER` script.

---

## 4. Native Mobile (Capacitor) Build & Backend URL Guide

`capacitor.config.json` sets `cleartext: false` and `androidScheme: https`.

1. **Host your backend over HTTPS** (e.g., `https://api.yourdomain.com`). Do **not** point a physical phone at `http://localhost:3001` — `localhost` on a phone refers to the phone itself, not your development PC.
2. **Configure CORS on the backend**:
   Add `capacitor://localhost`, `http://localhost`, and `https://localhost` (already included by default in `backend/src/middleware/security.js`), plus any custom web origin in `ALLOWED_ORIGINS`.
3. **Configure the frontend API base URL** before running `npm run cap:sync`:
   ```bash
   FLOWLEDGER_API_URL=https://api.yourdomain.com npm run cap:prepare
   ```
   `cap:prepare` validates that the URL is HTTPS and not `localhost` (use `--allow-localhost` only for local emulator testing) and injects `<meta name="api-base-url" content="...">` into `frontend/index.html`. Runtime override via `localStorage.setItem('fl_api_url', ...)` is also supported.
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

---

## 6. Release, Ownership & Incident Response Process

- **Service Ownership & Escalation**: Assign a primary release/on-call owner in your deployment environment before launch. User-facing bug reports use `.github/ISSUE_TEMPLATE/bug_report.md` (with sensitive financial data redacted).
- **Severity & Response Targets**:
  - **P1 (Outage, data loss, auth/security bypass)**: Acknowledge within 1 hour; mitigate or roll back immediately.
  - **P2 (Degraded feature, incorrect non-critical calculation, export failure)**: Acknowledge within 1 business day; fix in next scheduled release.
  - **P3 (UI polish, accessibility enhancement, minor UX issue)**: Triage weekly and include in regular sprint releases.
- **Release Process**: Every release must pass CI (`npm test`, `npm audit --omit=dev --audit-level=high`, frontend JS/SW syntax checks, and `scripts/check-frontend-a11y.js`), run `npm --prefix backend run migrate` before traffic cutover, verify `GET /api/health`, and publish release notes summarizing user-visible changes and any schema/FX policy impact.
- **Rate-Limit Storage & Monitoring**: Monitor `rate_limits` table size and `[SECURITY][RateLimit]` / `pg_store_fallback` structured logs. At high scale (>500 req/s), consider moving rate-limit storage to a dedicated Redis instance.
- **Restore Drill & Release Evidence Log**: Record each staging restore rehearsal and release cutover (Date, Operator, Backup Snapshot ID, Measured RPO/RTO, Migration Version, and Health Verification Result) in your team's ops log before production sign-off.

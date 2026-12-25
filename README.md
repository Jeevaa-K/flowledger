# FlowLedger

Personal finance tracker: transactions, budgets, goals, accounts, recurring
payments, group expense splitting, PDF/CSV reports and a Groq-powered AI
assistant ("NOVA"). Node/Express + PostgreSQL backend, vanilla-JS frontend.

## Run locally (Node.js 20+)
```bash
cd backend
cp .env.example .env     # then set JWT_SECRET (generate with: openssl rand -hex 64) and DATABASE_URL
npm ci                   # clean lockfile install (or npm install)
npm run migrate          # apply versioned schema migrations (or let server.js auto-migrate locally)
npm run dev              # http://localhost:3001  (Windows: double-click start.bat)
```

## Test & CI
```bash
cd backend && npm test   # runs unit tests with mocked DB; skips PG integration if no local DB
```
CI (`.github/workflows/ci.yml`) runs `npm ci`, frontend JS syntax checks, and the full Jest suite against a real `postgres:16` service container on every push and pull request.

## Hybrid App (PWA & Mobile)

FlowLedger is built as a **hybrid application** with two deployment modes:

### 1. Progressive Web App (PWA)
- **Install anywhere**: Open in Chrome, Edge, Safari, or mobile browser, and click **📲 Install App** (or "Add to Home Screen").
- **Offline app shell**: Pre-caches static application shell and assets via Service Worker (`sw.js`). Viewing live financial data and saving changes require an active internet connection (offline API calls return `503` with a clear offline banner).
- **Web App Manifest**: Full standalone app window experience with shortcuts and branding.

### 2. Native Mobile (Capacitor for Android / iOS)
The project is pre-configured with Capacitor (`capacitor.config.json`, `cleartext: false`):
```bash
npm install
npm run cap:add:android   # or cap:add:ios
npm run cap:sync
npm run cap:open:android  # or cap:open:ios
```
Because `localhost` on a physical phone refers to the phone itself, configure an **HTTPS** backend before packaging:
```bash
FLOWLEDGER_API_URL=https://your-backend-url npm run cap:prepare
npm run cap:sync
npm run cap:reset   # removes injected meta tag so tracked frontend/index.html stays clean
```
Configure `ALLOWED_ORIGINS` on the server. See [docs/OPERATIONS.md](docs/OPERATIONS.md) for the full mobile & deployment guide.

## Project layout
```
backend/
  server.js              entry point: DB init, cron job, listen, graceful shutdown
  src/
    app.js               Express app factory (middleware + route mounting)
    config.js            env validation (fails fast on a weak JWT_SECRET)
    db.js                pg pool, schema creation / idempotent migrations
    middleware/          auth (session cookie), security (CSP, CORS, CSRF guard, rate limits)
    routes/              auth, transactions, budgets, goals, accounts, tags,
                         recurring, aiChat, aiTools, groups, reports
    services/ai.js       Groq client + model fallback, Langfuse tracing
    jobs/recurring.js    nightly recurring-transaction processor
    utils.js             safeError, sanitizeTags, csvField, EMAIL_RE
  tests/                 Jest + supertest
frontend/                static SPA served by the backend
```

## Security model
- **Session**: 7-day JWT in an `httpOnly`, `SameSite=Lax` cookie (`Secure` in
  production) for web browsers (JavaScript never sees the token). Native Capacitor
  apps use a Bearer token stored in native storage (`SecureStoragePlugin` / `Preferences`)
  without duplicating it to `localStorage`. `POST /api/auth/logout` clears it.
- **CSRF**: SameSite cookie + a server-side `Origin` check on all state-changing requests.
- **CORS**: same-origin by default; other origins must be listed in `ALLOWED_ORIGINS`.
- **CSP**: scripts only from `'self'` — no inline scripts.
- **Database TLS**: verified by default in production (see `.env.example`).
- **Rate limiting** (`backend/src/middleware/security.js`, `rateLimitStore.js`):
  - Uses shared PostgreSQL storage (`RATE_LIMIT_STORE=postgres`, default in production) with bounded in-memory emergency fallback on DB errors and periodic expired-row cleanup.
  - Auth endpoints (15 min window): `login` 15 (skips successful), `register` 10 (counts all), `forgot` 5 (counts all), `reset` 10 (skips successful), `demo` 30 (skips successful), `credential` 10 (skips successful).
  - General API: `1000 / 15 min` per session or IP (skips `/api/health`).
  - AI endpoints: `20 / 1 min` per user.
  - Password hashing via `bcryptjs`.
- **Group Splits**: Personal split ledgers owned and managed by a single account owner (not shared multi-user workspaces).

## AI & Privacy
- External AI features (Groq) are opt-in via **AI Data Sharing** (`ai_consent`) in Profile settings.
- When enabled, relevant transaction descriptions, amounts, categories, and receipt/SMS text are sent to Groq (account numbers are redacted; your name is omitted). When disabled or unconfigured, FlowLedger uses local heuristics only.

## Operations & Deploying (Render)
Set `NODE_ENV=production`, `JWT_SECRET`, `APP_URL`, `DATABASE_URL`, `SKIP_AUTO_MIGRATE=true`, `RATE_LIMIT_STORE=postgres`, and optionally `ALLOW_STALE_FX=false` (default in production), `GROQ_API_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`. Run `npm --prefix backend run migrate` as the pre-deploy command.
Health check path: `/api/health`.
See [docs/OPERATIONS.md](docs/OPERATIONS.md) for the full environment variable matrix, Render production vs free-tier caveats, backup/restore procedures, migration runbook, and release/incident process.

## Support & Reporting Issues
Use [the bug report template](.github/ISSUE_TEMPLATE/bug_report.md) and include your app version, platform/browser, local timezone, reproduction steps, and redacted logs. **Never** include passwords, reset links, full bank SMS, or unredacted financial exports.

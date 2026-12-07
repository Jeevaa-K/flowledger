const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config();

const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

const JWT_SECRET = process.env.JWT_SECRET;

// A missing or weak secret would let anyone forge login tokens,
// so refuse to start instead of running insecurely.
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set. Refusing to start.');
  process.exit(1);
}
const INSECURE_JWT_DEFAULTS = new Set([
  'CHANGE_ME_generate_with_openssl_rand_hex_64',
  'change_me_to_a_long_random_string_of_32_plus_chars',
  'secret',
  'jwt_secret',
  'your_secret_key_here'
]);

if (isProd && (INSECURE_JWT_DEFAULTS.has(JWT_SECRET) || /change_me/i.test(JWT_SECRET))) {
  console.error('FATAL: Default or placeholder JWT_SECRET detected in production. Generate a secure secret using: openssl rand -hex 64');
  process.exit(1);
}

if (isProd && !process.env.RESEND_API_KEY && !process.env.SMTP_HOST) {
  console.warn('WARN: Production email provider (RESEND_API_KEY or SMTP_HOST) not configured. Password reset emails will be disabled.');
}
if (isProd && process.env.RESEND_API_KEY && !process.env.EMAIL_FROM) {
  console.warn('WARN: RESEND_API_KEY is set without EMAIL_FROM; ensure flowledger.app is verified in Resend or set EMAIL_FROM to a verified sender.');
}

const appUrl = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL;
if (isProd && !appUrl) {
  console.error('FATAL: APP_URL environment variable is required in production. Refusing to start.');
  process.exit(1);
}

if (process.env.ENABLE_DEMO === 'true' && !process.env.DEMO_PASSWORD) {
  console.error('FATAL: DEMO_PASSWORD is required when ENABLE_DEMO=true. Refusing to start with insecure default.');
  process.exit(1);
}

const csv = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
const PORT = process.env.PORT || 3001;
const APP_URL = (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

const DEMO_EMAIL = (process.env.DEMO_EMAIL || 'demo@flowledger.app').toLowerCase().trim();

module.exports = {
  isProd,
  isTest,
  PORT,
  APP_URL,
  JWT_SECRET,
  DEMO_EMAIL,
  SESSION_DAYS: 7,
  COOKIE_NAME: 'fl_session',
  // Cross-origin browsers are only trusted if listed here. Same-origin
  // requests (the normal case: API + frontend served together) always work.
  allowedOrigins: csv(process.env.ALLOWED_ORIGINS),
  // Cookies are Secure in production (HTTPS). Set COOKIE_SECURE=false only
  // when testing a production build over plain http://localhost.
  cookieSecure: isProd && process.env.COOKIE_SECURE !== 'false'
};

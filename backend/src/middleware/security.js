const crypto = require('crypto');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { allowedOrigins, isProd, COOKIE_NAME } = require('../config');
const { PgRateLimitStore } = require('./rateLimitStore');

const useSharedRateLimitStore =
  process.env.RATE_LIMIT_STORE === 'postgres' ||
  (isProd && process.env.RATE_LIMIT_STORE !== 'memory' && process.env.NODE_ENV !== 'test');

const createStore = (prefix) => (useSharedRateLimitStore ? new PgRateLimitStore(prefix) : undefined);

if (useSharedRateLimitStore) {
  const cleanupTimer = setInterval(() => {
    PgRateLimitStore.cleanupExpired(1000).catch(() => {});
  }, 15 * 60 * 1000);
  if (cleanupTimer.unref) cleanupTimer.unref();
}

// Scripts: same-origin files only — no inline script execution.
// (Styles still allow 'unsafe-inline' because the UI uses style="" attributes.)
// Hybrid & PWA: allows service worker, web manifest, and Capacitor native origins.
const connectSources = Array.from(new Set([
  "'self'",
  'capacitor://localhost',
  'http://localhost',
  'https://localhost',
  ...allowedOrigins
]));

const securityHeaders = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'", 'capacitor://localhost', 'http://localhost'],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: connectSources,
      manifestSrc: ["'self'"],
      workerSrc: ["'self'"],
      // Disable upgrade-insecure-requests in non-production so LAN plain-HTTP phone testing works
      upgradeInsecureRequests: isProd ? [] : null
    }
  },
  hsts: isProd ? undefined : false,
  crossOriginEmbedderPolicy: false
});

// Explicit allowed origins for web, Capacitor native hybrid apps, and configured domains
const EXPLICIT_ALLOWED_ORIGINS = [
  'capacitor://localhost',
  'http://localhost',
  'https://localhost',
  ...allowedOrigins
];

// An origin is trusted if it is this very server (same-origin), listed in EXPLICIT_ALLOWED_ORIGINS,
// or a native hybrid app container (Capacitor/Cordova webview).
function isAllowedOrigin(origin, req) {
  if (!origin) return true;
  if (EXPLICIT_ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    const originHost = new URL(origin).host;
    if (originHost && req && req.headers && req.headers.host && originHost === req.headers.host) {
      return true;
    }
  } catch {}
  return false;
}

const corsMiddleware = cors((req, cb) => {
  const origin = req.header('Origin');
  cb(null, {
    origin: !origin || isAllowedOrigin(origin, req),
    credentials: true,
    // Expose pagination, export truncation, and native auth token headers
    exposedHeaders: ['X-Total-Count', 'X-Auth-Token', 'X-Export-Truncated']
  });
});

// CSRF defence in depth (on top of SameSite=Lax cookies): a state-changing
// request that carries a foreign Origin header is rejected outright.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
function originGuard(req, res, next) {
  const origin = req.header('Origin');
  if (SAFE_METHODS.has(req.method) || !origin || isAllowedOrigin(origin, req)) return next();
  res.status(403).json({ error: 'Cross-origin request blocked' });
}

// Separate per-endpoint, per-account/IP rate limiters that skip successful
// requests so shared-NAT users cannot lock each other out and valid logins
// never count toward brute-force thresholds.
const createAuthBucketLimiter = ({ name, max, windowMs = 15 * 60 * 1000, keyFn, skipSuccessfulRequests = true }) =>
  rateLimit({
    windowMs,
    max,
    skipSuccessfulRequests,
    keyGenerator: keyFn,
    store: createStore(name),
    validate: { ip: false },
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please try again in a few minutes.' }
  });

const emailKey = (prefix) => (req) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase().trim() : '';
  return `${prefix}:${req.ip || 'ip'}:${email || 'anon'}`;
};

const RATE_LIMITS = {
  login: { max: 15, windowMinutes: 15, skipSuccessfulRequests: true },
  register: { max: 10, windowMinutes: 15, skipSuccessfulRequests: false },
  forgot: { max: 5, windowMinutes: 15, skipSuccessfulRequests: false },
  reset: { max: 10, windowMinutes: 15, skipSuccessfulRequests: true },
  demo: { max: 30, windowMinutes: 15, skipSuccessfulRequests: true },
  credential: { max: 10, windowMinutes: 15, skipSuccessfulRequests: true },
  api: { max: 1000, windowMinutes: 15 },
  ai: { max: 20, windowMinutes: 1 }
};

const loginLimiter = createAuthBucketLimiter({ name: 'login', max: RATE_LIMITS.login.max, windowMs: RATE_LIMITS.login.windowMinutes * 60 * 1000, keyFn: emailKey('login'), skipSuccessfulRequests: RATE_LIMITS.login.skipSuccessfulRequests });
const registerLimiter = createAuthBucketLimiter({ name: 'register', max: RATE_LIMITS.register.max, windowMs: RATE_LIMITS.register.windowMinutes * 60 * 1000, keyFn: (req) => `reg:${req.ip || 'ip'}`, skipSuccessfulRequests: RATE_LIMITS.register.skipSuccessfulRequests });
const forgotLimiter = createAuthBucketLimiter({ name: 'forgot', max: RATE_LIMITS.forgot.max, windowMs: RATE_LIMITS.forgot.windowMinutes * 60 * 1000, keyFn: emailKey('forgot'), skipSuccessfulRequests: RATE_LIMITS.forgot.skipSuccessfulRequests });
const resetLimiter = createAuthBucketLimiter({ name: 'reset', max: RATE_LIMITS.reset.max, windowMs: RATE_LIMITS.reset.windowMinutes * 60 * 1000, keyFn: (req) => `reset:${req.ip || 'ip'}`, skipSuccessfulRequests: RATE_LIMITS.reset.skipSuccessfulRequests });
const demoLimiter = createAuthBucketLimiter({ name: 'demo', max: RATE_LIMITS.demo.max, windowMs: RATE_LIMITS.demo.windowMinutes * 60 * 1000, keyFn: (req) => `demo:${req.ip || 'ip'}`, skipSuccessfulRequests: RATE_LIMITS.demo.skipSuccessfulRequests });
const credentialLimiter = createAuthBucketLimiter({
  name: 'credential',
  max: RATE_LIMITS.credential.max,
  windowMs: RATE_LIMITS.credential.windowMinutes * 60 * 1000,
  skipSuccessfulRequests: RATE_LIMITS.credential.skipSuccessfulRequests,
  keyFn: (req) => (req.user && req.user.id ? `cred:user:${req.user.id}` : `cred:${req.ip || 'ip'}`)
});
// Keep legacy export alias for any external caller
const authLimiter = loginLimiter;

const apiLimiter = rateLimit({
  windowMs: RATE_LIMITS.api.windowMinutes * 60 * 1000,
  max: RATE_LIMITS.api.max,
  store: createStore('api'),
  skip: (req) => req.path === '/health',
  keyGenerator: (req) => {
    const cookieToken = req.cookies && req.cookies[COOKIE_NAME];
    const authHeader = req.headers?.authorization;
    const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    const tok = cookieToken || bearerToken;
    if (tok) {
      const hash = crypto.createHash('sha256').update(tok).digest('hex').slice(0, 16);
      return `sess:${hash}`;
    }
    return `ip:${req.ip || 'ip'}`;
  },
  validate: { ip: false },
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' }
});

// Must be mounted AFTER `auth` so req.user.id is populated and users behind
// a shared NAT/proxy each get their own AI quota bucket.
const aiLimiter = rateLimit({
  windowMs: RATE_LIMITS.ai.windowMinutes * 60 * 1000, // 1 minute
  max: RATE_LIMITS.ai.max, // 20 requests per minute per user
  store: createStore('ai'),
  keyGenerator: (req) => (req.user && req.user.id ? `user:${req.user.id}` : 'anon'),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many AI requests. Please wait a minute and try again.' }
});

module.exports = {
  RATE_LIMITS,
  securityHeaders,
  corsMiddleware,
  originGuard,
  authLimiter,
  loginLimiter,
  registerLimiter,
  forgotLimiter,
  resetLimiter,
  demoLimiter,
  credentialLimiter,
  apiLimiter,
  aiLimiter
};

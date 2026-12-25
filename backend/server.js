const { PORT, isProd, allowedOrigins } = require('./src/config');
const { createApp } = require('./src/app');
const { pool, initDB } = require('./src/db');
const { initFxRates } = require('./src/services/currency');
const { startRecurringJob } = require('./src/jobs/recurring');

function logStartupReadiness() {
  const emailMode = process.env.RESEND_API_KEY
    ? 'resend'
    : (process.env.SMTP_HOST ? 'smtp' : 'disabled (console fallback)');
  const aiMode = process.env.GROQ_API_KEY ? 'groq-enabled' : 'heuristics-only';
  const demoMode = process.env.ENABLE_DEMO === 'true' ? 'enabled' : 'disabled';
  console.log(
    `[Readiness] env=${isProd ? 'production' : (process.env.NODE_ENV || 'development')} | db=ready | email=${emailMode} | ai=${aiMode} | demo=${demoMode} | corsOrigins=${allowedOrigins.length}`
  );
}

const app = createApp();

const bootPromise = process.env.SKIP_AUTO_MIGRATE === 'true'
  ? Promise.resolve()
  : initDB();

bootPromise
  .then(() => {
    initFxRates().catch(err => console.warn('FX init warning:', err.message));
    startRecurringJob();
    logStartupReadiness();
    const server = app.listen(PORT, () => {
      console.log(`\nFlowLedger running at http://localhost:${PORT}\n`);
    });

    const shutdown = (signal) => {
      console.log(`${signal} received — shutting down`);
      server.close(() => pool.end().finally(() => process.exit(0)));
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  })
  .catch((e) => {
    console.error('Failed to connect to database:', e.message);
    if (/certificate/i.test(e.message)) {
      console.error('Hint: the database TLS certificate could not be verified. Set DB_SSL_CA to the provider CA, or (last resort) DB_SSL_REJECT_UNAUTHORIZED=false.');
    }
    process.exit(1);
  });

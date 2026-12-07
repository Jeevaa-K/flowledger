const { PORT } = require('./src/config');
const { createApp } = require('./src/app');
const { pool, initDB } = require('./src/db');
const { initFxRates } = require('./src/services/currency');
const { startRecurringJob } = require('./src/jobs/recurring');

const app = createApp();

initDB()
  .then(() => {
    initFxRates().catch(err => console.warn('FX init warning:', err.message));
    startRecurringJob();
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

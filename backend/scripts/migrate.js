require('dotenv').config();
const { pool, initDB } = require('../src/db');

async function main() {
  console.log('Running FlowLedger database migrations...');
  await initDB();
  console.log('Migrations completed successfully.');
}

main()
  .catch((err) => {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end().catch(() => {}));

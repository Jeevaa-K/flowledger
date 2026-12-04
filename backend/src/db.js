const { Pool, types } = require('pg');
const { isProd } = require('./config');

// Return SQL DATE columns as plain 'YYYY-MM-DD' strings. The default parser
// builds a JS Date at *local* midnight, which shifts the day (e.g. one day
// early in IST) as soon as it is serialized with toISOString().
types.setTypeParser(1082, (value) => value);

// TLS to the database in production. Certificates are verified by default.
//   DB_SSL=false                    -> no TLS (e.g. Render internal URL)
//   DB_SSL_REJECT_UNAUTHORIZED=false -> TLS without verification (last resort)
//   DB_SSL_CA=<PEM text>            -> trust a specific CA certificate
function buildSsl() {
  if (!isProd || process.env.DB_SSL === 'false') return false;
  const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
  if (/@dpg-[^.:/]+(?::\d+)?\//.test(dbUrl) || dbUrl.includes('.internal')) {
    if (!process.env.DB_SSL) return false;
  }
  if (process.env.DB_SSL_REJECT_UNAUTHORIZED === 'false') return { rejectUnauthorized: false };
  const ssl = { rejectUnauthorized: true };
  if (process.env.DB_SSL_CA) ssl.ca = process.env.DB_SSL_CA.replace(/\\n/g, '\n');
  return ssl;
}

const pool = new Pool({
  connectionString: process.env.TEST_DATABASE_URL || process.env.DATABASE_URL,
  ssl: buildSsl()
});

pool.on('error', (err) => {
  console.error('Unexpected idle PostgreSQL client error:', err.message);
});

const db = {
  query: (text, params) => pool.query(text, params),
  get: async (text, params) => (await pool.query(text, params)).rows[0],
  all: async (text, params) => (await pool.query(text, params)).rows,
  run: (text, params) => pool.query(text, params)
};

async function initDB() {
  await db.run(`CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    currency TEXT DEFAULT '₹',
    theme TEXT DEFAULT 'light',
    ai_consent BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS transactions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    amount NUMERIC NOT NULL,
    type TEXT NOT NULL,
    category TEXT NOT NULL,
    date DATE NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS budgets (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category TEXT NOT NULL,
    monthly_limit NUMERIC NOT NULL,
    UNIQUE(user_id, category)
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS ai_sessions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    model TEXT DEFAULT 'llama',
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS ai_chats (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id INTEGER REFERENCES ai_sessions(id) ON DELETE CASCADE,
    model TEXT DEFAULT 'llama',
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`ALTER TABLE ai_chats ADD COLUMN IF NOT EXISTS session_id INTEGER REFERENCES ai_sessions(id) ON DELETE CASCADE`);
  await db.run(`ALTER TABLE ai_chats ADD COLUMN IF NOT EXISTS model TEXT DEFAULT 'llama'`);
  await db.run(`CREATE TABLE IF NOT EXISTS recurring (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    amount NUMERIC NOT NULL,
    type TEXT NOT NULL,
    category TEXT NOT NULL,
    frequency TEXT NOT NULL,
    next_date DATE NOT NULL,
    active INTEGER DEFAULT 1,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS goals (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    target NUMERIC NOT NULL,
    saved NUMERIC NOT NULL DEFAULT 0,
    target_date DATE,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS accounts (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'cash',
    starting_balance NUMERIC NOT NULL DEFAULT 0,
    color TEXT DEFAULT '#6366f1',
    archived BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  // Nullable + ON DELETE SET NULL on purpose: deleting an account should
  // never delete the transaction history that happened on it — it just
  // becomes unassigned ("No account") the same way deleting a budget
  // leaves its transactions untouched elsewhere in this file.
  await db.run(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL`);
  await db.run(`ALTER TABLE recurring ADD COLUMN IF NOT EXISTS account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL`);
  await db.run(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS original_amount NUMERIC`);
  await db.run(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS original_currency TEXT`);
  await db.run(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC DEFAULT 1`);
  await db.run(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS currency TEXT`);
  await db.run(`ALTER TABLE recurring ADD COLUMN IF NOT EXISTS original_amount NUMERIC`);
  await db.run(`ALTER TABLE recurring ADD COLUMN IF NOT EXISTS original_currency TEXT`);
  await db.run(`ALTER TABLE recurring ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC DEFAULT 1`);
  // Free-text tags, stored as a native Postgres array rather than a join
  // table — tags are ad-hoc and per-user (no cross-user tag catalog to
  // normalize against), so an array column keeps writes to one row and
  // reads simple. GIN index makes "has tag X" filtering fast even as a
  // user's transaction count grows.
  await db.run(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT '{}'`);
  // Referenced by text search and CSV export; the column was never created before.
  await db.run(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS notes TEXT`);
  await db.run(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS split_id TEXT`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_tags ON transactions USING GIN (tags)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_split_id ON transactions (split_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_user_date ON transactions (user_id, date DESC)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_transactions_account_id ON transactions (account_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_budgets_user_id ON budgets (user_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_goals_user_id ON goals (user_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_accounts_user_id ON accounts (user_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_recurring_user_active ON recurring (user_id, active)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_ai_sessions_user_id ON ai_sessions (user_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_ai_chats_user_id ON ai_chats (user_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_ai_chats_session_id ON ai_chats (session_id)`);
  // ── Group Expense Splitting Tables ─────────────────────────────
  await db.run(`CREATE TABLE IF NOT EXISTS groups (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS group_members (
    id SERIAL PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    email TEXT,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS group_expenses (
    id SERIAL PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    payer_id INTEGER NOT NULL REFERENCES group_members(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    amount NUMERIC NOT NULL,
    category TEXT DEFAULT 'Other',
    date DATE NOT NULL,
    is_settlement BOOLEAN DEFAULT false,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE TABLE IF NOT EXISTS group_splits (
    id SERIAL PRIMARY KEY,
    expense_id INTEGER NOT NULL REFERENCES group_expenses(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES group_members(id) ON DELETE CASCADE,
    split_amount NUMERIC NOT NULL
  )`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_groups_user_id ON groups (user_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_group_members_group_id ON group_members (group_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_group_expenses_group_id ON group_expenses (group_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_group_expenses_payer_id ON group_expenses (payer_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_group_splits_expense_id ON group_splits (expense_id)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_group_splits_member_id ON group_splits (member_id)`);
  await db.run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 1`);
  await db.run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'Asia/Kolkata'`);
  await db.run(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_consent BOOLEAN NOT NULL DEFAULT false`);
  await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_lower_email ON users (LOWER(email))`);
  await db.run(`CREATE TABLE IF NOT EXISTS password_resets (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    used BOOLEAN DEFAULT false,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_password_resets_hash ON password_resets (token_hash)`);
  await db.run(`CREATE INDEX IF NOT EXISTS idx_password_resets_user_id ON password_resets (user_id)`);
  await db.run(`ALTER TABLE recurring ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT '₹'`);
  await db.run(`ALTER TABLE recurring ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT '{}'`);
  await db.run(`CREATE TABLE IF NOT EXISTS fx_rates (
    base VARCHAR(10) PRIMARY KEY,
    rates TEXT NOT NULL,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await migrateDefaultAccounts();
  await migrateDefaultRecurringAccounts();
  console.log('Database tables ready');
}

// Backfill existing recurring rules with user's default account if unassigned
async function migrateDefaultRecurringAccounts() {
  try {
    const recurringNeedingAccount = await db.all(`
      SELECT r.id, r.user_id FROM recurring r
      WHERE r.account_id IS NULL
    `);
    for (const { id, user_id } of recurringNeedingAccount) {
      const defaultAcc = await db.get(`SELECT id FROM accounts WHERE user_id=$1 ORDER BY id ASC LIMIT 1`, [user_id]);
      if (defaultAcc) {
        await db.run(`UPDATE recurring SET account_id=$1 WHERE id=$2`, [defaultAcc.id, id]);
      }
    }
  } catch (err) {
    console.warn('Recurring accounts migration warning:', err.message);
  }
}

// One-time backfill: any user who has transactions but no accounts yet
// (i.e. everyone from before this feature existed) gets a single "Main
// Account" and all their existing unassigned transactions are pointed at
// it. Runs on every boot but is a no-op after the first time per user —
// safe to leave in initDB() alongside the other idempotent migrations.
async function migrateDefaultAccounts() {
  const usersNeedingMigration = await db.all(`
    SELECT DISTINCT t.user_id FROM transactions t
    WHERE t.account_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.user_id = t.user_id)
  `);
  for (const { user_id } of usersNeedingMigration) {
    const account = await db.get(
      `INSERT INTO accounts (user_id, name, type) VALUES ($1, 'Main Account', 'cash') RETURNING id`,
      [user_id]
    );
    await db.run(
      `UPDATE transactions SET account_id=$1 WHERE user_id=$2 AND account_id IS NULL`,
      [account.id, user_id]
    );
  }
  if (usersNeedingMigration.length) {
    console.log(`Created default accounts for ${usersNeedingMigration.length} user(s)`);
  }
}


async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { pool, db, initDB, withTransaction };

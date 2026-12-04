const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { APP_URL, DEMO_EMAIL } = require('../config');
const {
  loginLimiter,
  registerLimiter,
  forgotLimiter,
  resetLimiter,
  demoLimiter,
  credentialLimiter
} = require('../middleware/security');
const { EMAIL_RE, safeError, isValidPassword, isValidTimezone, getUserToday } = require('../utils');
const { pool, db, withTransaction } = require('../db');
const { auth, issueSession, clearSession, isDemoUser } = require('../middleware/auth');
const { sendPasswordResetEmail } = require('../services/email');
const { convertCurrency, normalizeCurrency, isSupportedCurrency } = require('../services/currency');
const router = express.Router();

const VALID_THEMES = new Set(['light', 'dark']);

async function seedDemoData(userId, timezone = 'Asia/Kolkata') {
  try {
    const today = getUserToday(timezone);
    const [y, m] = today.split('-').map(Number);
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    const prevDate = new Date(Date.UTC(y, m - 2, 1));
    const prevYm = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}`;

    await withTransaction(async (client) => {
      const existingAccs = await client.query('SELECT id FROM accounts WHERE user_id=$1 ORDER BY id ASC', [userId]);
      let mainAccId = existingAccs.rows[0]?.id;
      if (!mainAccId) {
        const a1 = await client.query(
          `INSERT INTO accounts (user_id, name, type, starting_balance, color, currency) VALUES ($1, 'Main Checking', 'bank', 45000, '#6366f1', 'INR') RETURNING id`,
          [userId]
        );
        mainAccId = a1.rows[0].id;
      }
      const a2 = await client.query(
        `INSERT INTO accounts (user_id, name, type, starting_balance, color, currency) VALUES ($1, 'Emergency Savings', 'cash', 120000, '#10b981', 'INR') RETURNING id`,
        [userId]
      );
      const savAccId = a2.rows[0].id;

      const sampleTxns = [
        ['Monthly Tech Salary', 85000, 'income', 'Salary', `${ym}-01`, mainAccId, ['salary']],
        ['Freelance UI Design', 18000, 'income', 'Freelance', `${ym}-05`, mainAccId, ['freelance']],
        ['Apartment Rent', 22000, 'expense', 'Bills', `${ym}-02`, mainAccId, ['rent', 'housing']],
        ['Whole Foods & Groceries', 4850, 'expense', 'Food', `${ym}-03`, mainAccId, ['groceries']],
        ['Electricity & Broadband', 2400, 'expense', 'Bills', `${ym}-04`, mainAccId, ['utilities']],
        ['Metro & Cab Commute', 1650, 'expense', 'Transport', `${ym}-06`, mainAccId, ['commute']],
        ['Netflix & Spotify', 848, 'expense', 'Entertainment', `${ym}-07`, mainAccId, ['subscription']],
        ['Index Fund SIP', 15000, 'expense', 'Investment', `${ym}-08`, savAccId, ['sip', 'wealth']],
        ['Monthly Tech Salary', 85000, 'income', 'Salary', `${prevYm}-01`, mainAccId, ['salary']],
        ['Apartment Rent', 22000, 'expense', 'Bills', `${prevYm}-02`, mainAccId, ['rent']],
        ['Dining & Coffee', 3600, 'expense', 'Food', `${prevYm}-12`, mainAccId, ['dining']],
        ['Health Checkup', 2200, 'expense', 'Health', `${prevYm}-18`, mainAccId, ['medical']]
      ];
      for (const [desc, amt, type, cat, dt, accId, tags] of sampleTxns) {
        await client.query(
          `INSERT INTO transactions (user_id, description, amount, type, category, date, account_id, tags, original_amount, original_currency, exchange_rate)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'INR',1)`,
          [userId, desc, amt, type, cat, dt, accId, tags, amt]
        );
      }

      const budgets = [['Food', 8000], ['Transport', 4000], ['Bills', 26000], ['Entertainment', 3000], ['Shopping', 5000]];
      for (const [cat, lim] of budgets) {
        await client.query(
          `INSERT INTO budgets (user_id, category, monthly_limit) VALUES ($1,$2,$3) ON CONFLICT (user_id, category) DO NOTHING`,
          [userId, cat, lim]
        );
      }

      await client.query(
        `INSERT INTO goals (user_id, name, target, saved, target_date) VALUES ($1, 'Emergency Fund', 300000, 120000, $2), ($1, 'Japan Trip', 150000, 45000, $3)`,
        [userId, `${y + 1}-06-01`, `${y + 1}-11-15`]
      );

      await client.query(
        `INSERT INTO recurring (user_id, description, amount, type, category, frequency, next_date, account_id, currency, original_amount, original_currency, exchange_rate)
         VALUES ($1, 'Apartment Rent', 22000, 'expense', 'Bills', 'monthly', $2, $3, 'INR', 22000, 'INR', 1),
                ($1, 'Netflix Premium', 649, 'expense', 'Entertainment', 'monthly', $4, $3, 'INR', 649, 'INR', 1),
                ($1, 'Monthly Tech Salary', 85000, 'income', 'Salary', 'monthly', $2, $3, 'INR', 85000, 'INR', 1)`,
        [userId, `${y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`, mainAccId, `${y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-07`]
      );
    });
  } catch (err) {
    console.warn('Demo seed warning:', err.message);
  }
}

// ── Auth Routes ───────────────────────────────────────────────
router.post('/auth/register', registerLimiter, async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
  if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Invalid input types' });
  }
  if (name.trim().length === 0 || name.length > 100) return res.status(400).json({ error: 'Name must be between 1 and 100 characters' });
  if (email.length > 255) return res.status(400).json({ error: 'Email is too long' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email address' });
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: 'Password must be 8–72 characters, not a common weak password, and include a letter and a number' });
  }

  try {
    // Check existing (unit tests mock this to return { id: 1 } for duplicate email test)
    const existing = await db.get('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email.toLowerCase().trim()]);
    if (existing) return res.status(409).json({ error: 'Email already registered' });

    const hash = await bcrypt.hash(password, 10);
    // Direct INSERT with UNIQUE constraint on lower(email) prevents race-condition duplicates
    const user = await db.get(
      'INSERT INTO users (name, email, password, token_version) VALUES ($1, $2, $3, 1) RETURNING id, name, email, currency, theme, ai_consent, token_version',
      [name.trim(), email.toLowerCase().trim(), hash]
    );

    // Every user starts with one default account so the account picker is never empty
    await db.run(`INSERT INTO accounts (user_id, name, type, currency) VALUES ($1, 'Main Account', 'cash', 'INR')`, [user.id]);
    issueSession(res, user, req);
    res.status(201).json({ user });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ error: 'Email already registered' });
    }
    safeError(res, e, 'Register');
  }
});

router.post('/auth/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Email and password required' });
  }
  try {
    const user = await db.get('SELECT * FROM users WHERE LOWER(email)=LOWER($1)', [email.toLowerCase().trim()]);
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });
    const match = await bcrypt.compare(password, user.password);
    if (!match) return res.status(401).json({ error: 'Invalid email or password' });
    issueSession(res, user, req);
    res.json({ user: { id: user.id, name: user.name, email: user.email, currency: user.currency, theme: user.theme, timezone: user.timezone, ai_consent: Boolean(user.ai_consent) } });
  } catch (e) { safeError(res, e, 'Login'); }
});

// Demo Login (disabled by default in production, enabled only when ENABLE_DEMO=true)
router.post('/auth/demo', demoLimiter, async (req, res) => {
  if (process.env.ENABLE_DEMO !== 'true') {
    return res.status(403).json({ error: 'Demo account is disabled in this environment' });
  }
  const demoEmail = DEMO_EMAIL;
  const demoPassword = process.env.DEMO_PASSWORD;
  if (!demoPassword) {
    return res.status(500).json({ error: 'DEMO_PASSWORD environment variable is not configured' });
  }
  try {
    let user = await db.get('SELECT * FROM users WHERE email=$1', [demoEmail]);
    let shouldSeed = false;
    if (!user) {
      const hash = await bcrypt.hash(demoPassword, 10);
      user = await db.get(
        'INSERT INTO users (name, email, password, token_version) VALUES ($1, $2, $3, 1) RETURNING *',
        ['Demo User', demoEmail, hash]
      );
      await db.run(`INSERT INTO accounts (user_id, name, type, currency) VALUES ($1, 'Main Checking', 'bank', 'INR')`, [user.id]);
      shouldSeed = true;
    } else if (process.env.NODE_ENV !== 'test') {
      const cnt = await db.get('SELECT COUNT(*)::int as c FROM transactions WHERE user_id=$1', [user.id]);
      if (cnt && cnt.c === 0) shouldSeed = true;
    }
    if (shouldSeed && process.env.NODE_ENV !== 'test') {
      await seedDemoData(user.id, user.timezone);
    }
    issueSession(res, user, req);
    res.json({ user: { id: user.id, name: user.name, email: user.email, currency: user.currency, theme: user.theme, timezone: user.timezone, ai_consent: Boolean(user.ai_consent), is_demo: true } });
  } catch (e) { safeError(res, e, 'Demo login'); }
});

// Logout clears only the current device's session cookie; token_version is
// reserved for password change/reset so logging out one device doesn't boot all others.
router.post('/auth/logout', (req, res) => {
  clearSession(res);
  res.json({ success: true });
});

router.get('/auth/me', auth, async (req, res) => {
  try {
    const user = await db.get('SELECT id, name, email, currency, theme, timezone, ai_consent, created_at FROM users WHERE id=$1', [req.user.id]);
    res.json({ ...user, is_demo: isDemoUser(user) });
  } catch (e) { safeError(res, e, 'Get profile'); }
});

router.put('/auth/profile', auth, async (req, res) => {
  const { name, currency, theme, timezone, ai_consent } = req.body;
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 100)) {
    return res.status(400).json({ error: 'Name must be between 1 and 100 characters' });
  }
  if (currency !== undefined && !isSupportedCurrency(currency)) {
    return res.status(400).json({ error: 'Unsupported currency' });
  }
  if (theme !== undefined && !VALID_THEMES.has(theme)) {
    return res.status(400).json({ error: 'Theme must be light or dark' });
  }
  if (timezone !== undefined && !isValidTimezone(timezone)) {
    return res.status(400).json({ error: 'Invalid IANA timezone' });
  }
  if (ai_consent !== undefined && typeof ai_consent !== 'boolean') {
    return res.status(400).json({ error: 'ai_consent must be a boolean' });
  }
  try {
    const existing = await db.get('SELECT currency FROM users WHERE id=$1', [req.user.id]);
    const oldCurr = existing?.currency || '₹';
    const newCurr = currency || oldCurr;

    const fromCode = normalizeCurrency(oldCurr).code;
    const toCode = normalizeCurrency(newCurr).code;
    const needsConversion = Boolean(currency && fromCode !== toCode);

    const profileUpdateParams = [
      name ? name.trim() : null,
      currency || null,
      theme || null,
      timezone ? timezone.trim() : null,
      ai_consent !== undefined ? ai_consent : null,
      req.user.id
    ];
    const profileUpdateSql = `UPDATE users SET 
         name = COALESCE($1, name),
         currency = COALESCE($2, currency),
         theme = COALESCE($3, theme),
         timezone = COALESCE($4, timezone),
         ai_consent = COALESCE($5, ai_consent)
       WHERE id=$6`;

    // When changing base currency: atomically convert transactions, accounts,
    // budgets, goals, recurring rules, group expenses/splits, and user profile.
    if (needsConversion) {
      const txns = (await db.all('SELECT id, amount, original_amount, original_currency FROM transactions WHERE user_id=$1', [req.user.id])) || [];
      const accs = (await db.all('SELECT id, starting_balance, currency FROM accounts WHERE user_id=$1', [req.user.id])) || [];
      const budgets = (await db.all('SELECT id, monthly_limit FROM budgets WHERE user_id=$1', [req.user.id])) || [];
      const goals = (await db.all('SELECT id, target, saved FROM goals WHERE user_id=$1', [req.user.id])) || [];
      const recurringRules = (await db.all('SELECT id, amount, original_amount, original_currency, currency FROM recurring WHERE user_id=$1', [req.user.id])) || [];
      const groupExpenses = (await db.all(
        `SELECT ge.id, ge.amount FROM group_expenses ge JOIN groups g ON ge.group_id = g.id WHERE g.user_id=$1`,
        [req.user.id]
      )) || [];
      const groupSplits = (await db.all(
        `SELECT gs.id, gs.split_amount FROM group_splits gs JOIN group_expenses ge ON gs.expense_id = ge.id JOIN groups g ON ge.group_id = g.id WHERE g.user_id=$1`,
        [req.user.id]
      )) || [];

      await withTransaction(async (client) => {
        for (const t of txns) {
          const origAmt = (t.original_amount !== null && t.original_amount !== undefined)
            ? parseFloat(t.original_amount)
            : parseFloat(t.amount);
          const origCurr = t.original_currency ? normalizeCurrency(t.original_currency).code : fromCode;
          const conv = convertCurrency(origAmt, origCurr, toCode);
          await client.query(
            'UPDATE transactions SET amount=$1, exchange_rate=$2, original_amount=$3, original_currency=$4 WHERE id=$5',
            [conv.converted, conv.rate, origAmt, origCurr, t.id]
          );
        }
        for (const a of accs) {
          const accCode = a.currency ? normalizeCurrency(a.currency).code : fromCode;
          if (!a.currency || accCode === fromCode) {
            const conv = convertCurrency(parseFloat(a.starting_balance), fromCode, toCode);
            await client.query('UPDATE accounts SET starting_balance=$1, currency=$2 WHERE id=$3', [conv.converted, toCode, a.id]);
          }
        }
        for (const b of budgets) {
          const conv = convertCurrency(parseFloat(b.monthly_limit), fromCode, toCode);
          await client.query('UPDATE budgets SET monthly_limit=$1 WHERE id=$2', [conv.converted, b.id]);
        }
        for (const g of goals) {
          const convT = convertCurrency(parseFloat(g.target), fromCode, toCode);
          const convS = convertCurrency(parseFloat(g.saved), fromCode, toCode);
          await client.query('UPDATE goals SET target=$1, saved=$2 WHERE id=$3', [convT.converted, convS.converted, g.id]);
        }
        for (const r of recurringRules) {
          const origAmt = (r.original_amount !== null && r.original_amount !== undefined)
            ? parseFloat(r.original_amount)
            : parseFloat(r.amount);
          const origCurr = (r.original_currency || r.currency)
            ? normalizeCurrency(r.original_currency || r.currency).code
            : fromCode;
          const conv = convertCurrency(origAmt, origCurr, toCode);
          await client.query(
            'UPDATE recurring SET amount=$1, exchange_rate=$2, original_amount=$3, original_currency=$4, currency=$5 WHERE id=$6',
            [conv.converted, conv.rate, origAmt, origCurr, origCurr, r.id]
          );
        }
        for (const ge of groupExpenses) {
          const conv = convertCurrency(parseFloat(ge.amount), fromCode, toCode);
          await client.query('UPDATE group_expenses SET amount=$1 WHERE id=$2', [conv.converted, ge.id]);
        }
        for (const gs of groupSplits) {
          const conv = convertCurrency(parseFloat(gs.split_amount), fromCode, toCode);
          await client.query('UPDATE group_splits SET split_amount=$1 WHERE id=$2', [conv.converted, gs.id]);
        }
        await client.query(profileUpdateSql, profileUpdateParams);
      });
    } else {
      await db.run(profileUpdateSql, profileUpdateParams);
    }

    res.json({ success: true });
  } catch (e) { safeError(res, e, 'Update profile'); }
});

router.put('/auth/password', auth, credentialLimiter, async (req, res) => {
  if (req.isDemo || isDemoUser(req.user)) {
    return res.status(403).json({ error: 'Password change is disabled for the demo account' });
  }
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Both passwords required' });
  if (!isValidPassword(newPassword)) {
    return res.status(400).json({ error: 'New password must be 8–72 characters, not a common weak password, and include a letter and a number' });
  }
  try {
    const user = await db.get('SELECT * FROM users WHERE id=$1', [req.user.id]);
    const match = await bcrypt.compare(currentPassword, user.password);
    if (!match) return res.status(403).json({ error: 'Current password incorrect' });

    const newHash = await bcrypt.hash(newPassword, 10);
    // Incrementing token_version invalidates all other active sessions across devices
    const updated = await db.get(
      'UPDATE users SET password=$1, token_version = token_version + 1 WHERE id=$2 RETURNING *',
      [newHash, req.user.id]
    );
    // Issue refreshed cookie with bumped token_version for the current browser session
    issueSession(res, updated, req);
    res.json({ success: true, message: 'Password updated. Other sessions have been signed out.' });
  } catch (e) { safeError(res, e, 'Change password'); }
});

// Forgot Password - creates a single-use 30-min hashed reset token
router.post('/auth/forgot', forgotLimiter, async (req, res) => {
  const startedAt = Date.now();
  const { email } = req.body;
  if (!email || typeof email !== 'string' || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'Valid email required' });
  }

  // Demo user cannot be reset via forgot-password flow
  if (email.toLowerCase().trim() === DEMO_EMAIL) {
    return res.json({ message: 'If this email is registered, password reset instructions have been sent.' });
  }

  try {
    const user = await db.get('SELECT id FROM users WHERE LOWER(email)=LOWER($1)', [email.toLowerCase().trim()]);
    if (user) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 mins

      // Invalidate any older tokens for this user and prune expired tokens
      await db.run(`DELETE FROM password_resets WHERE user_id=$1 OR expires_at < NOW()`, [user.id]);
      await db.run(
        `INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
        [user.id, tokenHash, expiresAt]
      );

      // Always build reset URL from configured APP_URL (never trust Origin/Host headers)
      const resetUrl = `${APP_URL}/?reset=${rawToken}`;
      await sendPasswordResetEmail({ to: email.toLowerCase().trim(), resetUrl });
    }

    // Equalize response latency in non-test environments to prevent email enumeration by timing
    if (process.env.NODE_ENV !== 'test') {
      const elapsed = Date.now() - startedAt;
      if (elapsed < 150) await new Promise(r => setTimeout(r, 150 - elapsed));
    }

    // Always return uniform message to prevent user enumeration
    res.json({ message: 'If this email is registered, password reset instructions have been sent.' });
  } catch (e) { safeError(res, e, 'Forgot password'); }
});

// Reset Password - verifies single-use token and bumps token_version
router.post('/auth/reset', resetLimiter, async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword || typeof token !== 'string') return res.status(400).json({ error: 'Token and new password required' });
  if (!isValidPassword(newPassword)) {
    return res.status(400).json({ error: 'Password must be 8–72 characters, not a common weak password, and include a letter and a number' });
  }

  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const resetRecord = await db.get(
      `SELECT * FROM password_resets WHERE token_hash=$1 AND used=false AND expires_at > NOW()`,
      [tokenHash]
    );
    if (!resetRecord) {
      return res.status(400).json({ error: 'Invalid or expired password reset link' });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE users SET password=$1, token_version = token_version + 1 WHERE id=$2`,
        [newHash, resetRecord.user_id]
      );
      await client.query(`UPDATE password_resets SET used=true WHERE id=$1`, [resetRecord.id]);
      await client.query(`DELETE FROM password_resets WHERE user_id=$1 AND id<>$2`, [resetRecord.user_id, resetRecord.id]);
    });

    res.json({ success: true, message: 'Password has been reset successfully. Please login with your new password.' });
  } catch (e) {
    safeError(res, e, 'Reset password');
  }
});

// Delete account with mandatory password confirmation and database transaction
router.delete('/auth/account', auth, credentialLimiter, async (req, res) => {
  if (req.isDemo || isDemoUser(req.user)) {
    return res.status(403).json({ error: 'Account deletion is disabled for the demo account' });
  }
  const { password } = req.body || {};
  if (!password) {
    return res.status(400).json({ error: 'Password is required to delete your account' });
  }

  const client = await pool.connect();
  try {
    const userRes = await client.query('SELECT password FROM users WHERE id=$1', [req.user.id]);
    const user = userRes.rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });

    const match = await bcrypt.compare(password, user.password);
    if (!match) {
      return res.status(403).json({ error: 'Incorrect password. Account deletion cancelled for your security.' });
    }

    await client.query('BEGIN');
    await client.query('DELETE FROM users WHERE id=$1', [req.user.id]);
    await client.query('COMMIT');

    clearSession(res);
    res.json({ success: true, message: 'Account and associated data deleted' });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    safeError(res, e, 'Delete account');
  } finally {
    client.release();
  }
});

module.exports = router;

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
    const nextDate = new Date(Date.UTC(y, m, 1));
    const nextYm = `${nextDate.getUTCFullYear()}-${String(nextDate.getUTCMonth() + 1).padStart(2, '0')}`;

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
        [userId, `${nextYm}-01`, mainAccId, `${nextYm}-07`]
      );
    });
  } catch (err) {
    console.warn('Demo seed warning:', err.message);
  }
}

// ── Auth Routes ───────────────────────────────────────────────
router.get('/auth/config', (req, res) => {
  res.json({
    demoEnabled: process.env.ENABLE_DEMO === 'true',
    supportEmail: process.env.SUPPORT_EMAIL || null,
    supportUrl: process.env.SUPPORT_URL || null,
    backupRetentionDays: process.env.BACKUP_RETENTION_DAYS ? Number(process.env.BACKUP_RETENTION_DAYS) : null
  });
});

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

  const normalizedEmail = email.toLowerCase().trim();
  if (normalizedEmail === DEMO_EMAIL) {
    return res.status(403).json({ error: 'This email address is reserved for the demo account' });
  }

  try {
    // Check existing (unit tests mock this to return { id: 1 } for duplicate email test)
    const existing = await db.get('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [normalizedEmail]);
    if (existing) return res.status(409).json({ error: 'Email already registered' });

    const hash = await bcrypt.hash(password, 10);
    // Atomic user + default account creation so a partial failure never leaves an orphan user
    const user = await withTransaction(async (client) => {
      const uRes = await client.query(
        'INSERT INTO users (name, email, password, token_version) VALUES ($1, $2, $3, 1) RETURNING id, name, email, currency, theme, ai_consent, token_version',
        [name.trim(), normalizedEmail, hash]
      );
      const createdUser = uRes.rows[0];
      await client.query(
        `INSERT INTO accounts (user_id, name, type, currency) VALUES ($1, 'Main Account', 'cash', 'INR')`,
        [createdUser.id]
      );
      return createdUser;
    });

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
    let user = await db.get('SELECT * FROM users WHERE LOWER(email)=LOWER($1)', [demoEmail]);
    let shouldSeed = false;
    if (!user) {
      const hash = await bcrypt.hash(demoPassword, 10);
      user = await withTransaction(async (client) => {
        const uRes = await client.query(
          'INSERT INTO users (name, email, password, token_version) VALUES ($1, $2, $3, 1) RETURNING *',
          ['Demo User', demoEmail, hash]
        );
        const created = uRes.rows[0];
        await client.query(
          `INSERT INTO accounts (user_id, name, type, currency) VALUES ($1, 'Main Checking', 'bank', 'INR')`,
          [created.id]
        );
        return created;
      });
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

    // Read user currency and all convertible records INSIDE the transaction with
    // row-level lock on the user so concurrent edits cannot be overwritten, and
    // convert from stored original amounts/currencies for lossless round-trips.
    await withTransaction(async (client) => {
      const existingRes = await client.query('SELECT currency FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
      const existing = existingRes.rows?.[0];
      const oldCurr = existing?.currency || '₹';
      const newCurr = currency || oldCurr;

      const fromCode = normalizeCurrency(oldCurr).code;
      const toCode = normalizeCurrency(newCurr).code;
      const needsConversion = Boolean(currency && fromCode !== toCode);

      if (needsConversion) {
        const txns = (await client.query(
          'SELECT id, amount, original_amount, original_currency FROM transactions WHERE user_id=$1 FOR UPDATE',
          [req.user.id]
        )).rows || [];
        const accs = (await client.query(
          'SELECT id, starting_balance, currency, original_starting_balance, original_currency FROM accounts WHERE user_id=$1 FOR UPDATE',
          [req.user.id]
        )).rows || [];
        const budgets = (await client.query(
          'SELECT id, monthly_limit, original_limit, original_currency FROM budgets WHERE user_id=$1 FOR UPDATE',
          [req.user.id]
        )).rows || [];
        const goals = (await client.query(
          'SELECT id, target, saved, original_target, original_saved, original_currency FROM goals WHERE user_id=$1 FOR UPDATE',
          [req.user.id]
        )).rows || [];
        const recurringRules = (await client.query(
          'SELECT id, amount, original_amount, original_currency, currency FROM recurring WHERE user_id=$1 FOR UPDATE',
          [req.user.id]
        )).rows || [];
        const groupExpenses = (await client.query(
          `SELECT ge.id, ge.amount, ge.original_amount, ge.original_currency
           FROM group_expenses ge JOIN groups g ON ge.group_id = g.id WHERE g.user_id=$1 FOR UPDATE OF ge`,
          [req.user.id]
        )).rows || [];
        const groupSplits = (await client.query(
          `SELECT gs.id, gs.expense_id, gs.split_amount, gs.original_split_amount, gs.original_currency
           FROM group_splits gs JOIN group_expenses ge ON gs.expense_id = ge.id JOIN groups g ON ge.group_id = g.id
           WHERE g.user_id=$1 ORDER BY gs.id ASC FOR UPDATE OF gs`,
          [req.user.id]
        )).rows || [];

        if (txns.length > 0) {
          const ids = [];
          const amounts = [];
          const rates = [];
          const origAmounts = [];
          const origCurrs = [];
          for (const t of txns) {
            const origAmt = (t.original_amount !== null && t.original_amount !== undefined)
              ? parseFloat(t.original_amount)
              : parseFloat(t.amount);
            const origCurr = t.original_currency ? normalizeCurrency(t.original_currency).code : fromCode;
            const conv = convertCurrency(origAmt, origCurr, toCode);
            ids.push(t.id);
            amounts.push(conv.converted);
            rates.push(conv.rate);
            origAmounts.push(origAmt);
            origCurrs.push(origCurr);
          }
          // Set-based single UPDATE for all transactions to avoid O(N) round-trips on large accounts
          await client.query(
            `UPDATE transactions AS t
             SET amount = v.amount,
                 exchange_rate = v.rate,
                 original_amount = v.orig_amt,
                 original_currency = v.orig_curr
             FROM (
               SELECT * FROM UNNEST($1::int[], $2::numeric[], $3::numeric[], $4::numeric[], $5::text[])
               AS x(id, amount, rate, orig_amt, orig_curr)
             ) AS v
             WHERE t.id = v.id AND t.user_id = $6`,
            [ids, amounts, rates, origAmounts, origCurrs, req.user.id]
          );
        }
        for (const a of accs) {
          const accCode = a.currency ? normalizeCurrency(a.currency).code : fromCode;
          if (!a.currency || accCode === fromCode) {
            const origBal = (a.original_starting_balance !== null && a.original_starting_balance !== undefined)
              ? parseFloat(a.original_starting_balance)
              : parseFloat(a.starting_balance);
            const origCurr = a.original_currency ? normalizeCurrency(a.original_currency).code : fromCode;
            const conv = convertCurrency(origBal, origCurr, toCode);
            await client.query(
              'UPDATE accounts SET starting_balance=$1, currency=$2, original_starting_balance=$3, original_currency=$4 WHERE id=$5',
              [conv.converted, toCode, origBal, origCurr, a.id]
            );
          }
        }
        for (const b of budgets) {
          const origLimit = (b.original_limit !== null && b.original_limit !== undefined)
            ? parseFloat(b.original_limit)
            : parseFloat(b.monthly_limit);
          const origCurr = b.original_currency ? normalizeCurrency(b.original_currency).code : fromCode;
          const conv = convertCurrency(origLimit, origCurr, toCode);
          await client.query(
            'UPDATE budgets SET monthly_limit=$1, original_limit=$2, original_currency=$3 WHERE id=$4',
            [conv.converted, origLimit, origCurr, b.id]
          );
        }
        for (const g of goals) {
          const origTarget = (g.original_target !== null && g.original_target !== undefined)
            ? parseFloat(g.original_target)
            : parseFloat(g.target);
          const origSaved = (g.original_saved !== null && g.original_saved !== undefined)
            ? parseFloat(g.original_saved)
            : parseFloat(g.saved);
          const origCurr = g.original_currency ? normalizeCurrency(g.original_currency).code : fromCode;
          const convT = convertCurrency(origTarget, origCurr, toCode);
          const convS = convertCurrency(origSaved, origCurr, toCode);
          await client.query(
            'UPDATE goals SET target=$1, saved=$2, original_target=$3, original_saved=$4, original_currency=$5 WHERE id=$6',
            [convT.converted, convS.converted, origTarget, origSaved, origCurr, g.id]
          );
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

        const splitsByExpense = new Map();
        for (const gs of groupSplits) {
          if (!splitsByExpense.has(gs.expense_id)) splitsByExpense.set(gs.expense_id, []);
          splitsByExpense.get(gs.expense_id).push(gs);
        }

        for (const ge of groupExpenses) {
          const origExpAmt = (ge.original_amount !== null && ge.original_amount !== undefined)
            ? parseFloat(ge.original_amount)
            : parseFloat(ge.amount);
          const origExpCurr = ge.original_currency ? normalizeCurrency(ge.original_currency).code : fromCode;
          const convExp = convertCurrency(origExpAmt, origExpCurr, toCode);
          await client.query(
            'UPDATE group_expenses SET amount=$1, original_amount=$2, original_currency=$3 WHERE id=$4',
            [convExp.converted, origExpAmt, origExpCurr, ge.id]
          );

          const expSplits = splitsByExpense.get(ge.id) || [];
          if (!expSplits.length) continue;

          if (origExpCurr === toCode) {
            for (const gs of expSplits) {
              const origSplitAmt = (gs.original_split_amount !== null && gs.original_split_amount !== undefined)
                ? parseFloat(gs.original_split_amount)
                : parseFloat(gs.split_amount);
              const origSplitCurr = gs.original_currency ? normalizeCurrency(gs.original_currency).code : origExpCurr;
              await client.query(
                'UPDATE group_splits SET split_amount=$1, original_split_amount=$2, original_currency=$3 WHERE id=$4',
                [origSplitAmt, origSplitAmt, origSplitCurr, gs.id]
              );
            }
          } else {
            // Largest-remainder apportionment in integer cents guarantees the
            // converted splits always sum exactly to the converted expense total.
            const targetCents = Math.round(convExp.converted * 100);
            const parts = expSplits.map((gs) => {
              const origSplitAmt = (gs.original_split_amount !== null && gs.original_split_amount !== undefined)
                ? parseFloat(gs.original_split_amount)
                : parseFloat(gs.split_amount);
              const origSplitCurr = gs.original_currency ? normalizeCurrency(gs.original_currency).code : origExpCurr;
              const exactCents = origSplitAmt * convExp.rate * 100;
              const floorCents = Math.floor(exactCents);
              return { gs, origSplitAmt, origSplitCurr, floorCents, rem: exactCents - floorCents };
            });
            let diff = targetCents - parts.reduce((s, p) => s + p.floorCents, 0);
            if (diff > 0) {
              const order = [...parts].sort((a, b) => b.rem - a.rem);
              for (let k = 0; k < diff; k++) {
                order[k % order.length].floorCents += 1;
              }
            } else if (diff < 0) {
              const order = [...parts].sort((a, b) => a.rem - b.rem);
              let remToSubtract = -diff;
              for (let k = 0; k < order.length && remToSubtract > 0; k++) {
                if (order[k].floorCents > 0) {
                  order[k].floorCents -= 1;
                  remToSubtract--;
                }
              }
            }
            for (const p of parts) {
              await client.query(
                'UPDATE group_splits SET split_amount=$1, original_split_amount=$2, original_currency=$3 WHERE id=$4',
                [p.floorCents / 100, p.origSplitAmt, p.origSplitCurr, p.gs.id]
              );
            }
          }
        }
      }

      await client.query(profileUpdateSql, profileUpdateParams);
    });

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

  const normalizedEmail = email.toLowerCase().trim();
  const equalizeLatency = async () => {
    if (process.env.NODE_ENV !== 'test') {
      const elapsed = Date.now() - startedAt;
      if (elapsed < 200) await new Promise(r => setTimeout(r, 200 - elapsed));
    }
  };

  // Demo user cannot be reset via forgot-password flow
  if (normalizedEmail === DEMO_EMAIL) {
    await equalizeLatency();
    return res.json({ message: 'If this email is registered, password reset instructions have been sent.' });
  }

  try {
    const user = await db.get('SELECT id FROM users WHERE LOWER(email)=LOWER($1)', [normalizedEmail]);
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

      // Always build reset URL from configured APP_URL (never trust Origin/Host headers).
      // Dispatch asynchronously so external email API latency cannot leak whether the email exists.
      const resetUrl = `${APP_URL}/?reset=${rawToken}`;
      Promise.resolve()
        .then(() => sendPasswordResetEmail({ to: normalizedEmail, resetUrl }))
        .catch(err => console.error('Async password reset email error:', err.message));
    }

    await equalizeLatency();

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

router.seedDemoData = seedDemoData;
module.exports = router;

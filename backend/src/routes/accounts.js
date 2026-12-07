const express = require('express');
const { auth } = require('../middleware/auth');
const { db } = require('../db');
const { safeError, parsePositiveIntId, isValidAmount, HEX_COLOR_RE } = require('../utils');
const { normalizeCurrency, isSupportedCurrency, getExchangeRate, convertCurrency } = require('../services/currency');
const router = express.Router();

// ── Accounts ──────────────────────────────────────────────────
const ACCOUNT_TYPES = ['cash', 'bank', 'credit_card', 'wallet', 'other'];

// Balance is computed on read in each account's own currency (starting_balance
// + net transactions converted to the account's currency), never cached.
// Uses a single grouped query to avoid N+1 round-trips.
router.get('/accounts', auth, async (req, res) => {
  try {
    const userBase = normalizeCurrency(req.user?.currency || 'INR');
    const accounts = await db.all(
      'SELECT * FROM accounts WHERE user_id=$1 ORDER BY archived ASC, created_at ASC',
      [req.user.id]
    );

    const groupedRows = accounts.length
      ? await db.all(
        `SELECT account_id, type, original_currency,
                COALESCE(SUM(amount), 0) AS base_sum,
                COALESCE(SUM(COALESCE(original_amount, amount)), 0) AS orig_sum
         FROM transactions
         WHERE user_id=$1 AND account_id IS NOT NULL
         GROUP BY account_id, type, original_currency`,
        [req.user.id]
      )
      : [];

    const txByAccount = new Map();
    for (const row of (groupedRows || [])) {
      if (!txByAccount.has(row.account_id)) txByAccount.set(row.account_id, []);
      txByAccount.get(row.account_id).push(row);
    }

    const result = accounts.map(a => {
      const accCurrency = normalizeCurrency(a.currency || userBase.code);
      const rateToBase = (accCurrency.code === userBase.code) ? 1.0 : getExchangeRate(accCurrency.code, userBase.code);

      let netInAccCurrency = 0;
      const rows = txByAccount.get(a.id) || [];
      for (const r of rows) {
        const sign = r.type === 'income' ? 1 : -1;
        const origCurrCode = r.original_currency ? normalizeCurrency(r.original_currency).code : userBase.code;
        let delta;
        if (origCurrCode === accCurrency.code) {
          delta = parseFloat(r.orig_sum || 0);
        } else if (accCurrency.code === userBase.code) {
          delta = parseFloat(r.base_sum || 0);
        } else {
          delta = convertCurrency(parseFloat(r.base_sum || 0), userBase.code, accCurrency.code).converted;
        }
        netInAccCurrency += sign * delta;
      }

      const rawBalance = Number(a.starting_balance) + netInAccCurrency;
      const balance = Math.round(rawBalance * 100) / 100;
      const baseBalance = accCurrency.code === userBase.code
        ? balance
        : Math.round(balance * rateToBase * 100) / 100;

      return {
        ...a,
        currency: accCurrency.code,
        currency_symbol: accCurrency.symbol,
        starting_balance: Number(a.starting_balance),
        balance,
        base_balance: baseBalance,
        rate_to_base: rateToBase
      };
    });
    res.json(result);
  } catch (e) { safeError(res, e, 'List accounts'); }
});

router.post('/accounts', auth, async (req, res) => {
  try {
    const { name, type, starting_balance, color, currency } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Account name required' });
    if (name.trim().length > 100) return res.status(400).json({ error: 'Account name is too long' });
    if (type !== undefined && !ACCOUNT_TYPES.includes(type)) {
      return res.status(400).json({ error: 'Invalid account type' });
    }
    const accType = ACCOUNT_TYPES.includes(type) ? type : 'cash';
    let startBalVal = 0;
    if (starting_balance !== undefined && starting_balance !== null && starting_balance !== '') {
      if (!isValidAmount(starting_balance, { allowZero: true, allowNegative: true })) {
        return res.status(400).json({ error: 'Invalid starting balance' });
      }
      startBalVal = parseFloat(starting_balance);
    }
    if (color !== undefined && color !== null && color !== '' && !HEX_COLOR_RE.test(String(color))) {
      return res.status(400).json({ error: 'Invalid color hex code (expected #RRGGBB)' });
    }
    const safeColor = (color && HEX_COLOR_RE.test(String(color))) ? String(color) : '#6366f1';
    if (currency !== undefined && currency !== null && currency !== '' && !isSupportedCurrency(currency)) {
      return res.status(400).json({ error: 'Unsupported currency' });
    }
    const accCurr = normalizeCurrency(currency || req.user?.currency || 'INR');
    const userBase = normalizeCurrency(req.user?.currency || 'INR');
    const rateToBase = accCurr.code === userBase.code ? 1.0 : getExchangeRate(accCurr.code, userBase.code);
    const row = await db.get(
      'INSERT INTO accounts (user_id,name,type,starting_balance,color,currency,original_starting_balance,original_currency) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [req.user.id, name.trim(), accType, startBalVal, safeColor, accCurr.code, startBalVal, accCurr.code]
    );
    const bal = Number(row.starting_balance);
    res.status(201).json({
      ...row,
      currency: accCurr.code,
      currency_symbol: accCurr.symbol,
      starting_balance: bal,
      balance: bal,
      base_balance: accCurr.code === userBase.code ? bal : Math.round(bal * rateToBase * 100) / 100,
      rate_to_base: rateToBase
    });
  } catch (e) { safeError(res, e, 'Create account'); }
});

router.put('/accounts/:id', auth, async (req, res) => {
  try {
    const accountId = parsePositiveIntId(req.params.id);
    if (!accountId) return res.status(400).json({ error: 'Invalid account ID' });

    const { name, type, starting_balance, color, archived, currency } = req.body;
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 100))
      return res.status(400).json({ error: 'Invalid account name' });
    if (type !== undefined && !ACCOUNT_TYPES.includes(type))
      return res.status(400).json({ error: 'Invalid account type' });
    const accType = type !== undefined ? type : undefined;
    let startBal;
    if (starting_balance !== undefined) {
      if (!isValidAmount(starting_balance, { allowZero: true, allowNegative: true })) {
        return res.status(400).json({ error: 'Invalid starting balance' });
      }
      startBal = parseFloat(starting_balance);
    }
    if (color !== undefined && color !== null && color !== '' && !HEX_COLOR_RE.test(String(color))) {
      return res.status(400).json({ error: 'Invalid color hex code (expected #RRGGBB)' });
    }
    const safeColor = color !== undefined ? (color ? String(color) : '#6366f1') : undefined;
    if (archived !== undefined && typeof archived !== 'boolean') {
      return res.status(400).json({ error: 'archived must be a boolean' });
    }
    if (currency !== undefined && !isSupportedCurrency(currency)) {
      return res.status(400).json({ error: 'Unsupported currency' });
    }
    const accCurr = currency !== undefined ? normalizeCurrency(currency).code : undefined;
    const row = await db.get(
      `UPDATE accounts SET
         name=COALESCE($1,name), type=COALESCE($2,type),
         starting_balance=COALESCE($3,starting_balance), color=COALESCE($4,color),
         archived=COALESCE($5,archived), currency=COALESCE($6,currency),
         original_starting_balance=COALESCE($3,original_starting_balance),
         original_currency=COALESCE($6,original_currency,currency)
       WHERE id=$7 AND user_id=$8 RETURNING *`,
      [name?.trim(), accType, startBal, safeColor, archived, accCurr, accountId, req.user.id]
    );
    if (!row) return res.status(404).json({ error: 'Account not found' });
    res.json({ ...row, starting_balance: Number(row.starting_balance) });
  } catch (e) { safeError(res, e, 'Update account'); }
});

// Deleting an account never deletes its transactions — the FK is
// ON DELETE SET NULL, so they simply become unassigned ("No account")
// and stay fully visible in history, exports, and reports.
router.delete('/accounts/:id', auth, async (req, res) => {
  try {
    const accountId = parsePositiveIntId(req.params.id);
    if (!accountId) return res.status(400).json({ error: 'Invalid account ID' });
    const result = await db.run('DELETE FROM accounts WHERE id=$1 AND user_id=$2', [accountId, req.user.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Account not found' });
    res.json({ success: true });
  } catch (e) { safeError(res, e, 'Delete account'); }
});

module.exports = router;

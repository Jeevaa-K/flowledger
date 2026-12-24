const express = require('express');
const { auth } = require('../middleware/auth');
const { db, withTransaction } = require('../db');
const { safeError, toDateString, isValidIsoDate, isValidAmount, parsePositiveIntId, getUserToday } = require('../utils');
const { normalizeCurrency } = require('../services/currency');
const router = express.Router();

// ── Goals ─────────────────────────────────────────────────────
// Frontend maps target_date <-> "date" and target/saved as numbers;
// mapRow keeps that translation in one place.
function mapGoalRow(g) {
  return { id: g.id, name: g.name, target: Number(g.target), saved: Number(g.saved), date: toDateString(g.target_date) };
}

router.get('/goals', auth, async (req, res) => {
  try {
    const rows = await db.all('SELECT * FROM goals WHERE user_id=$1 ORDER BY created_at ASC', [req.user.id]);
    res.json(rows.map(mapGoalRow));
  } catch (e) { safeError(res, e, 'List goals'); }
});

router.post('/goals', auth, async (req, res) => {
  try {
    const { name, target, saved, date } = req.body;
    if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
      return res.status(400).json({ error: 'Goal name required (max 100 chars)' });
    }
    if (!isValidAmount(target)) return res.status(400).json({ error: 'Invalid target amount' });
    const targetNum = parseFloat(target);

    let savedVal = 0;
    if (saved !== undefined && saved !== null && saved !== '') {
      if (!isValidAmount(saved, { allowZero: true })) {
        return res.status(400).json({ error: 'Invalid saved amount' });
      }
      savedVal = parseFloat(saved);
    }
    if (savedVal > targetNum) {
      return res.status(400).json({ error: 'Saved amount cannot exceed target amount' });
    }
    if (date !== undefined && date !== null && date !== '' && !isValidIsoDate(date)) {
      return res.status(400).json({ error: 'Invalid target date (expected YYYY-MM-DD)' });
    }

    const userCurrCode = normalizeCurrency(req.user?.currency || 'INR').code;
    const row = await db.get(
      'INSERT INTO goals (user_id,name,target,saved,target_date,original_target,original_saved,original_currency) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [req.user.id, name.trim(), targetNum, savedVal, date || null, targetNum, savedVal, userCurrCode]
    );
    res.status(201).json(mapGoalRow(row));
  } catch (e) { safeError(res, e, 'Create goal'); }
});

router.put('/goals/:id', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid goal ID' });

    const existing = await db.get('SELECT * FROM goals WHERE id=$1 AND user_id=$2', [id, req.user.id]);
    if (!existing) return res.status(404).json({ error: 'Goal not found' });

    const { name, target, saved, date } = req.body;
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 100)) {
      return res.status(400).json({ error: 'Goal name must be between 1 and 100 characters' });
    }
    if (target !== undefined && !isValidAmount(target)) {
      return res.status(400).json({ error: 'Invalid target amount' });
    }
    if (saved !== undefined && !isValidAmount(saved, { allowZero: true })) {
      return res.status(400).json({ error: 'Invalid saved amount' });
    }
    if (date !== undefined && date !== null && date !== '' && !isValidIsoDate(date)) {
      return res.status(400).json({ error: 'Invalid target date (expected YYYY-MM-DD)' });
    }

    const finalName = name !== undefined ? name.trim() : existing.name;
    const finalTarget = target !== undefined ? parseFloat(target) : Number(existing.target);
    const finalSaved = saved !== undefined ? parseFloat(saved) : Number(existing.saved);
    if (finalSaved > finalTarget) {
      return res.status(400).json({ error: 'Saved amount cannot exceed target amount' });
    }

    // Explicitly support clearing target_date when date is "" or null
    const hasDateProp = Object.prototype.hasOwnProperty.call(req.body, 'date');
    const finalDate = hasDateProp ? (date || null) : existing.target_date;

    const amountUpdated = target !== undefined || saved !== undefined;
    const userCurrCode = normalizeCurrency(req.user?.currency || 'INR').code;
    const origTarget = amountUpdated ? finalTarget : (existing.original_target ?? finalTarget);
    const origSaved = amountUpdated ? finalSaved : (existing.original_saved ?? finalSaved);
    const origCurr = amountUpdated ? userCurrCode : (existing.original_currency || userCurrCode);

    const row = await db.get(
      `UPDATE goals SET name=$1, target=$2, saved=$3, target_date=$4,
         original_target=$5, original_saved=$6, original_currency=$7
       WHERE id=$8 AND user_id=$9 RETURNING *`,
      [finalName, finalTarget, finalSaved, finalDate, origTarget, origSaved, origCurr, id, req.user.id]
    );
    res.json(mapGoalRow(row));
  } catch (e) { safeError(res, e, 'Update goal'); }
});

router.delete('/goals/:id', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid goal ID' });
    const result = await db.run('DELETE FROM goals WHERE id=$1 AND user_id=$2', [id, req.user.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Goal not found' });
    res.json({ success: true });
  } catch (e) { safeError(res, e, 'Delete goal'); }
});

// Atomic goal deposit/withdrawal + optional ledger transaction (FL-01, FL-59)
router.post('/goals/:id/savings', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid goal ID' });

    const { mode = 'deposit', amount, log_txn = false, date, note, account_id, request_id } = req.body || {};
    if (!['deposit', 'withdraw'].includes(mode)) {
      return res.status(400).json({ error: 'Invalid mode (expected deposit or withdraw)' });
    }
    if (!isValidAmount(amount)) {
      return res.status(400).json({ error: 'Amount must be greater than 0' });
    }
    const delta = parseFloat(amount);
    const shouldLogTxn = Boolean(log_txn);
    const txnDate = (date && String(date).trim()) || getUserToday(req.user?.timezone);
    if (shouldLogTxn && !isValidIsoDate(txnDate)) {
      return res.status(400).json({ error: 'Invalid transaction date (expected YYYY-MM-DD)' });
    }
    if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 200)) {
      return res.status(400).json({ error: 'Note must be 200 characters or fewer' });
    }
    let reqId = null;
    if (request_id !== undefined && request_id !== null && request_id !== '') {
      if (typeof request_id !== 'string' || request_id.length > 128) {
        return res.status(400).json({ error: 'Invalid request_id' });
      }
      reqId = request_id.trim();
    }

    let parsedAccId = null;
    if (shouldLogTxn && account_id !== undefined && account_id !== null && account_id !== '') {
      parsedAccId = parsePositiveIntId(account_id);
      if (!parsedAccId) return res.status(400).json({ error: 'Invalid account_id' });
    }

    const userCurrCode = normalizeCurrency(req.user?.currency || 'INR').code;

    const result = await withTransaction(async (client) => {
      if (reqId) {
        await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
        const existingReq = await client.query(
          'SELECT goal_id, response_json FROM goal_savings_requests WHERE user_id=$1 AND request_id=$2',
          [req.user.id, reqId]
        );
        if (existingReq.rows && existingReq.rows[0]) {
          if (Number(existingReq.rows[0].goal_id) !== id) {
            return { status: 409, body: { error: 'request_id already used for a different goal' } };
          }
          return { status: 200, body: existingReq.rows[0].response_json };
        }
      }

      const goalRes = await client.query(
        'SELECT * FROM goals WHERE id=$1 AND user_id=$2 FOR UPDATE',
        [id, req.user.id]
      );
      const goal = goalRes.rows && goalRes.rows[0];
      if (!goal) return { status: 404, body: { error: 'Goal not found' } };

      const currentSaved = Number(goal.saved) || 0;
      const target = Number(goal.target) || 0;

      if (mode === 'withdraw' && delta > currentSaved + 1e-9) {
        return { status: 400, body: { error: 'Cannot withdraw more than saved balance' } };
      }

      const newSaved = mode === 'deposit'
        ? Math.round((currentSaved + delta) * 100) / 100
        : Math.max(0, Math.round((currentSaved - delta) * 100) / 100);

      if (mode === 'deposit' && target > 0 && newSaved > target + 1e-9) {
        return { status: 400, body: { error: 'Saved amount cannot exceed target amount' } };
      }

      let resolvedAccId = null;
      if (shouldLogTxn && parsedAccId) {
        const accRes = await client.query(
          'SELECT id FROM accounts WHERE id=$1 AND user_id=$2',
          [parsedAccId, req.user.id]
        );
        if (!accRes.rows || !accRes.rows[0]) {
          return { status: 400, body: { error: 'Account not found' } };
        }
        resolvedAccId = accRes.rows[0].id;
      }

      const updatedGoalRes = await client.query(
        `UPDATE goals SET saved=$1, original_target=$2, original_saved=$3, original_currency=$4
         WHERE id=$5 AND user_id=$6 RETURNING *`,
        [newSaved, target, newSaved, userCurrCode, id, req.user.id]
      );
      const updatedGoal = updatedGoalRes.rows[0];

      let createdTxn = null;
      if (shouldLogTxn) {
        const cleanNote = note ? note.trim() : '';
        const txnDesc = cleanNote || (mode === 'deposit' ? `Savings: ${goal.name}` : `Withdrawal: ${goal.name}`);
        const txnType = mode === 'deposit' ? 'expense' : 'income';
        const txnCategory = mode === 'deposit' ? 'Investment' : 'Savings';
        const txnRes = await client.query(
          `INSERT INTO transactions
             (user_id, description, amount, type, category, date, account_id, original_amount, original_currency, exchange_rate)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1) RETURNING *`,
          [req.user.id, txnDesc, delta, txnType, txnCategory, txnDate, resolvedAccId, delta, userCurrCode]
        );
        createdTxn = txnRes.rows[0];
      }

      const payload = { goal: mapGoalRow(updatedGoal), transaction: createdTxn };
      if (reqId) {
        await client.query(
          `INSERT INTO goal_savings_requests (user_id, goal_id, request_id, response_json)
           VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, request_id) DO NOTHING`,
          [req.user.id, id, reqId, JSON.stringify(payload)]
        );
      }
      return { status: 200, body: payload };
    });

    return res.status(result.status).json(result.body);
  } catch (e) { safeError(res, e, 'Goal savings'); }
});

module.exports = router;

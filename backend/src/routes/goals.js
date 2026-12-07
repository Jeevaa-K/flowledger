const express = require('express');
const { auth } = require('../middleware/auth');
const { db } = require('../db');
const { safeError, toDateString, isValidIsoDate, isValidAmount, parsePositiveIntId } = require('../utils');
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

    const userCurrCode = normalizeCurrency(req.user?.currency || 'INR').code;
    const origTarget = target !== undefined ? finalTarget : (existing.original_target ?? finalTarget);
    const origSaved = saved !== undefined ? finalSaved : (existing.original_saved ?? finalSaved);
    const origCurr = (target !== undefined || saved !== undefined) ? userCurrCode : (existing.original_currency || userCurrCode);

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

module.exports = router;

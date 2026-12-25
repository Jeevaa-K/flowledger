const express = require('express');
const { auth } = require('../middleware/auth');
const { db, withTransaction } = require('../db');
const {
  safeError,
  sanitizeTags,
  getUserToday,
  toDateString,
  isValidIsoDate,
  isValidAmount,
  parsePositiveIntId
} = require('../utils');
const { normalizeCurrency, convertCurrency, isSupportedCurrency } = require('../services/currency');
const { addPeriod } = require('../jobs/recurring');
const router = express.Router();

// Allowlist of valid frequency values — rejects typos / unexpected strings
// before they reach the cron job.
const VALID_FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'];

const KNOWN_SUBS = [
  'netflix', 'spotify', 'prime', 'amazon prime', 'youtube', 'disney', 'hotstar',
  'apple', 'icloud', 'google', 'google one', 'gym', 'fitness', 'rent', 'wifi',
  'broadband', 'airtel', 'jio', 'vi', 'adobe', 'chatgpt', 'openai', 'github',
  'dropbox', 'audible', 'hulu', 'electricity', 'water', 'gas', 'maintenance',
  'newspaper', 'times prime', 'swiggy one', 'zomato gold', 'uber pass', 'playstation', 'xbox'
];
const KNOWN_SUB_REGEXES = KNOWN_SUBS.map(sub => new RegExp(`\\b${sub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'));

// ── Recurring ─────────────────────────────────────────────────
router.get('/recurring', auth, async (req, res) => {
  try { res.json(await db.all('SELECT * FROM recurring WHERE user_id=$1 ORDER BY next_date ASC', [req.user.id])); }
  catch (e) { safeError(res, e, 'List recurring'); }
});

router.get('/recurring/detect', auth, async (req, res) => {
  try {
    const existing = await db.all('SELECT LOWER(description) as desc_lower FROM recurring WHERE user_id=$1', [req.user.id]);
    const existingSet = new Set(existing.map(e => (e.desc_lower || '').trim()));

    // Fetch up to 2000 transactions so yearly subscriptions across multiple years can be detected
    const txns = await db.all(
      'SELECT id, description, amount, type, category, date FROM transactions WHERE user_id=$1 ORDER BY date DESC LIMIT 2000',
      [req.user.id]
    );

    // Group by normalized merchant/description so variable utility bills (within reasonable tolerance) are detected
    const groups = {};
    for (const t of txns) {
      if (!t.description || !t.amount) continue;
      const amt = parseFloat(t.amount);
      if (!Number.isFinite(amt) || amt <= 0) continue;
      const cleanDesc = t.description.trim();
      const norm = cleanDesc.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!norm) continue;

      const groupKey = `${norm}___${t.type || 'expense'}`;
      if (!groups[groupKey]) {
        groups[groupKey] = {
          norm,
          originalDesc: cleanDesc,
          type: t.type || 'expense',
          category: t.category || 'Other',
          entries: []
        };
      }
      groups[groupKey].entries.push({ ...t, numAmount: amt });
    }

    const detected = [];
    const todayStr = getUserToday(req.user?.timezone);

    for (const group of Object.values(groups)) {
      if (group.entries.length < 3) continue;

      const isAlreadyTracked = [...existingSet].some(ex => group.norm.includes(ex) || ex.includes(group.norm));
      if (isAlreadyTracked) continue;

      // Sort chronologically and check amount consistency (allow up to 35% variance for variable utility bills)
      const sorted = [...group.entries].sort((a, b) => toDateString(a.date).localeCompare(toDateString(b.date)));
      const amounts = sorted.map(e => e.numAmount);
      const minAmt = Math.min(...amounts);
      const maxAmt = Math.max(...amounts);
      if (minAmt <= 0 || maxAmt > minAmt * 1.35) continue;

      const uniqueDates = [...new Set(sorted.map(e => toDateString(e.date)))].filter(Boolean);
      if (uniqueDates.length < 3) continue;

      const dateObjs = uniqueDates.map(d => new Date(`${d}T00:00:00Z`));
      const gaps = [];
      for (let i = 0; i < dateObjs.length - 1; i++) {
        gaps.push(Math.round((dateObjs[i + 1] - dateObjs[i]) / (1000 * 60 * 60 * 24)));
      }

      const cadences = [
        { name: 'weekly', target: 7, margin: 3 },
        { name: 'monthly', target: 30, margin: 4 },
        { name: 'yearly', target: 365, margin: 5 }
      ];

      let detectedFrequency = null;
      for (const c of cadences) {
        if (gaps.every(gap => Math.abs(gap - c.target) <= c.margin)) {
          detectedFrequency = c.name;
          break;
        }
      }
      if (!detectedFrequency) continue;

      const isKnownSub = KNOWN_SUB_REGEXES.some(re => re.test(group.norm));
      const latestTxn = sorted[sorted.length - 1];
      const latestDateStr = toDateString(latestTxn.date);
      const anchorDay = parseInt(latestDateStr.slice(8, 10), 10) || 1;

      let nextDate = addPeriod(latestDateStr, detectedFrequency, anchorDay);
      let safety = 0;
      while (nextDate.toISOString().slice(0, 10) < todayStr && safety < 365) {
        safety++;
        nextDate = addPeriod(nextDate, detectedFrequency, anchorDay);
      }

      const category = (group.category && group.category !== 'Other')
        ? group.category
        : (isKnownSub ? 'Entertainment' : 'Bills');

      detected.push({
        description: group.originalDesc,
        amount: Math.round(latestTxn.numAmount * 100) / 100,
        type: group.type,
        category,
        frequency: detectedFrequency,
        next_date: nextDate.toISOString().slice(0, 10),
        last_paid_date: latestDateStr,
        occurrences: sorted.length,
        is_known_service: isKnownSub
      });
    }

    detected.sort((a, b) => (b.is_known_service ? 1 : 0) - (a.is_known_service ? 1 : 0) || b.occurrences - a.occurrences);
    res.json(detected.slice(0, 10));
  } catch (e) {
    safeError(res, e, 'Detect recurring subscriptions');
  }
});

router.post('/recurring', auth, async (req, res) => {
  try {
    const { description, amount, type, category, frequency, next_date, account_id, currency, tags } = req.body;
    if (!description || amount === undefined || !type || !category || !frequency || !next_date)
      return res.status(400).json({ error: 'All fields required' });
    if (typeof description !== 'string' || !description.trim() || description.trim().length > 500) {
      return res.status(400).json({ error: 'Description must be 1 to 500 characters' });
    }
    if (typeof category !== 'string' || !category.trim() || category.trim().length > 60) {
      return res.status(400).json({ error: 'Category must be 1 to 60 characters' });
    }
    if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
    if (!VALID_FREQUENCIES.includes(frequency)) return res.status(400).json({ error: 'Invalid frequency' });
    if (!isValidIsoDate(next_date)) return res.status(400).json({ error: 'Invalid next_date (expected YYYY-MM-DD)' });
    if (!isValidAmount(amount)) return res.status(400).json({ error: 'Invalid amount' });
    if (currency !== undefined && currency !== null && currency !== '' && !isSupportedCurrency(currency)) {
      return res.status(400).json({ error: 'Unsupported currency' });
    }

    let accId = null;
    if (account_id !== undefined && account_id !== null && account_id !== '') {
      const parsedAcc = parsePositiveIntId(account_id);
      if (!parsedAcc) return res.status(400).json({ error: 'Invalid account_id' });
      const acc = await db.get('SELECT id FROM accounts WHERE id=$1 AND user_id=$2', [parsedAcc, req.user.id]);
      if (!acc) return res.status(400).json({ error: 'Invalid account' });
      accId = acc.id;
    } else {
      const defAcc = await db.get('SELECT id FROM accounts WHERE user_id=$1 ORDER BY id ASC LIMIT 1', [req.user.id]);
      accId = defAcc?.id || null;
    }

    const cleanTags = sanitizeTags(tags || []);
    const userBase = normalizeCurrency(req.user?.currency || 'INR').code;
    const ruleCurr = normalizeCurrency(currency || userBase).code;
    const origAmt = parseFloat(amount);
    const conv = convertCurrency(origAmt, ruleCurr, userBase);

    const anchorDay = parseInt(next_date.slice(8, 10), 10);
    const row = await db.get(
      `INSERT INTO recurring
         (user_id,description,amount,type,category,frequency,next_date,anchor_day,account_id,currency,original_amount,original_currency,exchange_rate,tags)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [req.user.id, description.trim(), conv.converted, type, category.trim(), frequency, next_date, anchorDay, accId, ruleCurr, origAmt, ruleCurr, conv.rate, cleanTags]
    );
    res.status(201).json(row);
  } catch (e) { safeError(res, e, 'Create recurring'); }
});

router.put('/recurring/:id', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid recurring ID' });

    const existing = await db.get('SELECT * FROM recurring WHERE id=$1 AND user_id=$2', [id, req.user.id]);
    if (!existing) return res.status(404).json({ error: 'Recurring transaction not found' });

    const { description, amount, type, category, frequency, next_date, active, account_id, currency, tags } = req.body;
    if (description !== undefined && (typeof description !== 'string' || !description.trim() || description.trim().length > 500)) {
      return res.status(400).json({ error: 'Description must be 1 to 500 characters' });
    }
    if (category !== undefined && (typeof category !== 'string' || !category.trim() || category.trim().length > 60)) {
      return res.status(400).json({ error: 'Category must be 1 to 60 characters' });
    }
    if (frequency !== undefined && !VALID_FREQUENCIES.includes(frequency)) {
      return res.status(400).json({ error: 'Invalid frequency' });
    }
    if (type !== undefined && !['income', 'expense'].includes(type)) {
      return res.status(400).json({ error: 'Invalid type' });
    }
    if (next_date !== undefined && !isValidIsoDate(next_date)) {
      return res.status(400).json({ error: 'Invalid next_date (expected YYYY-MM-DD)' });
    }
    if (amount !== undefined && !isValidAmount(amount)) {
      return res.status(400).json({ error: 'Invalid amount' });
    }
    if (currency !== undefined && currency !== null && currency !== '' && !isSupportedCurrency(currency)) {
      return res.status(400).json({ error: 'Unsupported currency' });
    }

    let accId = existing.account_id;
    if (account_id !== undefined) {
      if (account_id === null || account_id === '') {
        accId = null;
      } else {
        const parsedAcc = parsePositiveIntId(account_id);
        if (!parsedAcc) return res.status(400).json({ error: 'Invalid account_id' });
        const acc = await db.get('SELECT id FROM accounts WHERE id=$1 AND user_id=$2', [parsedAcc, req.user.id]);
        if (!acc) return res.status(400).json({ error: 'Invalid account' });
        accId = acc.id;
      }
    }

    const cleanTags = tags !== undefined ? sanitizeTags(tags) : existing.tags;
    const userBase = normalizeCurrency(req.user?.currency || 'INR').code;
    const hasCurrency = currency !== undefined && currency !== null && currency !== '';
    const curr = hasCurrency
      ? normalizeCurrency(currency).code
      : (currency === null || currency === ''
        ? userBase
        : normalizeCurrency(existing.original_currency || existing.currency || userBase).code);
    const origAmt = amount !== undefined
      ? parseFloat(amount)
      : parseFloat(existing.original_amount ?? existing.amount);
    const conv = convertCurrency(origAmt, curr, userBase);

    const existingNextStr = toDateString(existing.next_date);
    const newAnchorDay = (next_date && next_date !== existingNextStr)
      ? parseInt(next_date.slice(8, 10), 10)
      : (Number(existing.anchor_day) || (existingNextStr ? parseInt(existingNextStr.slice(8, 10), 10) : null));

    const row = await db.get(
      `UPDATE recurring SET 
         description = COALESCE($1, description),
         amount = $2,
         type = COALESCE($3, type),
         category = COALESCE($4, category),
         frequency = COALESCE($5, frequency),
         next_date = COALESCE($6, next_date),
         anchor_day = COALESCE($7, anchor_day),
         active = COALESCE($8, active),
         account_id = $9,
         currency = $10,
         original_amount = $11,
         original_currency = $12,
         exchange_rate = $13,
         tags = $14
       WHERE id=$15 AND user_id=$16 RETURNING *`,
      [
        description !== undefined ? description.trim() : null,
        conv.converted,
        type || null,
        category ? category.trim() : null,
        frequency || null,
        next_date || null,
        newAnchorDay,
        active !== undefined ? (active ? 1 : 0) : null,
        accId,
        curr,
        origAmt,
        curr,
        conv.rate,
        cleanTags,
        id,
        req.user.id
      ]
    );
    res.json(row);
  } catch (e) { safeError(res, e, 'Update recurring'); }
});

// Atomic quick-log of a recurring occurrence + advance next_date (FL-53, FL-54)
router.post('/recurring/:id/log', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid recurring ID' });

    const { date, account_id } = req.body || {};
    if (date !== undefined && date !== null && date !== '' && !isValidIsoDate(date)) {
      return res.status(400).json({ error: 'Invalid date (expected YYYY-MM-DD)' });
    }

    let overrideAccId = null;
    if (account_id !== undefined && account_id !== null && account_id !== '') {
      overrideAccId = parsePositiveIntId(account_id);
      if (!overrideAccId) return res.status(400).json({ error: 'Invalid account_id' });
    }

    const userBase = normalizeCurrency(req.user?.currency || 'INR').code;

    const result = await withTransaction(async (client) => {
      const ruleRes = await client.query(
        'SELECT * FROM recurring WHERE id=$1 AND user_id=$2 FOR UPDATE',
        [id, req.user.id]
      );
      const rule = ruleRes.rows && ruleRes.rows[0];
      if (!rule) return { status: 404, body: { error: 'Recurring rule not found' } };

      const currentNext = toDateString(rule.next_date);
      const txDate = (date && String(date).trim()) || currentNext || getUserToday(req.user?.timezone);

      // Prevent duplicate quick-log if next_date has already moved past this occurrence
      if (currentNext && txDate < currentNext) {
        return { status: 409, body: { error: 'This occurrence has already been logged or skipped' } };
      }

      let targetAccountId = overrideAccId || rule.account_id || null;
      if (targetAccountId) {
        const accRes = await client.query(
          'SELECT id FROM accounts WHERE id=$1 AND user_id=$2',
          [targetAccountId, req.user.id]
        );
        if (!accRes.rows || !accRes.rows[0]) {
          targetAccountId = null;
        }
      }
      if (!targetAccountId) {
        return { status: 400, body: { error: 'Please select an account for this recurring rule before logging' } };
      }

      const ruleCurr = normalizeCurrency(rule.original_currency || rule.currency || userBase).code;
      const origAmt = (rule.original_amount !== null && rule.original_amount !== undefined)
        ? parseFloat(rule.original_amount)
        : parseFloat(rule.amount);
      const storedRate = Number(rule.exchange_rate);
      const conv = (ruleCurr !== userBase && Number.isFinite(storedRate) && storedRate > 0)
        ? { converted: Math.round(origAmt * storedRate * 100) / 100, rate: storedRate }
        : convertCurrency(origAmt, ruleCurr, userBase);

      const txnRes = await client.query(
        `INSERT INTO transactions
           (user_id, description, amount, type, category, date, account_id, original_amount, original_currency, exchange_rate, tags, recurring_rule_id, recurring_occurrence_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (recurring_rule_id, recurring_occurrence_date)
         WHERE recurring_rule_id IS NOT NULL AND recurring_occurrence_date IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          req.user.id,
          rule.description,
          conv.converted,
          rule.type,
          rule.category,
          txDate,
          targetAccountId,
          origAmt,
          ruleCurr,
          conv.rate,
          rule.tags || [],
          rule.id,
          txDate
        ]
      );
      if (!txnRes.rows || !txnRes.rows[0]) {
        return { status: 409, body: { error: 'This occurrence has already been logged' } };
      }

      let updatedNext = currentNext;
      if (!currentNext || txDate >= currentNext) {
        const anchorDay = Number(rule.anchor_day) || (currentNext ? parseInt(currentNext.slice(8, 10), 10) : parseInt(txDate.slice(8, 10), 10));
        let nextCursor = new Date(`${currentNext || txDate}T00:00:00Z`);
        let guard = 0;
        while (nextCursor.toISOString().slice(0, 10) <= txDate && guard < 365) {
          guard++;
          nextCursor = addPeriod(nextCursor, rule.frequency, anchorDay);
        }
        updatedNext = nextCursor.toISOString().slice(0, 10);
        await client.query('UPDATE recurring SET next_date=$1 WHERE id=$2 AND user_id=$3', [updatedNext, id, req.user.id]);
      }

      return { status: 201, body: { transaction: txnRes.rows[0], next_date: updatedNext } };
    });

    return res.status(result.status).json(result.body);
  } catch (e) { safeError(res, e, 'Quick log recurring'); }
});

router.delete('/recurring/:id', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid recurring ID' });
    const result = await db.run('DELETE FROM recurring WHERE id=$1 AND user_id=$2', [id, req.user.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Recurring transaction not found' });
    res.json({ success: true });
  } catch (e) { safeError(res, e, 'Delete recurring'); }
});

module.exports = router;

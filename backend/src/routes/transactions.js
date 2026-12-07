const express = require('express');
const { auth } = require('../middleware/auth');
const { db, withTransaction } = require('../db');
const {
  safeError,
  sanitizeTags,
  toDateString,
  csvField,
  isValidIsoDate,
  isValidAmount,
  parsePositiveIntId,
  parseMonthYearQuery,
  getMonthDateRange,
  getUserToday,
  getUserYearMonth,
  buildTransactionFilters
} = require('../utils');
const { normalizeCurrency, convertCurrency, isSupportedCurrency } = require('../services/currency');
const router = express.Router();

// ── Transactions ──────────────────────────────────────────────
router.get('/transactions', auth, async (req, res) => {
  try {
    const { limit = 200, page } = req.query;
    const filter = buildTransactionFilters(req.query, req.user.id);
    if (filter.error) return res.status(400).json({ error: filter.error });
    const { where, params: p, orderBy, nextIndex: i } = filter;
    const pageSize = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);

    if (page) {
      const pageNum = Math.max(parseInt(page, 10) || 1, 1);
      const offset = (pageNum - 1) * pageSize;
      const countRow = await db.get(`SELECT COUNT(*) as c FROM transactions${where}`, p);
      const q = `SELECT * FROM transactions${where} ${orderBy} LIMIT $${i} OFFSET $${i + 1}`;
      const rows = await db.all(q, [...p, pageSize, offset]);
      res.setHeader('Access-Control-Expose-Headers', 'X-Total-Count');
      res.setHeader('X-Total-Count', countRow?.c || 0);
      return res.json(rows);
    }

    const q = `SELECT * FROM transactions${where} ${orderBy} LIMIT $${i}`;
    res.json(await db.all(q, [...p, pageSize]));
  } catch (e) { safeError(res, e, 'List transactions'); }
});

router.get('/transactions/export-csv', auth, async (req, res) => {
  try {
    const filter = buildTransactionFilters(req.query, req.user.id);
    if (filter.error) return res.status(400).json({ error: filter.error });
    const { where, params: p, orderBy } = filter;

    const MAX_EXPORT_ROWS = 50000;
    const rows = await db.all(
      `SELECT date, type, category, description, amount, original_amount, original_currency, notes, tags
       FROM transactions${where} ${orderBy} LIMIT ${MAX_EXPORT_ROWS + 1}`,
      p
    );
    const truncated = rows.length > MAX_EXPORT_ROWS;
    const exportRows = truncated ? rows.slice(0, MAX_EXPORT_ROWS) : rows;

    const todayStr = getUserToday(req.user?.timezone);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="transactions-${todayStr}.csv"`);
    res.setHeader('Access-Control-Expose-Headers', 'X-Export-Truncated');
    res.setHeader('X-Export-Truncated', truncated ? 'true' : 'false');

    const lines = ['Date,Type,Category,Description,Amount,OriginalAmount,OriginalCurrency,Notes,Tags'];
    for (const r of exportRows) {
      const tags = Array.isArray(r.tags) ? r.tags.join(';') : '';
      lines.push([
        csvField(toDateString(r.date)),
        csvField(r.type),
        csvField(r.category),
        csvField(r.description),
        r.amount,
        r.original_amount ?? r.amount,
        csvField(r.original_currency || ''),
        csvField(r.notes || ''),
        csvField(tags)
      ].join(','));
    }
    res.send('\uFEFF' + lines.join('\r\n'));
  } catch (e) {
    safeError(res, e, 'Export transactions CSV');
  }
});

// Single transaction by id — used by the Edit action so it always finds
// the row directly instead of searching a capped/paginated list.
router.get('/transactions/:id', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid transaction ID' });
    const row = await db.get('SELECT * FROM transactions WHERE id=$1 AND user_id=$2', [id, req.user.id]);
    if (!row) return res.status(404).json({ error: 'Transaction not found' });
    res.json(row);
  } catch (e) { safeError(res, e, 'Get transaction'); }
});

// Verifies account_id (if provided) belongs to this user before it's
// trusted in an INSERT/UPDATE.
async function resolveAccountId(accountId, userId) {
  if (accountId === undefined || accountId === null || accountId === '') return null;
  const parsedId = parsePositiveIntId(accountId);
  if (!parsedId) throw { status: 400, error: 'Invalid account' };
  const account = await db.get('SELECT id FROM accounts WHERE id=$1 AND user_id=$2', [parsedId, userId]);
  if (!account) throw { status: 400, error: 'Invalid account' };
  return account.id;
}

router.post('/transactions', auth, async (req, res) => {
  try {
    const { description, amount, type, category, date, account_id, tags, notes, currency, original_amount, exchange_rate } = req.body;
    if (!description || amount === undefined || !type || !category || !date)
      return res.status(400).json({ error: 'All fields required' });
    if (typeof description !== 'string' || !description.trim() || description.trim().length > 500) {
      return res.status(400).json({ error: 'Description must be 1 to 500 characters' });
    }
    if (typeof category !== 'string' || !category.trim() || category.trim().length > 60) {
      return res.status(400).json({ error: 'Category must be 1 to 60 characters' });
    }
    if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
    if (!isValidIsoDate(date)) return res.status(400).json({ error: 'Invalid date (expected YYYY-MM-DD)' });
    if (!isValidAmount(amount)) return res.status(400).json({ error: 'Invalid amount' });
    if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > 1000)) {
      return res.status(400).json({ error: 'Notes too long (max 1000 chars)' });
    }
    if (currency !== undefined && currency !== null && currency !== '' && !isSupportedCurrency(currency)) {
      return res.status(400).json({ error: 'Unsupported currency' });
    }

    const amt = parseFloat(amount);
    const accId = await resolveAccountId(account_id, req.user.id);

    // Multi-currency handling
    const userRow = await db.get('SELECT currency FROM users WHERE id=$1', [req.user.id]);
    const userBase = normalizeCurrency(userRow?.currency || req.user?.currency || 'INR');
    const inputCurr = currency ? normalizeCurrency(currency) : userBase;

    let baseAmount = amt;
    let origAmount = (original_amount !== undefined && original_amount !== null && isValidAmount(original_amount))
      ? parseFloat(original_amount)
      : amt;
    let rate = 1.0;

    if (inputCurr.code !== userBase.code) {
      if (exchange_rate !== undefined && exchange_rate !== null && exchange_rate !== '' && (!Number.isFinite(parseFloat(exchange_rate)) || parseFloat(exchange_rate) <= 0)) {
        return res.status(400).json({ error: 'Invalid exchange rate' });
      }
      const conv = convertCurrency(origAmount, inputCurr.code, userBase.code, exchange_rate);
      baseAmount = conv.converted;
      rate = conv.rate;
    } else if (exchange_rate && Number.isFinite(parseFloat(exchange_rate)) && parseFloat(exchange_rate) > 0) {
      rate = parseFloat(exchange_rate);
    }

    const row = await db.get(
      `INSERT INTO transactions (user_id,description,amount,type,category,date,account_id,tags,notes,original_amount,original_currency,exchange_rate)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [req.user.id, description.trim(), baseAmount, type, category.trim(), date, accId, sanitizeTags(tags), notes ? notes.trim() : null, origAmount, inputCurr.code, rate]
    );
    res.status(201).json(row);
  } catch (e) {
    if (e?.status) return res.status(e.status).json({ error: e.error });
    safeError(res, e, 'Create transaction');
  }
});

// ── Split Transactions (Multiple categories per receipt / bill) ───
router.post('/transactions/split', auth, async (req, res) => {
  try {
    const { description, total_amount, type = 'expense', date, account_id, tags = [], splits } = req.body;
    if (!description || total_amount === undefined || !date) {
      return res.status(400).json({ error: 'Description, total amount, and date are required' });
    }
    if (typeof description !== 'string' || !description.trim() || description.trim().length > 500) {
      return res.status(400).json({ error: 'Description must be 1 to 500 characters' });
    }
    if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
    if (!isValidIsoDate(date)) return res.status(400).json({ error: 'Invalid date (expected YYYY-MM-DD)' });
    if (!isValidAmount(total_amount)) return res.status(400).json({ error: 'Invalid total amount' });
    const totalAmt = parseFloat(total_amount);

    if (!Array.isArray(splits) || splits.length < 2) {
      return res.status(400).json({ error: 'Split transactions require at least 2 category parts' });
    }
    if (splits.length > 50) {
      return res.status(400).json({ error: 'Split transactions cannot exceed 50 parts' });
    }

    const userBase = normalizeCurrency(req.user?.currency || 'INR');
    const sym = userBase.symbol;

    // Validate each split part
    let sumAllocated = 0;
    for (const s of splits) {
      if (!s || typeof s !== 'object') {
        return res.status(400).json({ error: 'Each split part must be an object' });
      }
      if (!isValidAmount(s.amount)) {
        return res.status(400).json({ error: `Invalid amount for category "${s.category || 'Unknown'}"` });
      }
      if (!s.category || typeof s.category !== 'string' || !s.category.trim() || s.category.trim().length > 60) {
        return res.status(400).json({ error: 'Every split part must have a valid category (max 60 chars)' });
      }
      if (s.note !== undefined && s.note !== null && (typeof s.note !== 'string' || s.note.length > 500)) {
        return res.status(400).json({ error: 'Split part note too long (max 500 chars)' });
      }
      sumAllocated += parseFloat(s.amount);
    }

    // Tolerance check (within 0.05 for rounding)
    if (Math.abs(sumAllocated - totalAmt) > 0.05) {
      return res.status(400).json({
        error: `Sum of splits (${sym}${sumAllocated.toFixed(2)}) must equal total amount (${sym}${totalAmt.toFixed(2)})`
      });
    }

    const accId = await resolveAccountId(account_id, req.user.id);
    const splitId = 'split_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const baseTags = sanitizeTags(['split', ...(Array.isArray(tags) ? tags : [])]);

    const createdRows = await withTransaction(async (client) => {
      const rows = [];
      for (const s of splits) {
        const partAmt = parseFloat(s.amount);
        const partNote = s.note ? String(s.note).trim() : '';
        const partDesc = partNote ? `${description.trim()} (${partNote})` : `${description.trim()} [${s.category.trim()}]`;
        const partTags = partNote ? sanitizeTags([...baseTags, s.category.toLowerCase().replace(/[^a-z0-9]/g, '')]) : baseTags;

        const insertRes = await client.query(
          `INSERT INTO transactions (user_id, description, amount, type, category, date, account_id, tags, notes, split_id, original_amount, original_currency, exchange_rate)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1) RETURNING *`,
          [
            req.user.id,
            partDesc.slice(0, 500),
            partAmt,
            type,
            s.category.trim(),
            date,
            accId,
            partTags,
            (partNote || `Part of split bill "${description.trim()}" (${sym}${totalAmt})`).slice(0, 1000),
            splitId,
            partAmt,
            userBase.code
          ]
        );
        rows.push(insertRes.rows[0]);
      }
      return rows;
    });

    res.status(201).json({
      success: true,
      split_id: splitId,
      total_amount: totalAmt,
      count: createdRows.length,
      transactions: createdRows
    });
  } catch (e) {
    if (e?.status) return res.status(e.status).json({ error: e.error });
    safeError(res, e, 'Create split transaction');
  }
});

router.get('/transactions/split/:split_id', auth, async (req, res) => {
  try {
    const rows = await db.all(
      'SELECT * FROM transactions WHERE split_id=$1 AND user_id=$2 ORDER BY id ASC',
      [req.params.split_id, req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Split group not found' });
    const total = rows.reduce((acc, r) => acc + parseFloat(r.amount || 0), 0);
    res.json({ split_id: req.params.split_id, total_amount: total, count: rows.length, transactions: rows });
  } catch (e) { safeError(res, e, 'Get split group'); }
});

router.delete('/transactions/split/:split_id', auth, async (req, res) => {
  try {
    const result = await db.run(
      'DELETE FROM transactions WHERE split_id=$1 AND user_id=$2',
      [req.params.split_id, req.user.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Split group not found' });
    res.json({ success: true, deletedCount: result.rowCount });
  } catch (e) { safeError(res, e, 'Delete split group'); }
});

router.put('/transactions/:id', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid transaction ID' });

    const existing = await db.get('SELECT * FROM transactions WHERE id=$1 AND user_id=$2', [id, req.user.id]);
    if (!existing) return res.status(404).json({ error: 'Transaction not found' });

    const { description, amount, type, category, date, account_id, tags, notes, currency, original_amount, exchange_rate } = req.body;
    if (type !== undefined && !['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
    if (amount !== undefined && !isValidAmount(amount)) return res.status(400).json({ error: 'Invalid amount' });
    if (original_amount !== undefined && original_amount !== null && !isValidAmount(original_amount)) {
      return res.status(400).json({ error: 'Invalid original_amount' });
    }
    if (description !== undefined && (typeof description !== 'string' || !description.trim() || description.trim().length > 500)) {
      return res.status(400).json({ error: 'Description must be 1 to 500 characters' });
    }
    if (category !== undefined && (typeof category !== 'string' || !category.trim() || category.trim().length > 60)) {
      return res.status(400).json({ error: 'Category must be 1 to 60 characters' });
    }
    if (date !== undefined && !isValidIsoDate(date)) {
      return res.status(400).json({ error: 'Invalid date (expected YYYY-MM-DD)' });
    }
    if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > 1000)) {
      return res.status(400).json({ error: 'Notes too long (max 1000 chars)' });
    }
    if (currency !== undefined && currency !== null && currency !== '' && !isSupportedCurrency(currency)) {
      return res.status(400).json({ error: 'Unsupported currency' });
    }

    let amt = amount !== undefined ? parseFloat(amount) : parseFloat(existing.amount);
    const accId = account_id !== undefined ? await resolveAccountId(account_id, req.user.id) : existing.account_id;
    const tagsVal = tags !== undefined ? sanitizeTags(tags) : existing.tags;
    const finalDesc = description !== undefined ? description.trim() : existing.description;
    const finalType = type !== undefined ? type : existing.type;
    const finalCat = category !== undefined ? category.trim() : existing.category;
    const finalDate = date !== undefined ? date : existing.date;
    const finalNotes = notes !== undefined ? (notes ? notes.trim() : null) : existing.notes;

    const userRow = await db.get('SELECT currency FROM users WHERE id=$1', [req.user.id]);
    const userBase = normalizeCurrency(userRow?.currency || req.user?.currency || 'INR');

    const existingOrigCurr = existing.original_currency ? normalizeCurrency(existing.original_currency).code : userBase.code;
    const hasCurrency = currency !== undefined && currency !== null && currency !== '';
    let origCurr = hasCurrency
      ? normalizeCurrency(currency).code
      : (currency === null || currency === '' ? userBase.code : existingOrigCurr);
    let rate = exchange_rate !== undefined && exchange_rate !== null && exchange_rate !== ''
      ? parseFloat(exchange_rate)
      : (existing.exchange_rate ? parseFloat(existing.exchange_rate) : 1.0);
    if (!Number.isFinite(rate) || rate <= 0) rate = 1.0;

    let origAmt;
    if (currency !== undefined || original_amount !== undefined || exchange_rate !== undefined) {
      if (origCurr !== userBase.code) {
        origAmt = original_amount !== undefined
          ? parseFloat(original_amount)
          : (amount !== undefined ? parseFloat(amount) : parseFloat(existing.original_amount ?? existing.amount));
        const customRate = exchange_rate !== undefined && exchange_rate !== null && exchange_rate !== '' ? rate : null;
        const conv = convertCurrency(origAmt, origCurr, userBase.code, customRate);
        amt = conv.converted;
        rate = conv.rate;
      } else {
        rate = 1.0;
        origCurr = userBase.code;
        origAmt = amount !== undefined
          ? parseFloat(amount)
          : (original_amount !== undefined ? parseFloat(original_amount) : parseFloat(existing.amount));
        amt = origAmt;
      }
    } else if (amount !== undefined) {
      // Base amount edited directly without currency fields: keep original_amount consistent
      if (origCurr !== userBase.code && rate > 0) {
        origAmt = Math.round((amt / rate) * 100) / 100;
      } else {
        origCurr = userBase.code;
        origAmt = amt;
        rate = 1.0;
      }
    } else {
      origAmt = existing.original_amount !== null && existing.original_amount !== undefined
        ? parseFloat(existing.original_amount)
        : amt;
    }

    const row = await db.get(
      `UPDATE transactions SET description=$1,amount=$2,type=$3,category=$4,date=$5,
         account_id=$6, tags=$7, notes=$8, original_amount=$9, original_currency=$10, exchange_rate=$11
       WHERE id=$12 AND user_id=$13 RETURNING *`,
      [finalDesc, amt, finalType, finalCat, finalDate, accId, tagsVal, finalNotes, origAmt, origCurr, rate, id, req.user.id]
    );
    res.json(row);
  } catch (e) {
    if (e?.status) return res.status(e.status).json({ error: e.error });
    safeError(res, e, 'Update transaction');
  }
});

router.delete('/transactions/:id', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid transaction ID' });
    const result = await db.run('DELETE FROM transactions WHERE id=$1 AND user_id=$2', [id, req.user.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found' });
    res.json({ success: true });
  } catch (e) { safeError(res, e, 'Delete transaction'); }
});

router.post('/transactions/import', auth, async (req, res) => {
  const { transactions, account_id } = req.body;
  if (!Array.isArray(transactions) || !transactions.length)
    return res.status(400).json({ error: 'No transactions provided' });
  if (transactions.length > 5000) return res.status(400).json({ error: 'Too many rows in one import (max 5000)' });
  try {
    const accId = await resolveAccountId(account_id, req.user.id);
    const userBase = normalizeCurrency(req.user?.currency || 'INR');

    // Only pass valid ISO dates to PostgreSQL ANY($2::date[]) so one malformed
    // date in the uploaded file never throws a 500 and aborts the whole import.
    const validDates = [...new Set(transactions.map(t => t && t.date).filter(d => isValidIsoDate(d)))];
    const existingRows = validDates.length
      ? await db.all(
        `SELECT description,amount,type,category,date FROM transactions WHERE user_id=$1 AND date = ANY($2::date[])`,
        [req.user.id, validDates]
      )
      : [];

    // Count existing occurrences in DB rather than blocking duplicates inside the
    // same file: 3 genuine same-day coffees in a new CSV all import, while
    // re-importing the same CSV file still skips those 3 already-stored rows.
    const dupKey = (desc, amt, type, cat, dt) => `${desc}|${Number(amt)}|${type}|${cat}|${dt}`;
    const existingCounts = new Map();
    for (const r of existingRows) {
      const k = dupKey(r.description, r.amount, r.type, r.category, toDateString(r.date));
      existingCounts.set(k, (existingCounts.get(k) || 0) + 1);
    }

    const result = await withTransaction(async (client) => {
      let imported = 0, skipped = 0, invalid = 0;
      for (const t of transactions) {
        if (!t || typeof t !== 'object') { invalid++; continue; }
        if (!t.description || typeof t.description !== 'string' || !t.description.trim()) { invalid++; continue; }
        if (!t.category || typeof t.category !== 'string' || !t.category.trim()) { invalid++; continue; }
        if (!['income', 'expense'].includes(t.type)) { invalid++; continue; }
        if (!isValidIsoDate(t.date)) { invalid++; continue; }
        if (!isValidAmount(t.amount)) { invalid++; continue; }

        const amt = parseFloat(t.amount);
        const description = t.description.trim().slice(0, 500);
        const category = t.category.trim().slice(0, 60);
        const key = dupKey(description, amt, t.type, category, t.date);
        const remainingExisting = existingCounts.get(key) || 0;
        if (remainingExisting > 0) {
          existingCounts.set(key, remainingExisting - 1);
          skipped++;
          continue;
        }

        await client.query(
          `INSERT INTO transactions (user_id,description,amount,type,category,date,account_id,original_amount,original_currency,exchange_rate)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1)`,
          [req.user.id, description, amt, t.type, category, t.date, accId, amt, userBase.code]
        );
        imported++;
      }
      return { imported, skipped, invalid };
    });
    res.json({ success: true, imported: result.imported, skipped: result.skipped, invalid: result.invalid });
  } catch (e) {
    if (e?.status) return res.status(e.status).json({ error: e.error });
    safeError(res, e, 'Import transactions');
  }
});

// ── Summary ───────────────────────────────────────────────────
router.get('/summary', auth, async (req, res) => {
  try {
    const tz = req.user?.timezone || 'Asia/Kolkata';
    let dateFilter = '';
    const p = [req.user.id];
    if (req.query.month !== undefined || req.query.year !== undefined) {
      const parsed = parseMonthYearQuery(req.query, tz);
      if (parsed.error) return res.status(400).json({ error: parsed.error });
      const { start, end } = getMonthDateRange(parsed.ym);
      dateFilter = `AND date >= $2 AND date <= $3`;
      p.push(start, end);
    }

    const incRow = await db.get(`SELECT COALESCE(SUM(amount),0) as t FROM transactions WHERE user_id=$1 AND type='income' ${dateFilter}`, p);
    const expRow = await db.get(`SELECT COALESCE(SUM(amount),0) as t FROM transactions WHERE user_id=$1 AND type='expense' ${dateFilter}`, p);
    const inc = parseFloat(incRow?.t || 0);
    const exp = parseFloat(expRow?.t || 0);

    const byCategory = await db.all(
      `SELECT category, SUM(amount) as total, COUNT(*) as count FROM transactions WHERE user_id=$1 AND type='expense' ${dateFilter} GROUP BY category ORDER BY total DESC`, p
    );
    const topDaysRows = await db.all(
      `SELECT date, SUM(amount) as total FROM transactions WHERE user_id=$1 AND type='expense' ${dateFilter} GROUP BY date ORDER BY total DESC LIMIT 7`, p
    );
    const topDays = (topDaysRows || []).map(r => ({ date: toDateString(r.date), total: parseFloat(r.total || 0) }));
    const monthlyTrend = await db.all(
      `SELECT TO_CHAR(date,'YYYY-MM') as month,
       SUM(CASE WHEN type='income' THEN amount ELSE 0 END) as income,
       SUM(CASE WHEN type='expense' THEN amount ELSE 0 END) as expense
       FROM transactions WHERE user_id=$1 GROUP BY TO_CHAR(date,'YYYY-MM') ORDER BY month DESC LIMIT 6`,
      [req.user.id]
    );
    // Exclude the partial current month from the 3-month expense forecast average
    const currentMonthStart = `${getUserYearMonth(tz)}-01`;
    let last3 = await db.all(
      `SELECT TO_CHAR(date,'YYYY-MM') as month, SUM(CASE WHEN type='expense' THEN amount ELSE 0 END) as expense
       FROM transactions WHERE user_id=$1 AND date < $2 GROUP BY TO_CHAR(date,'YYYY-MM') ORDER BY month DESC LIMIT 3`,
      [req.user.id, currentMonthStart]
    );
    if (!last3.length) {
      last3 = await db.all(
        `SELECT TO_CHAR(date,'YYYY-MM') as month, SUM(CASE WHEN type='expense' THEN amount ELSE 0 END) as expense
         FROM transactions WHERE user_id=$1 GROUP BY TO_CHAR(date,'YYYY-MM') ORDER BY month DESC LIMIT 3`,
        [req.user.id]
      );
    }
    const forecastExpense = last3.length ? Math.round(last3.reduce((s, r) => s + parseFloat(r.expense), 0) / last3.length) : 0;
    const savingsRate = inc > 0 ? Number((((inc - exp) / inc) * 100).toFixed(1)) : 0;
    res.json({ income: inc, expense: exp, balance: inc - exp, savingsRate, byCategory, topDays, monthlyTrend, forecastExpense });
  } catch (e) { safeError(res, e, 'Summary'); }
});

module.exports = router;

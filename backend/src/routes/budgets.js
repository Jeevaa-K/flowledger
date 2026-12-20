const express = require('express');
const { auth } = require('../middleware/auth');
const { aiLimiter } = require('../middleware/security');
const { db, withTransaction } = require('../db');
const {
  safeError,
  createMonthlyCache,
  getUserToday,
  getUserYearMonth,
  getMonthDateRange,
  isValidAmount,
  parsePositiveIntId,
  normalizeCategory
} = require('../utils');
const { STANDARD_CATEGORIES } = require('../constants/categories');
const { normalizeCurrency, convertCurrency } = require('../services/currency');
const { groq, createGroqCompletion, cleanLLMOutput, hasAiConsent } = require('../services/ai');
const router = express.Router();
const budgetSummaryCache = createMonthlyCache();

// ── Budgets ───────────────────────────────────────────────────
router.get('/budgets', auth, async (req, res) => {
  try {
    const month = getUserYearMonth(req.user?.timezone);
    const { start, end } = getMonthDateRange(month);
    const budgets = await db.all('SELECT * FROM budgets WHERE user_id=$1', [req.user.id]);
    const spentRows = budgets.length
      ? await db.all(
        `SELECT category, COALESCE(SUM(amount),0) as t
         FROM transactions
         WHERE user_id=$1 AND type='expense' AND date >= $2 AND date <= $3
         GROUP BY category`,
        [req.user.id, start, end]
      )
      : [];
    const spentByCat = new Map();
    for (const r of (spentRows || [])) {
      const canon = normalizeCategory(r.category, STANDARD_CATEGORIES, r.category);
      spentByCat.set(canon, (spentByCat.get(canon) || 0) + parseFloat(r.t || 0));
    }

    const result = budgets.map(b => {
      const canon = normalizeCategory(b.category, STANDARD_CATEGORIES, b.category);
      const spent = spentByCat.get(canon) || 0;
      const limit = parseFloat(b.monthly_limit || 0);
      return {
        ...b,
        monthly_limit: limit,
        spent,
        percent: limit > 0 ? Math.round((spent / limit) * 100) : 0
      };
    });
    res.json(result);
  } catch (e) { safeError(res, e, 'List budgets'); }
});

router.post('/budgets', auth, async (req, res) => {
  try {
    const { category, monthly_limit } = req.body;
    if (!category || typeof category !== 'string' || !category.trim() || category.trim().length > 60) {
      return res.status(400).json({ error: 'Category must be 1 to 60 characters' });
    }
    if (!isValidAmount(monthly_limit)) return res.status(400).json({ error: 'Invalid limit' });
    const limit = parseFloat(monthly_limit);
    const cleanCat = normalizeCategory(category.trim(), STANDARD_CATEGORIES, category.trim());
    const userCurrCode = normalizeCurrency(req.user?.currency || 'INR').code;
    const row = await db.get(
      `INSERT INTO budgets (user_id,category,monthly_limit,original_limit,original_currency)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (user_id,category) DO UPDATE
         SET monthly_limit=$3, original_limit=$4, original_currency=$5
       RETURNING *`,
      [req.user.id, cleanCat, limit, limit, userCurrCode]
    );
    res.status(201).json({ ...(row || {}), monthly_limit: Number(row?.monthly_limit ?? limit), success: true });
  } catch (e) { safeError(res, e, 'Save budget'); }
});

router.delete('/budgets/:id', auth, async (req, res) => {
  try {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid budget ID' });
    const result = await db.run('DELETE FROM budgets WHERE id=$1 AND user_id=$2', [id, req.user.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Budget not found' });
    res.json({ success: true });
  } catch (e) { safeError(res, e, 'Delete budget'); }
});

// ── AI Budget Auto-Suggestions & Bulk Apply ─────────────────────
router.get('/budgets/suggest', auth, aiLimiter, async (req, res) => {
  try {
    const userId = req.user.id;
    const userCurr = normalizeCurrency(req.user?.currency || 'INR');
    const sym = userCurr.symbol;
    const loc = userCurr.locale || 'en-US';
    const tz = req.user?.timezone || 'Asia/Kolkata';
    const todayStr = getUserToday(tz);
    const currentMonth = todayStr.slice(0, 7);
    const currentMonthStart = `${currentMonth}-01`;
    const [curY, curM] = currentMonth.split('-').map(Number);
    const windowStartDate = new Date(Date.UTC(curY, curM - 4, 1));
    const windowStart = `${windowStartDate.getUTCFullYear()}-${String(windowStartDate.getUTCMonth() + 1).padStart(2, '0')}-01`;

    // 1. Existing user budgets
    const existingBudgets = await db.all('SELECT * FROM budgets WHERE user_id=$1', [userId]);
    const budgetMap = new Map();
    existingBudgets.forEach(b => budgetMap.set(b.category, b));

    // 2. Query completed months in the trailing 3-month window (user timezone),
    // excluding the partial current month so mid-month data never understates averages.
    const monthsRow = await db.all(
      `SELECT DISTINCT TO_CHAR(date, 'YYYY-MM') as month 
       FROM transactions 
       WHERE user_id=$1 AND type='expense' AND date >= $2 AND date < $3
       ORDER BY month DESC`,
      [userId, windowStart, currentMonthStart]
    );

    let effectiveMonths = monthsRow.length;
    let latestMonth = monthsRow[0]?.month || currentMonth;
    let catRows = [];

    if (effectiveMonths > 0) {
      const { start: latestStart, end: latestEnd } = getMonthDateRange(latestMonth);
      catRows = await db.all(
        `SELECT category,
                SUM(amount) as total_spent,
                COUNT(*) as tx_count,
                SUM(CASE WHEN date >= $4 AND date <= $5 THEN amount ELSE 0 END) as latest_month_spent
         FROM transactions
         WHERE user_id=$1 AND type='expense' AND date >= $2 AND date < $3
         GROUP BY category
         ORDER BY total_spent DESC`,
        [userId, windowStart, currentMonthStart, latestStart, latestEnd]
      );
    } else {
      // Brand-new user with no completed months yet: fall back to current month
      // (in user's timezone) or all-time history so they still receive suggestions.
      catRows = await db.all(
        `SELECT category, SUM(amount) as total_spent, COUNT(*) as tx_count, SUM(amount) as latest_month_spent
         FROM transactions
         WHERE user_id=$1 AND type='expense' AND date >= $2 AND date <= $3
         GROUP BY category
         ORDER BY total_spent DESC`,
        [userId, currentMonthStart, todayStr]
      );
      effectiveMonths = 1;
      if (catRows.length === 0) {
        const allMonthsRow = await db.all(
          `SELECT DISTINCT TO_CHAR(date, 'YYYY-MM') as month
           FROM transactions WHERE user_id=$1 AND type='expense'`,
          [userId]
        );
        const allTimeCatRows = await db.all(
          `SELECT category, SUM(amount) as total_spent, COUNT(*) as tx_count, SUM(amount) as latest_month_spent
           FROM transactions
           WHERE user_id=$1 AND type='expense'
           GROUP BY category
           ORDER BY total_spent DESC`,
          [userId]
        );
        if (allTimeCatRows.length > 0) {
          catRows = allTimeCatRows;
          effectiveMonths = Math.max(allMonthsRow.length, 1);
        }
      }
    }

    // Merge aliases (e.g. "groceries" -> "Food") so suggestions align with normalized budgets
    const mergedByCat = new Map();
    for (const row of catRows) {
      const normCat = normalizeCategory(row.category, STANDARD_CATEGORIES, row.category);
      const prev = mergedByCat.get(normCat) || { category: normCat, total_spent: 0, tx_count: 0, latest_month_spent: 0 };
      prev.total_spent += parseFloat(row.total_spent) || 0;
      prev.tx_count += parseInt(row.tx_count, 10) || 0;
      prev.latest_month_spent += parseFloat(row.latest_month_spent) || 0;
      mergedByCat.set(normCat, prev);
    }
    catRows = [...mergedByCat.values()].sort((a, b) => b.total_spent - a.total_spent);

    const scaleStarter = (inrAmt) => {
      if (userCurr.code === 'INR') return inrAmt;
      const converted = convertCurrency(inrAmt, 'INR', userCurr.code).converted;
      return Math.max(10, Math.round(converted / 10) * 10);
    };

    const standardStarter = [
      { category: 'Food', suggestedLimit: scaleStarter(5000), avgMonthlySpend: 0, reason: 'Starter benchmark for groceries, meals, and snacks.' },
      { category: 'Transport', suggestedLimit: scaleStarter(2500), avgMonthlySpend: 0, reason: 'Standard allowance for daily commute, fuel, and transit.' },
      { category: 'Shopping', suggestedLimit: scaleStarter(3000), avgMonthlySpend: 0, reason: 'Practical cap to curb impulse retail and lifestyle purchases.' },
      { category: 'Bills', suggestedLimit: scaleStarter(3500), avgMonthlySpend: 0, reason: 'Essential monthly reserve for utilities, broadband, and recharges.' },
      { category: 'Entertainment', suggestedLimit: scaleStarter(2000), avgMonthlySpend: 0, reason: 'Balanced allowance for movies, outings, and subscriptions.' }
    ];

    let suggestions = [];

    if (catRows.length === 0) {
      suggestions = standardStarter.map(s => {
        const existing = budgetMap.get(s.category);
        return {
          ...s,
          currentLimit: existing ? parseFloat(existing.monthly_limit) : null,
          budgetId: existing ? existing.id : null,
          trend: 'starter',
          txCount: 0
        };
      });
    } else {
      for (const row of catRows) {
        const cat = row.category;
        const total = parseFloat(row.total_spent) || 0;
        const avg = Math.round(total / effectiveMonths);
        const latest = parseFloat(row.latest_month_spent) || 0;

        // Suggested limit formula: add 12% headroom, rounded cleanly relative to magnitude
        const cushionRate = 1.12;
        const rawSuggested = avg * cushionRate;
        let suggestedLimit = rawSuggested;
        if (rawSuggested <= 200) {
          suggestedLimit = Math.ceil(rawSuggested / 10) * 10;
        } else if (rawSuggested <= 1000) {
          suggestedLimit = Math.ceil(rawSuggested / 50) * 50;
        } else if (rawSuggested <= 10000) {
          suggestedLimit = Math.ceil(rawSuggested / 100) * 100;
        } else {
          suggestedLimit = Math.ceil(rawSuggested / 500) * 500;
        }
        suggestedLimit = Math.max(suggestedLimit, userCurr.code === 'INR' ? 200 : 10);

        let trend = 'stable';
        if (latest > avg * 1.15) trend = 'increasing';
        else if (latest < avg * 0.85) trend = 'decreasing';

        const monthPhrase = `${effectiveMonths}-month`;
        let reason = '';
        if (trend === 'increasing') {
          reason = `Recent spend is trending higher than your ${monthPhrase} average of ${sym}${avg.toLocaleString(loc)}. This limit puts a disciplined ceiling on it.`;
        } else if (trend === 'decreasing') {
          reason = `Spending has cooled down recently. Locking in ${sym}${suggestedLimit.toLocaleString(loc)} protects your newfound savings.`;
        } else {
          reason = `Consistent ${monthPhrase} spending pace of ~${sym}${avg.toLocaleString(loc)}/mo. Includes a healthy 12% safety buffer.`;
        }

        const existing = budgetMap.get(cat);
        suggestions.push({
          category: cat,
          avgMonthlySpend: avg,
          latestMonthSpend: latest,
          suggestedLimit,
          currentLimit: existing ? parseFloat(existing.monthly_limit) : null,
          budgetId: existing ? existing.id : null,
          trend,
          reason,
          txCount: parseInt(row.tx_count, 10) || 0
        });
      }
    }

    const totalSuggested = suggestions.reduce((s, c) => s + c.suggestedLimit, 0);
    const totalCurrent = suggestions.reduce((s, c) => s + (c.currentLimit || 0), 0);
    const cacheKey = `${userId}:${userCurr.code}:${latestMonth}:${totalSuggested}:${totalCurrent}:${suggestions.length}`;

    let aiSummary = budgetSummaryCache.get(cacheKey, currentMonth) || '';
    if (!aiSummary && groq && hasAiConsent(req.user) && suggestions.length > 0 && catRows.length > 0) {
      try {
        const prompt = `You are an expert personal finance coach on FlowLedger.
User currency: ${userCurr.code} (${sym}).
Here are category budget suggestions based on actual user expense velocity:
${JSON.stringify(suggestions.map(s => ({
  cat: s.category,
  avg: s.avgMonthlySpend,
  suggested: s.suggestedLimit,
  current: s.currentLimit,
  trend: s.trend
})))}

Give a punchy, 2-sentence executive assessment of these budget limits using ${sym} and 1 actionable rule of thumb.
Do not use markdown headers (#). Keep it encouraging, numbers-focused, and under 80 words.`;

        const completion = await createGroqCompletion({
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 800,
          temperature: 0.6,
          disableReasoning: true
        });
        aiSummary = cleanLLMOutput(completion.choices[0]?.message?.content || '');
        if (aiSummary) budgetSummaryCache.set(cacheKey, currentMonth, aiSummary);
      } catch (err) {
        aiSummary = '';
      }
    }

    if (!aiSummary) {
      aiSummary = `Analyzed ${suggestions.length} spending categories over ${effectiveMonths} active month${effectiveMonths > 1 ? 's' : ''}. Applying these recommended caps will establish a balanced total monthly budget of ${sym}${totalSuggested.toLocaleString(loc)}.`;
    }

    res.json({
      suggestions,
      totalSuggested,
      totalCurrent,
      activeMonthsCount: effectiveMonths,
      aiSummary
    });
  } catch (e) {
    safeError(res, e, 'Suggest budgets');
  }
});

router.post('/budgets/apply-suggestions', auth, async (req, res) => {
  try {
    const { budgets } = req.body;
    if (!Array.isArray(budgets) || budgets.length === 0) {
      return res.status(400).json({ error: 'No budgets provided to apply' });
    }

    const userCurrCode = normalizeCurrency(req.user?.currency || 'INR').code;
    const normalizedMap = new Map();
    for (const b of budgets) {
      if (!b || typeof b.category !== 'string') continue;
      const rawCategory = b.category.trim();
      if (!rawCategory || rawCategory.length > 60) continue;
      if (!isValidAmount(b.monthly_limit)) continue;
      const category = normalizeCategory(rawCategory, STANDARD_CATEGORIES, rawCategory);
      const limit = parseFloat(b.monthly_limit);
      normalizedMap.set(category, limit);
    }

    if (normalizedMap.size === 0) {
      return res.status(400).json({ error: 'No valid budgets provided to apply' });
    }

    await withTransaction(async (client) => {
      for (const [category, limit] of normalizedMap.entries()) {
        await client.query(
          `INSERT INTO budgets (user_id, category, monthly_limit, original_limit, original_currency)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (user_id, category) DO UPDATE
             SET monthly_limit=$3, original_limit=$4, original_currency=$5`,
          [req.user.id, category, limit, limit, userCurrCode]
        );
      }
    });

    res.json({ success: true, count: normalizedMap.size });
  } catch (e) {
    safeError(res, e, 'Apply budget suggestions');
  }
});

module.exports = router;

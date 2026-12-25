const cron = require('node-cron');
const { pool, db, withTransaction } = require('../db');
const { getUserToday, toDateString } = require('../utils');
const { normalizeCurrency, convertCurrency } = require('../services/currency');

const RECURRING_LOCK_KEY = 918273645;

// Advances a date by one period in pure UTC, clamping to the last valid day of
// the target month instead of letting JS overflow (e.g. Jan 31 + 1 month
// becomes Feb 28/29, not Mar 3). anchorDay keeps March landing back on the 31st.
function addPeriod(dateInput, frequency, anchorDay) {
  const baseStr = typeof dateInput === 'string' ? dateInput.slice(0, 10) : dateInput.toISOString().slice(0, 10);
  const [y, m, d] = baseStr.split('-').map(Number);
  const day = anchorDay || d;

  if (frequency === 'daily') {
    return new Date(Date.UTC(y, m - 1, d + 1));
  }
  if (frequency === 'weekly') {
    return new Date(Date.UTC(y, m - 1, d + 7));
  }
  if (frequency === 'monthly' || frequency === 'yearly') {
    const monthsToAdd = frequency === 'monthly' ? 1 : 12;
    const targetMonthStart = new Date(Date.UTC(y, (m - 1) + monthsToAdd, 1));
    const lastDayOfTargetMonth = new Date(Date.UTC(
      targetMonthStart.getUTCFullYear(),
      targetMonthStart.getUTCMonth() + 1,
      0
    )).getUTCDate();
    return new Date(Date.UTC(
      targetMonthStart.getUTCFullYear(),
      targetMonthStart.getUTCMonth(),
      Math.min(day, lastDayOfTargetMonth)
    ));
  }
  return new Date(Date.UTC(y, m - 1, d + 1));
}

async function insertRecurringOccurrence(client, {
  userId,
  description,
  amount,
  type,
  category,
  date,
  accountId,
  originalAmount,
  originalCurrency,
  exchangeRate,
  tags,
  recurringRuleId,
  occurrenceDate
}) {
  return client.query(
    `INSERT INTO transactions
       (user_id, description, amount, type, category, date, account_id, original_amount, original_currency, exchange_rate, tags, recurring_rule_id, recurring_occurrence_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (recurring_rule_id, recurring_occurrence_date)
     WHERE recurring_rule_id IS NOT NULL AND recurring_occurrence_date IS NOT NULL
     DO NOTHING
     RETURNING *`,
    [
      userId,
      description,
      amount,
      type,
      category,
      date,
      accountId,
      originalAmount,
      originalCurrency,
      exchangeRate,
      tags || [],
      recurringRuleId,
      occurrenceDate
    ]
  );
}

async function processDueRecurring() {
  let lockClient = null;
  let hasLock = false;
  try {
    // Acquire a session-level PostgreSQL advisory lock so concurrent instances
    // never double-post recurring transactions.
    lockClient = await pool.connect();
    const lockRes = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [RECURRING_LOCK_KEY]);
    hasLock = Boolean(lockRes.rows[0]?.locked);
    if (!hasLock) {
      return;
    }

    const due = await db.all(`
      SELECT r.*, u.timezone, u.currency as user_currency
      FROM recurring r
      JOIN users u ON r.user_id = u.id
      WHERE r.active=1
    `);

    for (const r of due) {
      const today = getUserToday(r.timezone || 'Asia/Kolkata');
      const nextDateStr = toDateString(r.next_date);
      if (!nextDateStr || nextDateStr > today) continue;

      const anchorDay = Number(r.anchor_day) || parseInt(nextDateStr.slice(8, 10), 10);

      let targetAccountId = r.account_id;
      if (!targetAccountId) {
        const defAcc = await db.get(`SELECT id FROM accounts WHERE user_id=$1 ORDER BY id ASC LIMIT 1`, [r.user_id]);
        targetAccountId = defAcc?.id || null;
      }

      const ruleCurr = normalizeCurrency(r.original_currency || r.currency || r.user_currency || 'INR').code;
      const userBase = normalizeCurrency(r.user_currency || 'INR').code;
      const origAmt = (r.original_amount !== null && r.original_amount !== undefined)
        ? parseFloat(r.original_amount)
        : parseFloat(r.amount);
      const storedRate = Number(r.exchange_rate);
      // Policy: reuse the rule's explicit exchange_rate if set, otherwise convert using current service rates.
      const conv = (ruleCurr !== userBase && Number.isFinite(storedRate) && storedRate > 0)
        ? { converted: Math.round(origAmt * storedRate * 100) / 100, rate: storedRate, isFallback: false, isStale: false }
        : convertCurrency(origAmt, ruleCurr, userBase);
      if (conv.isFallback || conv.isStale) {
        console.warn(`Recurring FX warning (rule ${r.id}, ${ruleCurr}->${userBase}): using ${conv.rateSource} rate as of ${conv.rateAsOf}`);
      }

      // Wrap all due occurrences + next_date advancement in a single transaction
      // so a partial crash can never duplicate already-posted occurrences.
      await withTransaction(async (client) => {
        const lockedRuleRes = await client.query(
          'SELECT next_date, anchor_day FROM recurring WHERE id=$1 AND active=1 FOR UPDATE',
          [r.id]
        );
        const lockedNext = toDateString(lockedRuleRes.rows[0]?.next_date);
        if (!lockedNext || lockedNext > today) return;
        const effectiveAnchor = Number(lockedRuleRes.rows[0]?.anchor_day) || anchorDay;

        let currentDue = new Date(`${lockedNext}T00:00:00Z`);
        let iterations = 0;
        while (currentDue.toISOString().slice(0, 10) <= today && iterations < 365) {
          iterations++;
          const txDate = currentDue.toISOString().slice(0, 10);
          await insertRecurringOccurrence(client, {
            userId: r.user_id,
            description: r.description,
            amount: conv.converted,
            type: r.type,
            category: r.category,
            date: txDate,
            accountId: targetAccountId,
            originalAmount: origAmt,
            originalCurrency: ruleCurr,
            exchangeRate: conv.rate,
            tags: r.tags || [],
            recurringRuleId: r.id,
            occurrenceDate: txDate
          });
          currentDue = addPeriod(currentDue, r.frequency, effectiveAnchor);
        }

        await client.query('UPDATE recurring SET next_date=$1 WHERE id=$2', [currentDue.toISOString().slice(0, 10), r.id]);
      });
    }
    if (due.length) console.log(`Processed recurring checks across ${due.length} active rule(s)`);
  } catch (e) {
    console.error('Cron error:', e.message);
  } finally {
    if (lockClient) {
      if (hasLock) {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [RECURRING_LOCK_KEY]).catch(() => {});
      }
      lockClient.release();
    }
  }
}

// Runs immediately on startup (crucial for hosts that sleep like Render free tier)
// and hourly so users in any timezone get timely posting after their local midnight.
function startRecurringJob() {
  processDueRecurring().catch(err => console.error('Startup recurring job error:', err.message));
  cron.schedule('0 * * * *', processDueRecurring);
}

module.exports = { addPeriod, insertRecurringOccurrence, processDueRecurring, startRecurringJob };

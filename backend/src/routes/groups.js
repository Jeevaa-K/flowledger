const express = require('express');
const { auth } = require('../middleware/auth');
const { db, withTransaction } = require('../db');
const {
  safeError,
  getUserToday,
  isValidIsoDate,
  isValidAmount,
  parsePositiveIntId,
  EMAIL_RE
} = require('../utils');
const { normalizeCurrency } = require('../services/currency');
const router = express.Router();

// ── Group Expense Splitting API ────────────────────────────────

// 1. List all groups for the logged in user
router.get('/groups', auth, async (req, res) => {
  try {
    const groups = await db.all(
      `SELECT g.*,
              (SELECT COUNT(*)::int FROM group_members gm WHERE gm.group_id = g.id) as member_count,
              (SELECT COALESCE(SUM(ge.amount),0) FROM group_expenses ge WHERE ge.group_id = g.id AND ge.is_settlement=false) as total_expenses
       FROM groups g
       WHERE g.user_id = $1
       ORDER BY g.created_at DESC`,
      [req.user.id]
    );
    res.json(groups.map(g => ({
      ...g,
      member_count: Number(g.member_count || 0),
      total_expenses: Number(g.total_expenses || 0)
    })));
  } catch (e) {
    safeError(res, e, 'Get groups');
  }
});

// 2. Create a new group
router.post('/groups', auth, async (req, res) => {
  const { name, description, members } = req.body;
  if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
    return res.status(400).json({ error: 'Group name required (1 to 100 characters)' });
  }
  if (description !== undefined && description !== null && (typeof description !== 'string' || description.length > 500)) {
    return res.status(400).json({ error: 'Group description must be a string up to 500 characters' });
  }
  const memberList = Array.isArray(members)
    ? members.filter(m => typeof m === 'string' && m.trim()).map(m => m.trim().slice(0, 80))
    : [];

  try {
    const creatorUser = await db.get(`SELECT name, email FROM users WHERE id=$1`, [req.user.id]);

    const group = await withTransaction(async (client) => {
      const gRes = await client.query(
        `INSERT INTO groups (user_id, name, description) VALUES ($1, $2, $3) RETURNING *`,
        [req.user.id, name.trim(), (description || '').trim()]
      );
      const g = gRes.rows[0];

      // Add creator as first member ("You")
      await client.query(
        `INSERT INTO group_members (group_id, user_id, name, email) VALUES ($1, $2, $3, $4)`,
        [g.id, req.user.id, creatorUser.name + ' (You)', creatorUser.email]
      );

      for (const mName of memberList) {
        await client.query(
          `INSERT INTO group_members (group_id, name) VALUES ($1, $2)`,
          [g.id, mName]
        );
      }
      return g;
    });

    res.json({ success: true, group });
  } catch (e) {
    safeError(res, e, 'Create group');
  }
});

// 3. Get group details (members, expenses, balances & settlement rules)
router.get('/groups/:id', auth, async (req, res) => {
  const groupId = parsePositiveIntId(req.params.id);
  if (!groupId) return res.status(400).json({ error: 'Invalid group ID' });
  try {
    const group = await db.get(`SELECT * FROM groups WHERE id=$1 AND user_id=$2`, [groupId, req.user.id]);
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const members = await db.all(`SELECT * FROM group_members WHERE group_id=$1 ORDER BY id ASC`, [groupId]);

    const expenses = await db.all(
      `SELECT ge.*, gm.name as payer_name 
       FROM group_expenses ge 
       JOIN group_members gm ON ge.payer_id = gm.id 
       WHERE ge.group_id=$1 
       ORDER BY ge.date DESC, ge.id DESC`,
      [groupId]
    );

    const allSplits = expenses.length
      ? await db.all(
        `SELECT gs.*, gm.name as member_name
         FROM group_splits gs
         JOIN group_members gm ON gs.member_id = gm.id
         JOIN group_expenses ge ON gs.expense_id = ge.id
         WHERE ge.group_id=$1`,
        [groupId]
      )
      : [];

    const splitsByExpense = new Map();
    for (const s of allSplits) {
      if (!splitsByExpense.has(s.expense_id)) splitsByExpense.set(s.expense_id, []);
      splitsByExpense.get(s.expense_id).push(s);
    }
    for (const exp of expenses) {
      exp.splits = splitsByExpense.get(exp.id) || [];
    }

    const memberBalances = {};
    members.forEach(m => {
      memberBalances[m.id] = { id: m.id, name: m.name, paid: 0, share: 0, net: 0 };
    });

    expenses.forEach(exp => {
      if (memberBalances[exp.payer_id]) {
        memberBalances[exp.payer_id].paid += Number(exp.amount);
      }
      exp.splits.forEach(s => {
        if (memberBalances[s.member_id]) {
          memberBalances[s.member_id].share += Number(s.split_amount);
        }
      });
    });

    Object.values(memberBalances).forEach(b => {
      b.netCents = Math.round((b.paid - b.share) * 100);
      b.net = Number((b.netCents / 100).toFixed(2));
    });

    const debtors = [];
    const creditors = [];

    Object.values(memberBalances).forEach(b => {
      if (b.netCents < 0) debtors.push({ ...b, cents: Math.abs(b.netCents) });
      else if (b.netCents > 0) creditors.push({ ...b, cents: b.netCents });
    });

    const settlements = [];
    let i = 0, j = 0;
    while (i < debtors.length && j < creditors.length) {
      const d = debtors[i];
      const c = creditors[j];
      const settlementCents = Math.min(d.cents, c.cents);

      if (settlementCents > 0) {
        settlements.push({
          from_id: d.id,
          from_name: d.name,
          to_id: c.id,
          to_name: c.name,
          amount: Number((settlementCents / 100).toFixed(2))
        });
      }

      d.cents -= settlementCents;
      c.cents -= settlementCents;

      if (d.cents <= 0) i++;
      if (c.cents <= 0) j++;
    }

    res.json({
      group,
      members,
      expenses,
      balances: Object.values(memberBalances),
      settlements
    });
  } catch (e) {
    safeError(res, e, 'Get group details');
  }
});

// 3b. Group member management (add, rename, remove)
router.post('/groups/:id/members', auth, async (req, res) => {
  const groupId = parsePositiveIntId(req.params.id);
  if (!groupId) return res.status(400).json({ error: 'Invalid group ID' });
  const { name, email } = req.body;
  if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
    return res.status(400).json({ error: 'Member name required (1 to 80 characters)' });
  }
  if (email !== undefined && email !== null && email !== '' && (typeof email !== 'string' || !EMAIL_RE.test(email))) {
    return res.status(400).json({ error: 'Invalid member email' });
  }
  try {
    const group = await db.get('SELECT id FROM groups WHERE id=$1 AND user_id=$2', [groupId, req.user.id]);
    if (!group) return res.status(404).json({ error: 'Group not found' });
    const member = await db.get(
      'INSERT INTO group_members (group_id, name, email) VALUES ($1, $2, $3) RETURNING *',
      [groupId, name.trim(), email ? email.trim() : null]
    );
    res.status(201).json({ success: true, member });
  } catch (e) {
    safeError(res, e, 'Add group member');
  }
});

router.put('/groups/:id/members/:memberId', auth, async (req, res) => {
  const groupId = parsePositiveIntId(req.params.id);
  const memberId = parsePositiveIntId(req.params.memberId);
  if (!groupId || !memberId) return res.status(400).json({ error: 'Invalid group or member ID' });
  const { name, email } = req.body;
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 80)) {
    return res.status(400).json({ error: 'Member name must be 1 to 80 characters' });
  }
  if (email !== undefined && email !== null && email !== '' && (typeof email !== 'string' || !EMAIL_RE.test(email))) {
    return res.status(400).json({ error: 'Invalid member email' });
  }
  try {
    const group = await db.get('SELECT id FROM groups WHERE id=$1 AND user_id=$2', [groupId, req.user.id]);
    if (!group) return res.status(404).json({ error: 'Group not found' });
    const hasEmail = Object.prototype.hasOwnProperty.call(req.body, 'email');
    const cleanEmail = hasEmail ? (email && email.trim() ? email.trim() : null) : null;
    const member = await db.get(
      `UPDATE group_members
       SET name = COALESCE($1, name),
           email = CASE WHEN $2::boolean THEN $3 ELSE email END
       WHERE id=$4 AND group_id=$5 RETURNING *`,
      [name ? name.trim() : null, hasEmail, cleanEmail, memberId, groupId]
    );
    if (!member) return res.status(404).json({ error: 'Member not found in this group' });
    res.json({ success: true, member });
  } catch (e) {
    safeError(res, e, 'Update group member');
  }
});

router.delete('/groups/:id/members/:memberId', auth, async (req, res) => {
  const groupId = parsePositiveIntId(req.params.id);
  const memberId = parsePositiveIntId(req.params.memberId);
  if (!groupId || !memberId) return res.status(400).json({ error: 'Invalid group or member ID' });
  try {
    const group = await db.get('SELECT id FROM groups WHERE id=$1 AND user_id=$2', [groupId, req.user.id]);
    if (!group) return res.status(404).json({ error: 'Group not found' });
    const member = await db.get('SELECT id, user_id FROM group_members WHERE id=$1 AND group_id=$2', [memberId, groupId]);
    if (!member) return res.status(404).json({ error: 'Member not found in this group' });
    if (member.user_id === req.user.id) {
      return res.status(400).json({ error: 'Cannot remove the group owner from the group' });
    }
    const usedInExpenses = await db.get(
      `SELECT 1 FROM group_expenses WHERE payer_id=$1
       UNION
       SELECT 1 FROM group_splits WHERE member_id=$1 LIMIT 1`,
      [memberId]
    );
    if (usedInExpenses) {
      return res.status(409).json({ error: 'Cannot remove a member who is part of existing expenses' });
    }
    await db.run('DELETE FROM group_members WHERE id=$1 AND group_id=$2', [memberId, groupId]);
    res.json({ success: true });
  } catch (e) {
    safeError(res, e, 'Delete group member');
  }
});

// 4. Add a shared expense or custom split to a group
router.post('/groups/:id/expenses', auth, async (req, res) => {
  const groupId = parsePositiveIntId(req.params.id);
  if (!groupId) return res.status(400).json({ error: 'Invalid group ID' });

  const { description, amount, payer_id, category, date, splits } = req.body;
  if (!description || typeof description !== 'string' || !description.trim() || description.trim().length > 500) {
    return res.status(400).json({ error: 'Description required (max 500 chars)' });
  }
  const payerId = parsePositiveIntId(payer_id);
  if (!payerId) return res.status(400).json({ error: 'Valid payer_id required' });
  if (!isValidAmount(amount)) {
    return res.status(400).json({ error: 'Expense amount must be a valid positive number' });
  }
  const totalAmt = parseFloat(amount);
  if (category !== undefined && (typeof category !== 'string' || category.trim().length > 60)) {
    return res.status(400).json({ error: 'Invalid category (max 60 chars)' });
  }
  if (date !== undefined && date !== null && date !== '' && !isValidIsoDate(date)) {
    return res.status(400).json({ error: 'Invalid date (expected YYYY-MM-DD)' });
  }

  try {
    const group = await db.get(`SELECT id FROM groups WHERE id=$1 AND user_id=$2`, [groupId, req.user.id]);
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const payerMember = await db.get(
      `SELECT id FROM group_members WHERE id=$1 AND group_id=$2`,
      [payerId, groupId]
    );
    if (!payerMember) {
      return res.status(400).json({ error: 'Payer does not belong to this group' });
    }

    const members = await db.all(`SELECT id FROM group_members WHERE group_id=$1`, [groupId]);
    const validMemberIds = new Set(members.map(m => m.id));

    let splitList = Array.isArray(splits) ? splits : [];
    if (!splitList.length) {
      const totalPaise = Math.round(totalAmt * 100);
      const n = members.length;
      const basePaise = Math.floor(totalPaise / n);
      const remainder = totalPaise % n;
      splitList = members.map((m, idx) => ({
        member_id: m.id,
        split_amount: (basePaise + (idx < remainder ? 1 : 0)) / 100
      }));
    } else {
      let totalSplitPaise = 0;
      const seenMemberIds = new Set();
      for (const s of splitList) {
        const mid = parsePositiveIntId(s.member_id);
        const sAmt = parseFloat(s.split_amount);
        if (!mid || !validMemberIds.has(mid)) {
          return res.status(400).json({ error: `Member ID ${s.member_id} does not belong to this group` });
        }
        if (seenMemberIds.has(mid)) {
          return res.status(400).json({ error: `Duplicate member ID ${mid} in splits; each member may appear only once` });
        }
        seenMemberIds.add(mid);
        if (!isValidAmount(sAmt, { allowZero: true })) {
          return res.status(400).json({ error: 'Split amount must be non-negative' });
        }
        totalSplitPaise += Math.round(sAmt * 100);
      }
      const expectedTotalPaise = Math.round(totalAmt * 100);
      if (totalSplitPaise !== expectedTotalPaise) {
        return res.status(400).json({
          error: `Sum of splits (${(totalSplitPaise / 100).toFixed(2)}) must exactly equal total amount (${totalAmt.toFixed(2)})`
        });
      }
    }

    const expDate = date || getUserToday(req.user?.timezone);
    const userCurrCode = normalizeCurrency(req.user?.currency || 'INR').code;

    const expense = await withTransaction(async (client) => {
      const expRes = await client.query(
        `INSERT INTO group_expenses (group_id, payer_id, description, amount, category, date, original_amount, original_currency) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [groupId, payerId, description.trim(), totalAmt, (category && category.trim()) || 'Other', expDate, totalAmt, userCurrCode]
      );
      const exp = expRes.rows[0];

      for (const s of splitList) {
        const sAmt = parseFloat(s.split_amount);
        await client.query(
          `INSERT INTO group_splits (expense_id, member_id, split_amount, original_split_amount, original_currency) VALUES ($1, $2, $3, $4, $5)`,
          [exp.id, parsePositiveIntId(s.member_id), sAmt, sAmt, userCurrCode]
        );
      }
      return exp;
    });

    res.json({ success: true, expense });
  } catch (e) {
    safeError(res, e, 'Add group expense');
  }
});

// 5. Record a settlement payment ("Settle Up")
router.post('/groups/:id/settle', auth, async (req, res) => {
  const groupId = parsePositiveIntId(req.params.id);
  if (!groupId) return res.status(400).json({ error: 'Invalid group ID' });

  const { from_id, to_id, amount, date } = req.body;
  const fromId = parsePositiveIntId(from_id);
  const toId = parsePositiveIntId(to_id);
  if (!fromId || !toId || amount === undefined) {
    return res.status(400).json({ error: 'Valid payer, recipient, and amount required' });
  }
  if (fromId === toId) {
    return res.status(400).json({ error: 'Payer and recipient cannot be the same member' });
  }
  if (!isValidAmount(amount)) {
    return res.status(400).json({ error: 'Settlement amount must be a valid positive number' });
  }
  if (date !== undefined && date !== null && date !== '' && !isValidIsoDate(date)) {
    return res.status(400).json({ error: 'Invalid date (expected YYYY-MM-DD)' });
  }
  const settleAmt = parseFloat(amount);

  try {
    const group = await db.get(`SELECT id FROM groups WHERE id=$1 AND user_id=$2`, [groupId, req.user.id]);
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const fromMember = await db.get(`SELECT name FROM group_members WHERE id=$1 AND group_id=$2`, [fromId, groupId]);
    const toMember = await db.get(`SELECT name FROM group_members WHERE id=$1 AND group_id=$2`, [toId, groupId]);
    if (!fromMember || !toMember) return res.status(404).json({ error: 'Members not found in this group' });

    const expDate = date || getUserToday(req.user?.timezone);
    const desc = `Settlement: ${fromMember.name} paid ${toMember.name}`;
    const userCurrCode = normalizeCurrency(req.user?.currency || 'INR').code;

    const expense = await withTransaction(async (client) => {
      const expRes = await client.query(
        `INSERT INTO group_expenses (group_id, payer_id, description, amount, category, date, is_settlement, original_amount, original_currency) 
         VALUES ($1, $2, $3, $4, 'Settlement', $5, true, $6, $7) RETURNING *`,
        [groupId, fromId, desc, settleAmt, expDate, settleAmt, userCurrCode]
      );
      const exp = expRes.rows[0];

      await client.query(
        `INSERT INTO group_splits (expense_id, member_id, split_amount, original_split_amount, original_currency) VALUES ($1, $2, $3, $4, $5)`,
        [exp.id, toId, settleAmt, settleAmt, userCurrCode]
      );
      return exp;
    });

    res.json({ success: true, expense });
  } catch (e) {
    safeError(res, e, 'Record settlement');
  }
});

// 6. Delete a group expense
router.delete('/groups/:id/expenses/:expenseId', auth, async (req, res) => {
  const groupId = parsePositiveIntId(req.params.id);
  const expenseId = parsePositiveIntId(req.params.expenseId);
  if (!groupId || !expenseId) return res.status(400).json({ error: 'Invalid group or expense ID' });
  try {
    const group = await db.get(`SELECT id FROM groups WHERE id=$1 AND user_id=$2`, [groupId, req.user.id]);
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const result = await db.run(`DELETE FROM group_expenses WHERE id=$1 AND group_id=$2`, [expenseId, groupId]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Group expense not found' });
    res.json({ success: true });
  } catch (e) {
    safeError(res, e, 'Delete group expense');
  }
});

// 7. Delete an entire group
router.delete('/groups/:id', auth, async (req, res) => {
  const groupId = parsePositiveIntId(req.params.id);
  if (!groupId) return res.status(400).json({ error: 'Invalid group ID' });
  try {
    const result = await db.run(`DELETE FROM groups WHERE id=$1 AND user_id=$2`, [groupId, req.user.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Group not found' });
    res.json({ success: true });
  } catch (e) {
    safeError(res, e, 'Delete group');
  }
});

module.exports = router;

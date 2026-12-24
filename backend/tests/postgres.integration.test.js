const request = require('supertest');
const { pool, db, initDB } = require('../src/db');
const { createApp } = require('../src/app');
const { COOKIE_NAME } = require('../src/config');
const { processDueRecurring } = require('../src/jobs/recurring');

const app = createApp();

describe('Real PostgreSQL Integration & Security Regressions', () => {
  let isDbConnected = false;
  let testSchema = `test_flowledger_${Date.now()}`;

  beforeAll(async () => {
    let client;
    try {
      client = await pool.connect();
      await client.query('SELECT 1');
      isDbConnected = true;
    } catch (err) {
      if (process.env.CI) {
        throw new Error(`FATAL: CI requires active PostgreSQL connection: ${err.message}`);
      }
      console.warn('Real Postgres connection not reachable in current environment. In CI, PostgreSQL service container will run these tests.');
      return;
    }
    try {
      // Isolate tests in a dedicated schema across all pooled connections
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${testSchema}"`);
      await client.query(`SET search_path TO "${testSchema}", public`);
      pool.options.options = `-c search_path=${testSchema},public`;
    } finally {
      client.release();
    }
    await initDB();
  });

  afterAll(async () => {
    isDbConnected = false;
    try {
      await pool.query('SET search_path TO public');
      await pool.query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`);
    } catch (_) {}
    await pool.end().catch(() => {});
  });

  const itDb = (name, fn) => test(name, async () => {
    if (!isDbConnected) return;
    return fn();
  });

  describe('Full API & Security Regressions against PostgreSQL', () => {
    let user1 = { name: 'Alice Test', email: `alice_${Date.now()}@example.com`, password: 'Password123' };
    let user2 = { name: 'Bob Test', email: `bob_${Date.now()}@example.com`, password: 'Password456' };
    let user1Cookie = '';
    let user2Cookie = '';
    let user1Id = null;
    let user2Id = null;

    // ── 1. Authentication ──────────────────────────────────────
    describe('Auth workflows', () => {('Registers user 1 successfully', async () => {
        const res = await request(app)
          .post('/api/auth/register')
          .send(user1);
        expect(res.status).toBe(201);
        expect(res.body.user).toBeDefined();
        expect(res.body.user.email).toBe(user1.email);
        user1Id = res.body.user.id;
        const setCookie = res.headers['set-cookie'];
        expect(setCookie).toBeDefined();
        user1Cookie = setCookie.find(c => c.startsWith(`${COOKIE_NAME}=`));
      });('Registers user 2 successfully', async () => {
        const res = await request(app)
          .post('/api/auth/register')
          .send(user2);
        expect(res.status).toBe(201);
        user2Id = res.body.user.id;
        const setCookie = res.headers['set-cookie'];
        user2Cookie = setCookie.find(c => c.startsWith(`${COOKIE_NAME}=`));
      });('Duplicate email registration returns 409 Conflict', async () => {
        const res = await request(app)
          .post('/api/auth/register')
          .send(user1);
        expect(res.status).toBe(409);
      });('Login with valid credentials sets session cookie', async () => {
        const res = await request(app)
          .post('/api/auth/login')
          .send({ email: user1.email, password: user1.password });
        expect(res.status).toBe(200);
        expect(res.body.user.email).toBe(user1.email);
      });('Login with wrong password returns 401 Unauthorized', async () => {
        const res = await request(app)
          .post('/api/auth/login')
          .send({ email: user1.email, password: 'WrongPassword999' });
        expect(res.status).toBe(401);
      });('GET /api/auth/me returns current user info', async () => {
        const res = await request(app)
          .get('/api/auth/me')
          .set('Cookie', user1Cookie);
        expect(res.status).toBe(200);
        expect(res.body.id).toBe(user1Id);
        expect(res.body.email).toBe(user1.email);
      });
    });

    // ── 2. Security Regression: Delete account without password ─
    describe('Security Regression: Delete account without password', () => {('Fails with 400 when deleting account without password', async () => {
        const res = await request(app)
          .delete('/api/auth/account')
          .set('Cookie', user1Cookie)
          .send({});
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/password is required/i);

        // Verify user still exists in database
        const check = await db.get('SELECT * FROM users WHERE id=$1', [user1Id]);
        expect(check).toBeDefined();
        expect(check.email).toBe(user1.email);
      });('Fails with 403 when deleting account with incorrect password', async () => {
        const res = await request(app)
          .delete('/api/auth/account')
          .set('Cookie', user1Cookie)
          .send({ password: 'IncorrectPassword123' });
        expect(res.status).toBe(403);
        expect(res.body.error).toMatch(/incorrect password/i);

        // Verify user still exists in database
        const check = await db.get('SELECT * FROM users WHERE id=$1', [user1Id]);
        expect(check).toBeDefined();
      });
    });

    // ── 3. Transactions & buildTransactionFilters ──────────────
    describe('Transactions and Filtering', () => {
      let txnId = null;('Creates an expense and income transaction', async () => {
        const resExp = await request(app)
          .post('/api/transactions')
          .set('Cookie', user1Cookie)
          .send({
            description: 'Weekly Groceries',
            amount: 1500,
            type: 'expense',
            category: 'Groceries',
            date: '2026-03-10',
            tags: ['food', 'home']
          });
        expect(resExp.status).toBe(201);
        expect(resExp.body.id).toBeDefined();
        txnId = resExp.body.id;

        const resInc = await request(app)
          .post('/api/transactions')
          .set('Cookie', user1Cookie)
          .send({
            description: 'Consulting Salary',
            amount: 50000,
            type: 'income',
            category: 'Salary',
            date: '2026-03-01'
          });
        expect(resInc.status).toBe(201);
      });('Lists transactions with parameterized filters (buildTransactionFilters)', async () => {
        const res = await request(app)
          .get('/api/transactions?type=expense&category=Groceries&search=Weekly')
          .set('Cookie', user1Cookie);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);
        expect(res.body.length).toBe(1);
        expect(res.body[0].description).toBe('Weekly Groceries');
      });('Exports CSV with same filters (buildTransactionFilters)', async () => {
        const res = await request(app)
          .get('/api/transactions/export-csv?type=expense&category=Groceries')
          .set('Cookie', user1Cookie);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/text\/csv/);
        expect(res.text).toContain('Weekly Groceries');
      });('Updates a transaction', async () => {
        const res = await request(app)
          .put(`/api/transactions/${txnId}`)
          .set('Cookie', user1Cookie)
          .send({
            description: 'Organic Groceries',
            amount: 1750,
            type: 'expense',
            category: 'Groceries',
            date: '2026-03-10'
          });
        expect(res.status).toBe(200);
        expect(res.body.description).toBe('Organic Groceries');
      });('Deletes a transaction', async () => {
        const res = await request(app)
          .delete(`/api/transactions/${txnId}`)
          .set('Cookie', user1Cookie);
        expect(res.status).toBe(200);
        const check = await db.get('SELECT * FROM transactions WHERE id=$1', [txnId]);
        expect(check).toBeUndefined();
      });
    });

    // ── 4. Budgets ─────────────────────────────────────────────
    describe('Budgets Management', () => {
      let budgetId = null;('Creates and lists category budgets', async () => {
        if (!isDbConnected) return;
        const res = await request(app)
          .post('/api/budgets')
          .set('Cookie', user1Cookie)
          .send({ category: 'Food & Dining', monthly_limit: 8000 });
        expect(res.status).toBe(201);
        expect(res.body.category).toBe('Food');
        budgetId = res.body.id;

        const list = await request(app)
          .get('/api/budgets')
          .set('Cookie', user1Cookie);
        expect(list.status).toBe(200);
        const b = list.body.find(item => item.category === 'Food');
        expect(b).toBeDefined();
        expect(Number(b.monthly_limit)).toBe(8000);
      });('Budget suggestions route returns targets', async () => {
        const res = await request(app)
          .get('/api/budgets/suggest')
          .set('Cookie', user1Cookie);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body.suggestions)).toBe(true);
      });('Deletes a budget', async () => {
        const res = await request(app)
          .delete(`/api/budgets/${budgetId}`)
          .set('Cookie', user1Cookie);
        expect(res.status).toBe(200);
        const check = await db.get('SELECT * FROM budgets WHERE id=$1', [budgetId]);
        expect(check).toBeUndefined();
      });
    });

    // ── 5. Groups & Security Regression: Wrong Group Member ────
    describe('Groups & Security Regression: Wrong group member', () => {
      let group1Id = null;
      let group2Id = null;
      let group1Members = [];
      let group2Members = [];('User 1 creates Group 1 and User 2 creates Group 2', async () => {
        const res1 = await request(app)
          .post('/api/groups')
          .set('Cookie', user1Cookie)
          .send({ name: 'Trip to Goa', members: ['Charlie'] });
        expect(res1.status).toBe(200);
        group1Id = res1.body.group.id;

        const res2 = await request(app)
          .post('/api/groups')
          .set('Cookie', user2Cookie)
          .send({ name: 'Apartment Roommates', members: ['Dave'] });
        expect(res2.status).toBe(200);
        group2Id = res2.body.group.id;

        group1Members = await db.all('SELECT * FROM group_members WHERE group_id=$1', [group1Id]);
        group2Members = await db.all('SELECT * FROM group_members WHERE group_id=$1', [group2Id]);
        expect(group1Members.length).toBe(2);
        expect(group2Members.length).toBe(2);
      });('Security Regression: Reject expense if payer belongs to a DIFFERENT group', async () => {
        const wrongPayerId = group2Members[0].id;
        const res = await request(app)
          .post(`/api/groups/${group1Id}/expenses`)
          .set('Cookie', user1Cookie)
          .send({
            description: 'Beach Resort Hotel',
            amount: 6000,
            payer_id: wrongPayerId,
            category: 'Travel'
          });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/does not belong to this group/i);
      });('Security Regression: Reject expense if split member belongs to a DIFFERENT group', async () => {
        const validPayerId = group1Members[0].id;
        const wrongSplitMemberId = group2Members[0].id;
        const res = await request(app)
          .post(`/api/groups/${group1Id}/expenses`)
          .set('Cookie', user1Cookie)
          .send({
            description: 'Beach Resort Hotel',
            amount: 6000,
            payer_id: validPayerId,
            splits: [
              { member_id: group1Members[0].id, split_amount: 3000 },
              { member_id: wrongSplitMemberId, split_amount: 3000 }
            ]
          });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/does not belong to this group/i);
      });('Allows valid expense with equal split among group members', async () => {
        const validPayerId = group1Members[0].id;
        const res = await request(app)
          .post(`/api/groups/${group1Id}/expenses`)
          .set('Cookie', user1Cookie)
          .send({
            description: 'Dinner at Beach',
            amount: 2000,
            payer_id: validPayerId
          });
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);

        const details = await request(app)
          .get(`/api/groups/${group1Id}`)
          .set('Cookie', user1Cookie);
        expect(details.status).toBe(200);
        expect(details.body.expenses.length).toBe(1);
      });
    });

    // ── 6. Recurring & Interval Subscription Detection ─────────
    describe('Recurring and Subscription Detection', () => {
      let recId = null;('Creates recurring rule', async () => {
        const res = await request(app)
          .post('/api/recurring')
          .set('Cookie', user1Cookie)
          .send({
            description: 'Cloud Storage',
            amount: 499,
            type: 'expense',
            category: 'Bills & Utilities',
            frequency: 'monthly',
            next_date: '2026-04-01'
          });
        expect(res.status).toBe(201);
        recId = res.body.id;
      });('Detects subscriptions only with 3+ occurrences and regular intervals (ignores two coffees)', async () => {
        // 1. Insert 3 monthly transactions for "Gym Membership" (gap ~30 days)
        await db.run(
          `INSERT INTO transactions (user_id, description, amount, type, category, date) VALUES
           ($1, 'Anytime Gym Fitness', 1200, 'expense', 'Health', '2026-01-05'),
           ($1, 'Anytime Gym Fitness', 1200, 'expense', 'Health', '2026-02-04'),
           ($1, 'Anytime Gym Fitness', 1200, 'expense', 'Health', '2026-03-06')`,
          [user1Id]
        );

        // 2. Insert 2 occasional coffees (count = 2, gaps 1 day) - SHOULD NOT MATCH
        await db.run(
          `INSERT INTO transactions (user_id, description, amount, type, category, date) VALUES
           ($1, 'Blue Tokai Coffee', 240, 'expense', 'Food & Dining', '2026-03-01'),
           ($1, 'Blue Tokai Coffee', 240, 'expense', 'Food & Dining', '2026-03-02')`,
          [user1Id]
        );

        const res = await request(app)
          .get('/api/recurring/detect')
          .set('Cookie', user1Cookie);

        expect(res.status).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);

        // Gym must be detected as monthly subscription with 3 occurrences
        const gym = res.body.find(d => d.description.toLowerCase().includes('gym'));
        expect(gym).toBeDefined();
        expect(gym.frequency).toBe('monthly');
        expect(gym.occurrences).toBe(3);
        expect(gym.amount).toBe(1200);

        // Coffee must NOT be detected!
        const coffee = res.body.find(d => d.description.toLowerCase().includes('coffee'));
        expect(coffee).toBeUndefined();
      });('Deletes recurring rule', async () => {
        const res = await request(app)
          .delete(`/api/recurring/${recId}`)
          .set('Cookie', user1Cookie);
        expect(res.status).toBe(200);
      });
    });

    // ── 7. Multi-Currency, Import, CSV Security & Job Regressions ─
    describe('Audit Regression Fixes', () => {
      itDb('Rejects invalid IDs and impossible calendar dates with 400', async () => {
        const badId = await request(app)
          .put('/api/transactions/not-an-id')
          .set('Cookie', user1Cookie)
          .send({ description: 'x', amount: 10, type: 'expense', category: 'Food', date: '2026-03-10' });
        expect(badId.status).toBe(400);

        const badDate = await request(app)
          .post('/api/transactions')
          .set('Cookie', user1Cookie)
          .send({ description: 'Leap Check', amount: 100, type: 'expense', category: 'Food', date: '2026-02-30' });
        expect(badDate.status).toBe(400);
      });

      itDb('Preserves multi-currency account balance without mixing currencies', async () => {
        const eurAccRes = await request(app)
          .post('/api/accounts')
          .set('Cookie', user1Cookie)
          .send({ name: 'Euro Bank', type: 'bank', starting_balance: 100, currency: 'EUR' });
        expect(eurAccRes.status).toBe(201);
        const eurAccId = eurAccRes.body.id;

        const expRes = await request(app)
          .post('/api/transactions')
          .set('Cookie', user1Cookie)
          .send({
            description: 'Berlin Cafe',
            amount: 10,
            type: 'expense',
            category: 'Food',
            date: '2026-03-15',
            account_id: eurAccId,
            currency: 'EUR',
            original_amount: 10
          });
        expect(expRes.status).toBe(201);

        const listAcc = await request(app)
          .get('/api/accounts')
          .set('Cookie', user1Cookie);
        expect(listAcc.status).toBe(200);
        const eurAcc = listAcc.body.find(a => a.id === eurAccId);
        expect(eurAcc).toBeDefined();
        expect(eurAcc.balance).toBe(90);

        // Editing foreign txn keeps original_amount and converted base amount synced
        const upd = await request(app)
          .put(`/api/transactions/${expRes.body.id}`)
          .set('Cookie', user1Cookie)
          .send({
            description: 'Berlin Cafe Updated',
            amount: 20,
            type: 'expense',
            category: 'Food',
            date: '2026-03-15',
            account_id: eurAccId,
            currency: 'EUR'
          });
        expect(upd.status).toBe(200);
        expect(Number(upd.body.original_amount)).toBe(20);
        expect(Number(upd.body.amount)).toBeGreaterThan(20); // Converted EUR -> INR base
      });

      itDb('Escapes CSV formula injection characters (=, +, -, @, tab, cr)', async () => {
        const inj = await request(app)
          .post('/api/transactions')
          .set('Cookie', user1Cookie)
          .send({
            description: '=CMD("calc")',
            amount: 50,
            type: 'expense',
            category: 'Other',
            date: '2026-03-12'
          });
        expect(inj.status).toBe(201);

        const csvRes = await request(app)
          .get('/api/transactions/export-csv')
          .set('Cookie', user1Cookie);
        expect(csvRes.status).toBe(200);
        expect(csvRes.text).toContain("'=CMD");
      });

      itDb('Imports genuine same-file duplicates cleanly and skips invalid dates', async () => {
        const imp = await request(app)
          .post('/api/transactions/import')
          .set('Cookie', user1Cookie)
          .send({
            transactions: [
              { date: '2026-03-20', description: 'Same Day Coffee', amount: 150, type: 'expense', category: 'Food' },
              { date: '2026-03-20', description: 'Same Day Coffee', amount: 150, type: 'expense', category: 'Food' },
              { date: 'not-a-date', description: 'Bad Date Row', amount: 99, type: 'expense', category: 'Food' }
            ]
          });
        expect(imp.status).toBe(200);
        expect(imp.body.imported).toBe(2);
        expect(imp.body.invalid).toBe(1);

        const dupReimport = await request(app)
          .post('/api/transactions/import')
          .set('Cookie', user1Cookie)
          .send({
            transactions: [
              { date: '2026-03-20', description: 'Same Day Coffee', amount: 150, type: 'expense', category: 'Food' },
              { date: '2026-03-20', description: 'Same Day Coffee', amount: 150, type: 'expense', category: 'Food' }
            ]
          });
        expect(dupReimport.status).toBe(200);
        expect(dupReimport.body.imported).toBe(0);
        expect(dupReimport.body.skipped).toBe(2);
      });

      itDb('Executes due recurring rule atomically via processRecurringTransactions', async () => {
        const pastDate = '2026-03-01';
        const createRec = await request(app)
          .post('/api/recurring')
          .set('Cookie', user1Cookie)
          .send({
            description: 'Automated Test Hosting',
            amount: 500,
            type: 'expense',
            category: 'Bills',
            frequency: 'monthly',
            next_date: pastDate
          });
        expect(createRec.status).toBe(201);

        await processDueRecurring();

        const txns = await db.all(
          "SELECT * FROM transactions WHERE user_id=$1 AND description='Automated Test Hosting'",
          [user1Id]
        );
        expect(txns.length).toBeGreaterThanOrEqual(1);
        const recAfter = await db.get('SELECT next_date FROM recurring WHERE id=$1', [createRec.body.id]);
        expect(String(recAfter.next_date).slice(0, 10) > pastDate).toBe(true);
      });

      itDb('Audits Health Score <= 100 and SMS heuristic avoids false-positive Ola/Bills', async () => {
        const auditRes = await request(app)
          .get('/api/reports/audit?month=3&year=2026')
          .set('Cookie', user1Cookie);
        expect(auditRes.status).toBe(200);
        expect(auditRes.body.healthScore).toBeGreaterThanOrEqual(0);
        expect(auditRes.body.healthScore).toBeLessThanOrEqual(100);

        const smsRes = await request(app)
          .post('/api/ai/parse-sms')
          .set('Cookie', user1Cookie)
          .send({ sms: 'Paid Rs.250 at Cola Corner via UPI from your Savings Account on 15-03-2026' });
        expect(smsRes.status).toBe(200);
        expect(smsRes.body.success).toBe(true);
        expect(smsRes.body.result.category).not.toBe('Transport');
        expect(smsRes.body.result.category).not.toBe('Bills');
        expect(smsRes.body.result.amount).toBe(250);
      });
    });

    // ── 8. Clean up Account with Password ──────────────────────
    describe('Account deletion with password', () => {('Successfully deletes user 1 with valid password', async () => {
        if (!isDbConnected) return;
        const res = await request(app)
          .delete('/api/auth/account')
          .set('Cookie', user1Cookie)
          .send({ password: user1.password });
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);

        const check = await db.get('SELECT * FROM users WHERE id=$1', [user1Id]);
        expect(check).toBeUndefined();
      });
    });
  });
});

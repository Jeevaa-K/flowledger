jest.mock('../src/db', () => {
  const mockDb = { get: jest.fn(), all: jest.fn(), run: jest.fn(), query: jest.fn() };
  return {
    db: mockDb,
    pool: { connect: jest.fn(), query: jest.fn(), end: jest.fn() },
    initDB: jest.fn(),
    withTransaction: jest.fn(async (fn) => {
      const mockClient = {
        query: jest.fn(async (text, params) => {
          const res = await mockDb.run(text, params);
          return res || { rows: [] };
        })
      };
      return fn(mockClient);
    })
  };
});

const request = require('supertest');
const { createApp } = require('../src/app');
const { db, pool, withTransaction } = require('../src/db');
const { isValidAmount, MAX_AMOUNT } = require('../src/utils');
const { PgRateLimitStore } = require('../src/middleware/rateLimitStore');
const { processDueRecurring } = require('../src/jobs/recurring');

const app = createApp();

describe('Project Review Issue Register regressions (FL-01 .. FL-08)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('FL-01: PgRateLimitStore shares hit counters across multiple instances', async () => {
    const table = new Map();
    pool.query.mockImplementation(async (sql, params) => {
      const queryText = typeof sql === 'string' ? sql : sql.text;
      const queryParams = typeof sql === 'string' ? params : sql.values;
      if (queryText.includes('INSERT INTO rate_limits')) {
        const key = queryParams[0];
        const prev = table.get(key);
        const hits = prev ? prev.hits + 1 : 1;
        const resetAt = prev ? prev.resetAt : new Date(Date.now() + 60000);
        table.set(key, { hits, resetAt });
        return { rows: [{ hits, reset_at: resetAt }] };
      }
      if (queryText.includes('DELETE FROM rate_limits')) {
        table.delete(queryParams[0]);
        return { rows: [] };
      }
      return { rows: [] };
    });

    const instanceA = new PgRateLimitStore('login');
    const instanceB = new PgRateLimitStore('login');
    instanceA.init({ windowMs: 60000 });
    instanceB.init({ windowMs: 60000 });

    const r1 = await instanceA.increment('ip1');
    const r2 = await instanceB.increment('ip1');
    expect(r1.totalHits).toBe(1);
    expect(r2.totalHits).toBe(2);

    await instanceA.resetKey('ip1');
    const r3 = await instanceB.increment('ip1');
    expect(r3.totalHits).toBe(1);
  });

  test('FL-02: isValidAmount rejects non-numeric strings, booleans, and unbounded amounts', () => {
    expect(isValidAmount(100)).toBe(true);
    expect(isValidAmount('250.75')).toBe(true);
    expect(isValidAmount(MAX_AMOUNT)).toBe(true);
    expect(isValidAmount(MAX_AMOUNT + 1)).toBe(false);
    expect(isValidAmount('100abc')).toBe(false);
    expect(isValidAmount(true)).toBe(false);
    expect(isValidAmount(null)).toBe(false);
    expect(isValidAmount(0)).toBe(false);
    expect(isValidAmount(-5)).toBe(false);
  });

  test('FL-03: POST /transactions guards against stale/fallback FX when require_live_fx=true unless confirmed', async () => {
    const jwt = require('jsonwebtoken');
    const token = jwt.sign({ id: 1, email: 'u@example.com', token_version: 1 }, process.env.JWT_SECRET);

    db.get
      .mockResolvedValueOnce({ id: 1, email: 'u@example.com', currency: 'INR', timezone: 'Asia/Kolkata', token_version: 1 })
      .mockResolvedValueOnce({ currency: 'INR' });

    const blocked = await request(app)
      .post('/api/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        description: 'Cloud Hosting',
        amount: 10,
        currency: 'USD',
        type: 'expense',
        category: 'Bills',
        date: '2026-12-20',
        require_live_fx: true
      });

    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('STALE_FX_RATE');

    db.get
      .mockResolvedValueOnce({ id: 1, email: 'u@example.com', currency: 'INR', timezone: 'Asia/Kolkata', token_version: 1 })
      .mockResolvedValueOnce({ currency: 'INR' })
      .mockResolvedValueOnce({ id: 55, description: 'Cloud Hosting', rate_source: 'fallback' });

    const confirmed = await request(app)
      .post('/api/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        description: 'Cloud Hosting',
        amount: 10,
        currency: 'USD',
        type: 'expense',
        category: 'Bills',
        date: '2026-12-20',
        require_live_fx: true,
        confirm_stale_fx: true
      });

    expect(confirmed.status).toBe(201);
    expect(confirmed.headers['x-fx-stale']).toBe('true');
  });

  test('FL-04: POST /auth/register is atomic — rolls back user insert if account creation fails', async () => {
    db.get.mockResolvedValueOnce(null); // no existing user
    db.run
      .mockResolvedValueOnce({ rows: [{ id: 42, name: 'Alice', email: 'alice@example.com', currency: '₹', theme: 'light', ai_consent: false, token_version: 1 }] })
      .mockRejectedValueOnce(new Error('Simulated account insert failure'));

    const res = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Alice', email: 'alice@example.com', password: 'Password123' });

    expect(res.status).toBe(500);
    expect(withTransaction).toHaveBeenCalledTimes(1);
  });

  test('FL-05: processDueRecurring uses idempotent ON CONFLICT (recurring_rule_id, recurring_occurrence_date)', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-15T10:00:00Z'));
    const mockLockClient = {
      query: jest.fn().mockResolvedValue({ rows: [{ locked: true }] }),
      release: jest.fn()
    };
    pool.connect.mockResolvedValue(mockLockClient);
    db.all.mockResolvedValueOnce([{
      id: 7,
      user_id: 1,
      description: 'Rent',
      amount: 15000,
      type: 'expense',
      category: 'Bills',
      frequency: 'monthly',
      next_date: '2026-06-15',
      anchor_day: 15,
      account_id: 2,
      timezone: 'Asia/Kolkata',
      user_currency: 'INR',
      tags: []
    }]);
    db.run.mockImplementation(async (sql) => {
      if (sql.includes('FOR UPDATE')) return { rows: [{ next_date: '2026-06-15', anchor_day: 15 }] };
      return { rows: [] };
    });

    await processDueRecurring();

    const insertCall = db.run.mock.calls.find(c => typeof c[0] === 'string' && c[0].includes('INSERT INTO transactions'));
    expect(insertCall).toBeDefined();
    expect(insertCall[0]).toContain('recurring_rule_id, recurring_occurrence_date');
    expect(insertCall[0]).toContain('ON CONFLICT (recurring_rule_id, recurring_occurrence_date)');
    expect(insertCall[1]).toEqual(expect.arrayContaining([7, '2026-06-15']));
    jest.useRealTimers();
  });

  test('FL-06: PUT /auth/profile converts transactions via single set-based UNNEST UPDATE', async () => {
    const jwt = require('jsonwebtoken');
    const token = jwt.sign({ id: 1, email: 'u@example.com', token_version: 1 }, process.env.JWT_SECRET);

    db.get.mockResolvedValueOnce({ id: 1, email: 'u@example.com', currency: 'INR', timezone: 'Asia/Kolkata', token_version: 1 });
    db.run.mockImplementation(async (sql) => {
      if (sql.includes('SELECT currency FROM users')) return { rows: [{ currency: 'INR' }] };
      if (sql.includes('FROM transactions')) {
        return {
          rows: [
            { id: 101, amount: 845, original_amount: 845, original_currency: 'INR' },
            { id: 102, amount: 1690, original_amount: 1690, original_currency: 'INR' }
          ]
        };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .put('/api/auth/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({ currency: 'USD' });

    expect(res.status).toBe(200);
    const txnUpdates = db.run.mock.calls.filter(
      c => typeof c[0] === 'string' && c[0].includes('UPDATE transactions AS t') && c[0].includes('UNNEST')
    );
    expect(txnUpdates).toHaveLength(1);
  });

  test('FL-01/FL-02: PgRateLimitStore uses local fallback on DB error and supports batched cleanupExpired', async () => {
    const store = new PgRateLimitStore('auth');
    store.init({ windowMs: 60000 });
    pool.query.mockRejectedValueOnce(new Error('DB connection lost')).mockRejectedValueOnce(new Error('DB connection lost'));

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const h1 = await store.increment('ip-down');
    const h2 = await store.increment('ip-down');
    errSpy.mockRestore();

    expect(h1.totalHits).toBe(1);
    expect(h2.totalHits).toBe(2);

    pool.query.mockResolvedValueOnce({ rowCount: 42 });
    const deleted = await PgRateLimitStore.cleanupExpired(500);
    expect(deleted).toBe(42);
    expect(pool.query).toHaveBeenLastCalledWith(
      expect.stringContaining('DELETE FROM rate_limits'),
      [500]
    );
  });

  test('FL-04: isValidAmount enforces minor-unit decimal precision', () => {
    expect(isValidAmount('10.12')).toBe(true);
    expect(isValidAmount('10.123')).toBe(false);
    expect(isValidAmount('1000', { maxDecimals: 0 })).toBe(true);
    expect(isValidAmount('1000.5', { maxDecimals: 0 })).toBe(false);
  });

  test('FL-07: POST /recurring/:id/log returns 409 on ON CONFLICT duplicate occurrence', async () => {
    const jwt = require('jsonwebtoken');
    const token = jwt.sign({ id: 1, email: 'u@example.com', token_version: 1 }, process.env.JWT_SECRET);

    db.get.mockResolvedValueOnce({ id: 1, email: 'u@example.com', currency: 'INR', timezone: 'Asia/Kolkata', token_version: 1 });
    db.run
      .mockResolvedValueOnce({
        rows: [{
          id: 9,
          user_id: 1,
          description: 'Gym',
          amount: 1000,
          type: 'expense',
          category: 'Health',
          frequency: 'monthly',
          next_date: '2026-06-15',
          account_id: 3,
          tags: []
        }]
      })
      .mockResolvedValueOnce({ rows: [{ id: 3 }] })
      .mockResolvedValueOnce({ rows: [] }); // ON CONFLICT DO NOTHING returned 0 rows

    const res = await request(app)
      .post('/api/recurring/9/log')
      .set('Authorization', `Bearer ${token}`)
      .send({ date: '2026-06-15' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already been logged/i);
  });

  test('FL-04: JPY uses 0 minor-unit decimals in convertCurrency and transaction validation', async () => {
    const { getCurrencyDecimals, convertCurrency } = require('../src/services/currency');
    expect(getCurrencyDecimals('JPY')).toBe(0);
    expect(getCurrencyDecimals('USD')).toBe(2);

    const conv = convertCurrency(10.12, 'USD', 'JPY', 150.123);
    expect(Number.isInteger(conv.converted)).toBe(true);

    const jwt = require('jsonwebtoken');
    const token = jwt.sign({ id: 1, email: 'u@example.com', token_version: 1 }, process.env.JWT_SECRET);
    db.get.mockResolvedValueOnce({ id: 1, email: 'u@example.com', currency: 'INR', timezone: 'Asia/Kolkata', token_version: 1 });

    const res = await request(app)
      .post('/api/transactions')
      .set('Authorization', `Bearer ${token}`)
      .send({
        description: 'Tokyo Ramen',
        amount: 100.5,
        currency: 'JPY',
        type: 'expense',
        category: 'Food',
        date: '2026-12-20'
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid amount');
  });

  test('FL-01: PgRateLimitStore passes query_timeout and rejects excess new keys when fallback map is full', async () => {
    const store = new PgRateLimitStore('auth', { queryTimeoutMs: 750 });
    store.init({ windowMs: 60000 });
    for (let i = 0; i < 10000; i++) {
      store._fallback.set(`auth:active-${i}`, { hits: 1, resetTimeMs: Date.now() + 60000 });
    }
    pool.query.mockRejectedValueOnce(new Error('timeout'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await store.increment('new-attacker-ip');
    errSpy.mockRestore();

    expect(pool.query).toHaveBeenCalledWith(expect.objectContaining({ query_timeout: 750 }));
    expect(res.totalHits).toBe(Number.MAX_SAFE_INTEGER);
    expect(store._fallback.has('auth:active-0')).toBe(true);
  });
});

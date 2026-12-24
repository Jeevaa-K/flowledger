const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const { db, pool } = require('../src/db');
const { JWT_SECRET } = require('../src/config');
const { addPeriod } = require('../src/jobs/recurring');

const app = createApp();

function makeCookie(userId = 1, email = 'user@example.com') {
  const token = jwt.sign({ id: userId, email, token_version: 1 }, JWT_SECRET, { expiresIn: '1h' });
  return `fl_session=${token}`;
}

describe('FlowLedger Functional & Security Fixes Regression', () => {
  beforeEach(() => {
    jest.spyOn(db, 'get').mockImplementation(async (sql) => {
      if (sql.includes('FROM users WHERE id=')) {
        return { id: 1, name: 'Test User', email: 'user@example.com', currency: 'INR', theme: 'light', timezone: 'Asia/Kolkata', ai_consent: false, token_version: 1 };
      }
      return null;
    });
    jest.spyOn(db, 'all').mockResolvedValue([]);
    jest.spyOn(db, 'run').mockResolvedValue({ rows: [], rowCount: 0 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await pool.end().catch(() => {});
  });

  test('FL-02: addPeriod preserves month-end anchor_day (Jan 31 -> Feb 28 -> Mar 31) and leap day', () => {
    const feb = addPeriod('2025-01-31', 'monthly', 31);
    expect(feb.toISOString().slice(0, 10)).toBe('2025-02-28');
    const mar = addPeriod(feb, 'monthly', 31);
    expect(mar.toISOString().slice(0, 10)).toBe('2025-03-31');

    const nonLeap = addPeriod('2024-02-29', 'yearly', 29);
    expect(nonLeap.toISOString().slice(0, 10)).toBe('2025-02-28');
    const backToLeap = addPeriod('2027-02-28', 'yearly', 29);
    expect(backToLeap.toISOString().slice(0, 10)).toBe('2028-02-29');
  });

  test('FL-01 & FL-59: POST /api/goals/:id/savings is atomic and idempotent on request_id', async () => {
    const mockClient = {
      query: jest.fn(async (sql) => {
        if (sql.includes('FROM goal_savings_requests')) return { rows: [] };
        if (sql.includes('FROM goals WHERE id=$1')) return { rows: [{ id: 10, user_id: 1, name: 'Trip', target: 1000, saved: 200 }] };
        if (sql.includes('UPDATE goals SET saved=')) return { rows: [{ id: 10, user_id: 1, name: 'Trip', target: 1000, saved: 350, target_date: null }] };
        if (sql.includes('INSERT INTO transactions')) return { rows: [{ id: 99, description: 'Savings: Trip', amount: 150 }] };
        return { rows: [] };
      }),
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(mockClient);

    const res = await request(app)
      .post('/api/goals/10/savings')
      .set('Cookie', makeCookie())
      .send({ mode: 'deposit', amount: 150, log_txn: true, date: '2026-03-10', request_id: 'req-123' });

    expect(res.status).toBe(200);
    expect(res.body.goal.saved).toBe(350);
    expect(res.body.transaction.id).toBe(99);
    expect(mockClient.query).toHaveBeenCalledWith('COMMIT');

    // Retry with same request_id returns cached response without modifying goal again
    const retryClient = {
      query: jest.fn(async (sql) => {
        if (sql.includes('FROM goal_savings_requests')) {
          return { rows: [{ goal_id: 10, response_json: res.body }] };
        }
        return { rows: [] };
      }),
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(retryClient);

    const retryRes = await request(app)
      .post('/api/goals/10/savings')
      .set('Cookie', makeCookie())
      .send({ mode: 'deposit', amount: 150, log_txn: true, date: '2026-03-10', request_id: 'req-123' });

    expect(retryRes.status).toBe(200);
    expect(retryRes.body.goal.saved).toBe(350);
    expect(retryClient.query.mock.calls.some(c => c[0].includes('UPDATE goals'))).toBe(false);
  });

  test('FL-49 & FL-04: POST /api/transactions/split rejects 4-cent mismatch and converts foreign currency', async () => {
    const badRes = await request(app)
      .post('/api/transactions/split')
      .set('Cookie', makeCookie())
      .send({
        description: 'Dinner',
        total_amount: 100,
        type: 'expense',
        date: '2026-03-10',
        splits: [
          { category: 'Food', amount: 50 },
          { category: 'Bills', amount: 49.96 }
        ]
      });
    expect(badRes.status).toBe(400);

    const mockClient = {
      query: jest.fn(async (sql, params) => {
        if (sql.includes('INSERT INTO transactions')) {
          return { rows: [{ id: 1, amount: params[2], original_amount: params[10], original_currency: params[11], exchange_rate: params[12] }] };
        }
        return { rows: [] };
      }),
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(mockClient);

    const goodRes = await request(app)
      .post('/api/transactions/split')
      .set('Cookie', makeCookie())
      .send({
        description: 'USD Hotel',
        total_amount: 100,
        type: 'expense',
        date: '2026-03-10',
        currency: 'USD',
        exchange_rate: 85,
        splits: [
          { category: 'Travel', amount: 60 },
          { category: 'Food', amount: 40 }
        ]
      });
    expect(goodRes.status).toBe(201);
    expect(goodRes.body.total_amount).toBe(8500);
    expect(goodRes.body.transactions[0].amount).toBe(5100);
    expect(goodRes.body.transactions[1].amount).toBe(3400);
  });

  test('FL-50: GET /api/budgets aggregates expenses across canonical category aliases', async () => {
    jest.spyOn(db, 'all')
      .mockResolvedValueOnce([{ id: 1, category: 'Food', monthly_limit: 5000 }])
      .mockResolvedValueOnce([
        { category: 'food', t: '1200' },
        { category: 'Dining', t: '800' }
      ]);

    const res = await request(app)
      .get('/api/budgets')
      .set('Cookie', makeCookie());

    expect(res.status).toBe(200);
    expect(res.body[0].spent).toBe(2000);
    expect(res.body[0].percent).toBe(40);
  });

  test('FL-51: Group settlements include 1-cent debts', async () => {
    jest.spyOn(db, 'get').mockImplementation(async (sql) => {
      if (sql.includes('FROM users WHERE id=')) {
        return { id: 1, name: 'Test', email: 'user@example.com', currency: 'INR', timezone: 'Asia/Kolkata', token_version: 1 };
      }
      if (sql.includes('FROM groups WHERE id=')) return { id: 5, user_id: 1, name: 'Trip' };
      return null;
    });
    jest.spyOn(db, 'all')
      .mockResolvedValueOnce([{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }])
      .mockResolvedValueOnce([{ id: 10, group_id: 5, payer_id: 1, amount: 0.01 }])
      .mockResolvedValueOnce([{ expense_id: 10, member_id: 2, split_amount: 0.01 }]);

    const res = await request(app)
      .get('/api/groups/5')
      .set('Cookie', makeCookie());

    expect(res.status).toBe(200);
    expect(res.body.settlements).toHaveLength(1);
    expect(res.body.settlements[0].amount).toBe(0.01);
  });

  test('FL-55: Group custom splits reject duplicate member IDs', async () => {
    jest.spyOn(db, 'get').mockImplementation(async (sql) => {
      if (sql.includes('FROM users WHERE id=')) {
        return { id: 1, name: 'Test', email: 'user@example.com', currency: 'INR', timezone: 'Asia/Kolkata', token_version: 1 };
      }
      if (sql.includes('FROM groups WHERE id=')) return { id: 5, user_id: 1, name: 'Trip' };
      if (sql.includes('FROM group_members WHERE id=')) return { id: 1 };
      return null;
    });
    jest.spyOn(db, 'all').mockResolvedValueOnce([{ id: 1 }, { id: 2 }]);

    const res = await request(app)
      .post('/api/groups/5/expenses')
      .set('Cookie', makeCookie())
      .send({
        payer_id: 1,
        description: 'Snacks',
        amount: 100,
        splits: [
          { member_id: 2, split_amount: 50 },
          { member_id: 2, split_amount: 50 }
        ]
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Duplicate member ID/i);
  });

  test('FL-58: GET /api/summary zero-fills missing calendar months in 6-month trend', async () => {
    jest.spyOn(db, 'get').mockImplementation(async (sql) => {
      if (sql.includes('FROM users WHERE id=')) {
        return { id: 1, name: 'Test', email: 'user@example.com', currency: 'INR', timezone: 'Asia/Kolkata', token_version: 1 };
      }
      if (sql.includes("type='income'")) return { t: 1000, cnt: 1 };
      if (sql.includes("type='expense'")) return { t: 400, cnt: 1 };
      return null;
    });
    jest.spyOn(db, 'all')
      .mockResolvedValueOnce([]) // byCategory
      .mockResolvedValueOnce([]) // topDays
      .mockResolvedValueOnce([{ month: '2026-06', income: '1000', expense: '400' }]) // monthlyTrend
      .mockResolvedValueOnce([]); // last3

    const res = await request(app)
      .get('/api/summary?month=6&year=2026')
      .set('Cookie', makeCookie());

    expect(res.status).toBe(200);
    expect(res.body.monthlyTrend).toHaveLength(6);
    expect(res.body.monthlyTrend.map(m => m.month)).toEqual([
      '2026-06', '2026-05', '2026-04', '2026-03', '2026-02', '2026-01'
    ]);
    expect(res.body.monthlyTrend[1]).toEqual({ month: '2026-05', income: 0, expense: 0 });
  });

  test('F-03: convertCurrency surfaces rateSource, rateAsOf, isFallback, and isStale', () => {
    const { convertCurrency } = require('../src/services/currency');
    const conv = convertCurrency(100, 'USD', 'INR');
    expect(conv.rateSource).toBeDefined();
    expect(['live', 'fallback']).toContain(conv.rateSource);
    expect(typeof conv.isFallback).toBe('boolean');
    expect(typeof conv.isStale).toBe('boolean');
    expect(conv.rateAsOf).toBeTruthy();

    const custom = convertCurrency(100, 'USD', 'INR', 86);
    expect(custom.rateSource).toBe('custom');
    expect(custom.isFallback).toBe(false);
    expect(custom.isStale).toBe(false);
    expect(custom.converted).toBe(8600);
  });

  test('F-04: README rate-limit documentation matches runtime RATE_LIMITS config', () => {
    const fs = require('fs');
    const path = require('path');
    const { RATE_LIMITS } = require('../src/middleware/security');
    const readme = fs.readFileSync(path.resolve(__dirname, '../../README.md'), 'utf8');

    expect(readme).toContain(`\`login\` ${RATE_LIMITS.login.max}`);
    expect(readme).toContain(`\`register\` ${RATE_LIMITS.register.max}`);
    expect(readme).toContain(`\`forgot\` ${RATE_LIMITS.forgot.max}`);
    expect(readme).toContain(`\`reset\` ${RATE_LIMITS.reset.max}`);
    expect(readme).toContain(`\`demo\` ${RATE_LIMITS.demo.max}`);
    expect(readme).toContain(`\`credential\` ${RATE_LIMITS.credential.max}`);
    expect(readme).toContain(`${RATE_LIMITS.api.max} / ${RATE_LIMITS.api.windowMinutes} min`);
    expect(readme).toContain(`${RATE_LIMITS.ai.max} / ${RATE_LIMITS.ai.windowMinutes} min`);
  });

  test('F-02 & F-10: Native token storage avoids localStorage duplication and SW scopes cache cleanup', async () => {
    const fs = require('fs');
    const path = require('path');
    const vm = require('vm');

    // Verify sw.js scopes cache deletion to CACHE_PREFIX
    const swCode = fs.readFileSync(path.resolve(__dirname, '../../frontend/sw.js'), 'utf8');
    expect(swCode).toContain("const CACHE_PREFIX = 'flowledger-v'");
    expect(swCode).toContain('key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME');

    // Verify api.js does not write to localStorage when Capacitor Preferences succeeds
    const apiCode = fs.readFileSync(path.resolve(__dirname, '../../frontend/js/api.js'), 'utf8');
    const lsStore = { fl_token: 'legacy-token' };
    const prefStore = {};
    const sandbox = {
      window: {
        Capacitor: {
          isNativePlatform: () => true,
          Plugins: {
            Preferences: {
              get: async ({ key }) => ({ value: prefStore[key] || null }),
              set: async ({ key, value }) => { prefStore[key] = value; },
              remove: async ({ key }) => { delete prefStore[key]; }
            }
          }
        }
      },
      localStorage: {
        getItem: (k) => lsStore[k] ?? null,
        setItem: (k, v) => { lsStore[k] = String(v); },
        removeItem: (k) => { delete lsStore[k]; }
      },
      document: {}
    };
    vm.runInNewContext(`${apiCode}\nthis.__API = API;`, sandbox);

    await sandbox.__API.setToken('fresh-native-jwt');
    expect(prefStore.fl_token).toBe('fresh-native-jwt');
    expect(lsStore.fl_token).toBeUndefined();
    expect(await sandbox.__API.getToken()).toBe('fresh-native-jwt');

    await sandbox.__API.clearToken();
    expect(prefStore.fl_token).toBeUndefined();
    expect(lsStore.fl_token).toBeUndefined();
  });
});

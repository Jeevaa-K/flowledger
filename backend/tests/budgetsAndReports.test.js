jest.mock('../src/db', () => {
  const mockDb = { get: jest.fn(), all: jest.fn(), run: jest.fn(), query: jest.fn() };
  return {
    db: mockDb,
    pool: { query: jest.fn(), end: jest.fn() },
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

const { db, pool } = require('../src/db');
const budgetsRouter = require('../src/routes/budgets');
const reportsRouter = require('../src/routes/reports');
const transactionsRouter = require('../src/routes/transactions');

function getHandler(router, method, path) {
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === path && layer.route.methods[method.toLowerCase()]) {
      const handlers = layer.route.stack.map(s => s.handle);
      return handlers[handlers.length - 1];
    }
  }
  throw new Error(`Route ${method} ${path} not found`);
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k] = v; },
    json(d) { this.body = d; return this; },
    send(d) { this.body = d; return this; }
  };
}

describe('Budgets, Summary Aggregates & Reports', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  test('GET /budgets/suggest excludes partial current month and merges category aliases', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-05T12:00:00Z'));
    const handler = getHandler(budgetsRouter, 'get', '/budgets/suggest');

    db.all
      .mockResolvedValueOnce([]) // existing budgets
      .mockResolvedValueOnce([{ month: '2026-05' }, { month: '2026-04' }]) // 2 completed months
      .mockResolvedValueOnce([
        { category: 'Food', total_spent: '8000', tx_count: '10', latest_month_spent: '4000' },
        { category: 'groceries', total_spent: '2000', tx_count: '4', latest_month_spent: '1000' }
      ]);

    const res = makeRes();
    await handler({ user: { id: 1, currency: 'INR', timezone: 'Asia/Kolkata' } }, res);

    expect(res.statusCode).toBe(200);
    // Query window must exclude current partial month (date < '2026-06-01')
    const monthsQuery = db.all.mock.calls[1];
    expect(monthsQuery[0]).toContain('date >= $2 AND date < $3');
    expect(monthsQuery[1]).toEqual([1, '2026-03-01', '2026-06-01']);

    // Merged "Food" + "groceries" = 10000 across 2 completed months -> 5000 avg
    expect(res.body.activeMonthsCount).toBe(2);
    expect(res.body.suggestions).toHaveLength(1);
    expect(res.body.suggestions[0].category).toBe('Food');
    expect(res.body.suggestions[0].avgMonthlySpend).toBe(5000);
    jest.useRealTimers();
  });

  test('POST /budgets/apply-suggestions normalizes categories and runs atomically', async () => {
    const handler = getHandler(budgetsRouter, 'post', '/budgets/apply-suggestions');
    db.run.mockResolvedValue({ rows: [] });

    const res = makeRes();
    await handler({
      user: { id: 1, currency: 'INR' },
      body: {
        budgets: [
          { category: 'groceries', monthly_limit: 6000 },
          { category: 'rent', monthly_limit: 20000 }
        ]
      }
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.count).toBe(2);
    const inserts = db.run.mock.calls.filter(c => typeof c[0] === 'string' && c[0].includes('INSERT INTO budgets'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0][1][1]).toBe('Food');
    expect(inserts[1][1][1]).toBe('Bills');
  });

  test('GET /summary returns server-aggregated topDays', async () => {
    const handler = getHandler(transactionsRouter, 'get', '/summary');
    db.get
      .mockResolvedValueOnce({ t: '50000' })
      .mockResolvedValueOnce({ t: '12000' });
    db.all
      .mockResolvedValueOnce([{ category: 'Food', total: '5000', count: '3' }])
      .mockResolvedValueOnce([{ date: '2026-05-10', total: '4500' }])
      .mockResolvedValueOnce([{ month: '2026-05', income: '50000', expense: '12000' }])
      .mockResolvedValueOnce([{ month: '2026-04', expense: '10000' }]);

    const res = makeRes();
    await handler({ user: { id: 1, timezone: 'Asia/Kolkata' }, query: {} }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.topDays).toEqual([{ date: '2026-05-10', total: 4500 }]);
  });

  test('GET /export/csv enforces 50,000 row cap and sets X-Export-Truncated', async () => {
    const handler = getHandler(reportsRouter, 'get', '/export/csv');
    const fakeRows = Array.from({ length: 50001 }, (_, idx) => ({
      date: '2026-05-01',
      type: 'expense',
      category: 'Food',
      description: `Item ${idx}`,
      amount: 10,
      original_amount: 10,
      original_currency: 'INR',
      notes: '',
      tags: []
    }));
    db.all.mockResolvedValueOnce(fakeRows);

    const res = makeRes();
    await handler({ user: { id: 1, timezone: 'Asia/Kolkata' } }, res);

    expect(res.headers['X-Export-Truncated']).toBe('true');
    const lines = res.body.split('\r\n');
    expect(lines).toHaveLength(50001); // 1 header + 50,000 rows
  });

  test('GET /burnrate computes projection and pace', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-15T10:00:00Z'));
    const handler = getHandler(reportsRouter, 'get', '/burnrate');
    pool.query.mockResolvedValueOnce({ rows: [{ income: '100000', expense: '30000' }] });

    const res = makeRes();
    await handler({ user: { id: 1, timezone: 'UTC' }, query: { month: '5', year: '2026' } }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.dailyRate).toBe(2000);
    expect(res.body.pace).toBe('safe');
    jest.useRealTimers();
  });
});

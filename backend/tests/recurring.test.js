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

const { db, pool } = require('../src/db');
const authRouter = require('../src/routes/auth');
const recurringRouter = require('../src/routes/recurring');
const { addPeriod, processDueRecurring } = require('../src/jobs/recurring');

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
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; }
  };
  return res;
}

describe('Demo seed & recurring job', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  test('seedDemoData in December sets recurring next_date to January of next year, not past year', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-15T10:00:00Z'));
    db.run.mockImplementation(async (sql) => {
      if (sql.includes('SELECT id FROM accounts')) return { rows: [{ id: 10 }] };
      if (sql.includes('INSERT INTO accounts')) return { rows: [{ id: 11 }] };
      return { rows: [] };
    });

    await authRouter.seedDemoData(1, 'Asia/Kolkata');

    const recurringInsert = db.run.mock.calls.find(
      c => typeof c[0] === 'string' && c[0].includes('INSERT INTO recurring')
    );
    expect(recurringInsert).toBeDefined();
    expect(recurringInsert[1][1]).toBe('2027-01-01');
    expect(recurringInsert[1][3]).toBe('2027-01-07');
    jest.useRealTimers();
  });

  test('addPeriod clamps month-end dates and preserves anchorDay', () => {
    const feb = addPeriod('2026-01-31', 'monthly', 31);
    expect(feb.toISOString().slice(0, 10)).toBe('2026-02-28');

    const mar = addPeriod(feb, 'monthly', 31);
    expect(mar.toISOString().slice(0, 10)).toBe('2026-03-31');

    const leapFeb = addPeriod('2024-01-31', 'monthly', 31);
    expect(leapFeb.toISOString().slice(0, 10)).toBe('2024-02-29');

    expect(addPeriod('2026-03-01', 'weekly').toISOString().slice(0, 10)).toBe('2026-03-08');
    expect(addPeriod('2026-03-01', 'yearly').toISOString().slice(0, 10)).toBe('2027-03-01');
  });

  test('processDueRecurring skips execution if advisory lock is already held', async () => {
    const mockLockClient = {
      query: jest.fn().mockResolvedValue({ rows: [{ locked: false }] }),
      release: jest.fn()
    };
    pool.connect.mockResolvedValue(mockLockClient);

    await processDueRecurring();

    expect(db.all).not.toHaveBeenCalled();
    expect(mockLockClient.release).toHaveBeenCalledTimes(1);
  });

  test('processDueRecurring posts due transactions and advances next_date', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-15T10:00:00Z'));
    const mockLockClient = {
      query: jest.fn().mockResolvedValue({ rows: [{ locked: true }] }),
      release: jest.fn()
    };
    pool.connect.mockResolvedValue(mockLockClient);

    db.all.mockResolvedValueOnce([
      {
        id: 5,
        user_id: 1,
        description: 'Rent',
        amount: 1000,
        original_amount: 1000,
        original_currency: 'INR',
        type: 'expense',
        category: 'Bills',
        frequency: 'monthly',
        next_date: '2026-05-01',
        account_id: 2,
        timezone: 'UTC',
        user_currency: 'INR',
        tags: ['rent']
      }
    ]);

    db.run.mockImplementation(async (sql) => {
      if (sql.includes('SELECT next_date FROM recurring')) {
        return { rows: [{ next_date: '2026-05-01' }] };
      }
      return { rows: [] };
    });

    await processDueRecurring();

    const txnInserts = db.run.mock.calls.filter(
      c => typeof c[0] === 'string' && c[0].includes('INSERT INTO transactions')
    );
    expect(txnInserts).toHaveLength(2); // 2026-05-01 and 2026-06-01
    expect(txnInserts[0][1][5]).toBe('2026-05-01');
    expect(txnInserts[1][1][5]).toBe('2026-06-01');

    const updateNext = db.run.mock.calls.find(
      c => typeof c[0] === 'string' && c[0].includes('UPDATE recurring SET next_date')
    );
    expect(updateNext[1]).toEqual(['2026-07-01', 5]);
    jest.useRealTimers();
  });

  test('PUT /recurring/:id with currency: null for USD user uses USD, not INR', async () => {
    const handler = getHandler(recurringRouter, 'put', '/recurring/:id');
    db.get.mockResolvedValueOnce({
      id: 7,
      user_id: 1,
      description: 'Gym',
      amount: 50,
      original_amount: 50,
      original_currency: 'USD',
      currency: 'USD',
      type: 'expense',
      category: 'Health',
      frequency: 'monthly',
      next_date: '2026-07-01',
      active: 1,
      account_id: 1,
      tags: []
    });
    db.get.mockImplementationOnce(async (sql, params) => ({
      id: 7,
      amount: params[1],
      currency: params[8],
      original_currency: params[10]
    }));

    const req = {
      params: { id: '7' },
      user: { id: 1, currency: 'USD' },
      body: { amount: 60, currency: null }
    };
    const res = makeRes();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.amount).toBe(60);
    expect(res.body.currency).toBe('USD');
    expect(res.body.original_currency).toBe('USD');
  });
});

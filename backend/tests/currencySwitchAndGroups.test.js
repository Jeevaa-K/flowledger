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

const { db } = require('../src/db');
const authRouter = require('../src/routes/auth');
const groupsRouter = require('../src/routes/groups');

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
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; }
  };
}

describe('Lossless Currency Switch & Group Expense Splits', () => {
  beforeEach(() => jest.clearAllMocks());

  test('PUT /auth/profile INR -> USD -> INR is lossless and keeps group splits summing to total', async () => {
    const handler = getHandler(authRouter, 'put', '/auth/profile');

    // Stateful in-memory DB rows for round-trip INR -> USD -> INR
    const state = {
      userCurrency: 'INR',
      budgets: [{ id: 1, monthly_limit: 5000, original_limit: 5000, original_currency: 'INR' }],
      goals: [{ id: 2, target: 100000, saved: 25000, original_target: 100000, original_saved: 25000, original_currency: 'INR' }],
      accounts: [{ id: 3, starting_balance: 10000, currency: 'INR', original_starting_balance: 10000, original_currency: 'INR' }],
      groupExpenses: [{ id: 10, amount: 100, original_amount: 100, original_currency: 'INR' }],
      groupSplits: [
        { id: 101, expense_id: 10, split_amount: 33.34, original_split_amount: 33.34, original_currency: 'INR' },
        { id: 102, expense_id: 10, split_amount: 33.33, original_split_amount: 33.33, original_currency: 'INR' },
        { id: 103, expense_id: 10, split_amount: 33.33, original_split_amount: 33.33, original_currency: 'INR' }
      ]
    };

    db.run.mockImplementation(async (sql, params) => {
      if (sql.includes('SELECT currency FROM users')) return { rows: [{ currency: state.userCurrency }] };
      if (sql.includes('FROM transactions')) return { rows: [] };
      if (sql.includes('FROM accounts')) return { rows: state.accounts };
      if (sql.includes('FROM budgets')) return { rows: state.budgets };
      if (sql.includes('FROM goals')) return { rows: state.goals };
      if (sql.includes('FROM recurring')) return { rows: [] };
      if (sql.includes('FROM group_expenses')) return { rows: state.groupExpenses };
      if (sql.includes('FROM group_splits')) return { rows: state.groupSplits };

      if (sql.includes('UPDATE accounts SET')) {
        const a = state.accounts.find(x => x.id === params[4]);
        a.starting_balance = params[0];
        a.currency = params[1];
        a.original_starting_balance = params[2];
        a.original_currency = params[3];
      } else if (sql.includes('UPDATE budgets SET')) {
        const b = state.budgets.find(x => x.id === params[3]);
        b.monthly_limit = params[0];
        b.original_limit = params[1];
        b.original_currency = params[2];
      } else if (sql.includes('UPDATE goals SET')) {
        const g = state.goals.find(x => x.id === params[5]);
        g.target = params[0];
        g.saved = params[1];
        g.original_target = params[2];
        g.original_saved = params[3];
        g.original_currency = params[4];
      } else if (sql.includes('UPDATE group_expenses SET')) {
        const ge = state.groupExpenses.find(x => x.id === params[3]);
        ge.amount = params[0];
        ge.original_amount = params[1];
        ge.original_currency = params[2];
      } else if (sql.includes('UPDATE group_splits SET')) {
        const gs = state.groupSplits.find(x => x.id === params[3]);
        gs.split_amount = params[0];
        gs.original_split_amount = params[1];
        gs.original_currency = params[2];
      } else if (sql.includes('UPDATE users SET')) {
        if (params[1]) state.userCurrency = params[1];
      }
      return { rows: [] };
    });

    // 1. Switch INR -> USD
    const res1 = makeRes();
    await handler({ user: { id: 1 }, body: { currency: 'USD' } }, res1);
    expect(res1.statusCode).toBe(200);
    expect(state.userCurrency).toBe('USD');

    const usdExpTotal = state.groupExpenses[0].amount;
    const usdSplitsSum = Number(state.groupSplits.reduce((s, x) => s + x.split_amount, 0).toFixed(2));
    expect(usdSplitsSum).toBe(usdExpTotal); // Zero cent drift!

    // 2. Switch USD -> INR
    const res2 = makeRes();
    await handler({ user: { id: 1 }, body: { currency: 'INR' } }, res2);
    expect(res2.statusCode).toBe(200);
    expect(state.userCurrency).toBe('INR');

    // Exact original values restored with zero round-trip loss
    expect(state.budgets[0].monthly_limit).toBe(5000);
    expect(state.goals[0].target).toBe(100000);
    expect(state.goals[0].saved).toBe(25000);
    expect(state.accounts[0].starting_balance).toBe(10000);
    expect(state.groupExpenses[0].amount).toBe(100);
    expect(state.groupSplits.map(s => s.split_amount)).toEqual([33.34, 33.33, 33.33]);
  });

  test('GET /groups/:id calculates member balances and settlement suggestions', async () => {
    const handler = getHandler(groupsRouter, 'get', '/groups/:id');
    db.get.mockResolvedValueOnce({ id: 1, user_id: 1, name: 'Trip' });
    db.all
      .mockResolvedValueOnce([
        { id: 10, name: 'Alice (You)' },
        { id: 11, name: 'Bob' }
      ])
      .mockResolvedValueOnce([
        { id: 50, group_id: 1, payer_id: 10, payer_name: 'Alice (You)', amount: '1000', is_settlement: false }
      ])
      .mockResolvedValueOnce([
        { id: 1, expense_id: 50, member_id: 10, member_name: 'Alice (You)', split_amount: '500' },
        { id: 2, expense_id: 50, member_id: 11, member_name: 'Bob', split_amount: '500' }
      ]);

    const res = makeRes();
    await handler({ params: { id: '1' }, user: { id: 1 } }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.balances.find(b => b.id === 10).net).toBe(500);
    expect(res.body.balances.find(b => b.id === 11).net).toBe(-500);
    expect(res.body.settlements).toEqual([
      { from_id: 11, from_name: 'Bob', to_id: 10, to_name: 'Alice (You)', amount: 500 }
    ]);
  });

  test('POST /groups/:id/expenses rejects splits whose sum does not match total', async () => {
    const handler = getHandler(groupsRouter, 'post', '/groups/:id/expenses');
    db.get
      .mockResolvedValueOnce({ id: 1 }) // group
      .mockResolvedValueOnce({ id: 10 }); // payer
    db.all.mockResolvedValueOnce([{ id: 10 }, { id: 11 }]);

    const res = makeRes();
    await handler({
      params: { id: '1' },
      user: { id: 1, currency: 'INR' },
      body: {
        description: 'Dinner',
        amount: 100,
        payer_id: 10,
        splits: [
          { member_id: 10, split_amount: 40 },
          { member_id: 11, split_amount: 40 }
        ]
      }
    }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/Sum of splits/i);
  });
});

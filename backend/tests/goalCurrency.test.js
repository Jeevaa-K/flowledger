const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const { db, pool } = require('../src/db');
const { JWT_SECRET } = require('../src/config');

const app = createApp();

function makeCookie(userId = 1, email = 'user@example.com') {
  const token = jwt.sign({ id: userId, email, token_version: 1 }, JWT_SECRET, { expiresIn: '1h' });
  return `fl_session=${token}`;
}

describe('Goal Currency Bookkeeping & Request ID Reuse', () => {
  beforeEach(() => {
    jest.spyOn(db, 'get').mockImplementation(async (sql) => {
      if (sql.includes('FROM users WHERE id=')) {
        return {
          id: 1,
          name: 'Test User',
          email: 'user@example.com',
          currency: 'USD',
          theme: 'light',
          timezone: 'UTC',
          ai_consent: false,
          token_version: 1
        };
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

  test('Editing only saved amount after currency switch rebases both original_target and original_saved to current currency', async () => {
    let updateParams = null;
    db.get.mockImplementation(async (sql, params) => {
      if (sql.includes('FROM users WHERE id=')) {
        return {
          id: 1,
          name: 'Test User',
          email: 'user@example.com',
          currency: 'USD',
          theme: 'light',
          timezone: 'UTC',
          ai_consent: false,
          token_version: 1
        };
      }
      if (sql.includes('SELECT * FROM goals WHERE id=$1')) {
        return {
          id: 10,
          user_id: 1,
          name: 'Emergency Fund',
          target: 100,
          saved: 20,
          target_date: null,
          original_target: 8350,
          original_saved: 1670,
          original_currency: 'INR'
        };
      }
      if (sql.includes('UPDATE goals SET')) {
        updateParams = params;
        return {
          id: 10,
          user_id: 1,
          name: 'Emergency Fund',
          target: params[1],
          saved: params[2],
          target_date: params[3],
          original_target: params[4],
          original_saved: params[5],
          original_currency: params[6]
        };
      }
      return null;
    });

    const res = await request(app)
      .put('/api/goals/10')
      .set('Cookie', makeCookie())
      .send({ saved: 50 });

    expect(res.status).toBe(200);
    expect(res.body.saved).toBe(50);
    expect(updateParams[4]).toBe(100);
    expect(updateParams[5]).toBe(50);
    expect(updateParams[6]).toBe('USD');
  });

  test('Savings deposit stores original_target and original_saved in the same current currency', async () => {
    let updateParams = null;
    const mockClient = {
      query: jest.fn(async (sql, params) => {
        if (sql.includes('FROM goal_savings_requests')) return { rows: [] };
        if (sql.includes('FROM goals WHERE id=$1')) {
          return {
            rows: [{
              id: 10,
              user_id: 1,
              name: 'Vacation',
              target: 500,
              saved: 100,
              target_date: null,
              original_target: 41750,
              original_saved: 8350,
              original_currency: 'INR'
            }]
          };
        }
        if (sql.includes('UPDATE goals SET')) {
          updateParams = params;
          return {
            rows: [{
              id: 10,
              user_id: 1,
              name: 'Vacation',
              target: 500,
              saved: params[0],
              target_date: null,
              original_target: params[1],
              original_saved: params[2],
              original_currency: params[3]
            }]
          };
        }
        return { rows: [] };
      }),
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(mockClient);

    const res = await request(app)
      .post('/api/goals/10/savings')
      .set('Cookie', makeCookie())
      .send({ mode: 'deposit', amount: 50, request_id: 'req-deposit-1' });

    expect(res.status).toBe(200);
    expect(res.body.goal.saved).toBe(150);
    expect(updateParams).toEqual([150, 500, 150, 'USD', 10, 1]);
  });

  test('Reusing a request_id belonging to another goal returns 409 without updating the goal', async () => {
    const mockClient = {
      query: jest.fn(async (sql) => {
        if (sql.includes('FROM goal_savings_requests')) {
          return {
            rows: [{
              goal_id: 99,
              response_json: { goal: { id: 99, saved: 200 }, transaction: null }
            }]
          };
        }
        return { rows: [] };
      }),
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(mockClient);

    const res = await request(app)
      .post('/api/goals/10/savings')
      .set('Cookie', makeCookie())
      .send({ mode: 'deposit', amount: 50, request_id: 'req-other-goal' });

    expect(res.status).toBe(409);
    expect(mockClient.query.mock.calls.some(c => c[0].includes('UPDATE goals'))).toBe(false);
  });
});

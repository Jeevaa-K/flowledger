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

describe('CSV Export & Import Round-Trip', () => {
  beforeEach(() => {
    jest.spyOn(db, 'get').mockImplementation(async (sql) => {
      if (sql.includes('FROM users WHERE id=')) {
        return {
          id: 1,
          name: 'Test User',
          email: 'user@example.com',
          currency: 'INR',
          theme: 'light',
          timezone: 'Asia/Kolkata',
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

  test('Exports BaseCurrency and preserves exported base amount, original units, notes, and tags on import', async () => {
    db.all.mockResolvedValueOnce([
      {
        date: '2026-03-15',
        type: 'expense',
        category: 'Travel',
        description: 'Flight Ticket',
        amount: 8350,
        original_amount: 100,
        original_currency: 'USD',
        notes: 'Booked early',
        tags: ['trip', 'flight']
      }
    ]);

    const exportRes = await request(app)
      .get('/api/transactions/export-csv')
      .set('Cookie', makeCookie());

    expect(exportRes.status).toBe(200);
    expect(exportRes.text).toContain('Date,Type,Category,Description,Amount,OriginalAmount,OriginalCurrency,BaseCurrency,Notes,Tags');
    expect(exportRes.text).toContain('"Flight Ticket",8350,100,"USD","INR","Booked early","trip;flight"');

    const inserted = [];
    const mockClient = {
      query: jest.fn(async (sql, params) => {
        if (sql.includes('INSERT INTO transactions')) {
          inserted.push(params);
        }
        return { rows: [] };
      }),
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(mockClient);

    const importRes = await request(app)
      .post('/api/transactions/import')
      .set('Cookie', makeCookie())
      .send({
        transactions: [
          {
            date: '2026-03-15',
            type: 'expense',
            category: 'Travel',
            description: 'Flight Ticket',
            amount: 8350,
            original_amount: 100,
            original_currency: 'USD',
            base_currency: 'INR',
            notes: 'Booked early',
            tags: ['trip', 'flight']
          }
        ]
      });

    expect(importRes.status).toBe(200);
    expect(importRes.body.imported).toBe(1);
    expect(inserted).toHaveLength(1);
    // [user_id, description, amount, type, category, date, accId, cleanTags, cleanNotes, origAmount, origCurrCode, exchangeRate]
    expect(inserted[0][2]).toBe(8350);
    expect(inserted[0][7]).toEqual(['trip', 'flight']);
    expect(inserted[0][8]).toBe('Booked early');
    expect(inserted[0][9]).toBe(100);
    expect(inserted[0][10]).toBe('USD');
    expect(inserted[0][11]).toBe(83.5);
  });

  test('Rejects rows with an unsupported original_currency', async () => {
    const mockClient = {
      query: jest.fn(async () => ({ rows: [] })),
      release: jest.fn()
    };
    jest.spyOn(pool, 'connect').mockResolvedValueOnce(mockClient);

    const importRes = await request(app)
      .post('/api/transactions/import')
      .set('Cookie', makeCookie())
      .send({
        transactions: [
          {
            date: '2026-03-15',
            type: 'expense',
            category: 'Food',
            description: 'Lunch',
            amount: 500,
            original_amount: 10,
            original_currency: 'XYZ'
          }
        ]
      });

    expect(importRes.status).toBe(200);
    expect(importRes.body.imported).toBe(0);
    expect(importRes.body.invalid).toBe(1);
    expect(importRes.body.rejectedRows[0].reason).toMatch(/Unsupported original currency/i);
  });
});

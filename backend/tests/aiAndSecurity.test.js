const mockGroqCreate = jest.fn();

jest.mock('groq-sdk', () => jest.fn().mockImplementation(() => ({
  chat: { completions: { create: mockGroqCreate } },
  models: { list: jest.fn().mockResolvedValue({ data: [] }) }
})));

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

process.env.GROQ_API_KEY = 'gsk_test_key_12345';

const zlib = require('zlib');
const { EventEmitter } = require('events');
const { db } = require('../src/db');
const { compressionMiddleware } = require('../src/middleware/compression');
const aiService = require('../src/services/ai');
const aiChatRouter = require('../src/routes/aiChat');
const aiToolsRouter = require('../src/routes/aiTools');
const transactionsRouter = require('../src/routes/transactions');
const authRouter = require('../src/routes/auth');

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

describe('AI Routes, Reasoning Budgets, Privacy & Validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('createGroqCompletion passes reasoning_effort: none for qwen models when disableReasoning is true', async () => {
    mockGroqCreate.mockResolvedValueOnce({ choices: [{ message: { content: '{"ok":true}' } }] });
    await aiService.createGroqCompletion({
      model: 'qwen/qwen3.8-27b',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1000,
      disableReasoning: true
    });

    expect(mockGroqCreate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'qwen/qwen3.8-27b',
      reasoning_effort: 'none',
      max_tokens: 1000
    }));
  });

  test('Langfuse is disabled by default even when keys are configured unless LANGFUSE_ENABLED=true', () => {
    expect(aiService.langfuse).toBeNull();
  });

  test('POST /ai/chat extracts partial reply if JSON response is truncated instead of leaking raw JSON', async () => {
    const handler = getHandler(aiChatRouter, 'post', '/ai/chat');

    db.all
      .mockResolvedValueOnce([{ category: 'Food' }]) // categories
      .mockResolvedValueOnce([]) // top cats
      .mockResolvedValueOnce([]) // recent
      .mockResolvedValueOnce([]) // monthlyHistory
      .mockResolvedValueOnce([]) // monthlyCategoryRows
      .mockResolvedValueOnce([]) // accounts
      .mockResolvedValueOnce([]) // groups
      .mockResolvedValueOnce([{ role: 'user', content: 'How am I doing?' }]); // history

    db.get
      .mockResolvedValueOnce({ income: 1000, expense: 200 }) // summary
      .mockResolvedValueOnce({ income: 1000, expense: 200 }) // ytd
      .mockResolvedValueOnce({ id: 55 }); // new session

    db.run.mockResolvedValue({});

    mockGroqCreate.mockResolvedValueOnce({
      choices: [{ message: { content: '{"reply": "You spent 200 this month.\\nKeep saving!' } }]
    });

    const res = makeRes();
    await handler({
      user: { id: 1, ai_consent: true, currency: 'INR', timezone: 'Asia/Kolkata' },
      body: { message: 'How am I doing?' }
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.reply).toBe('You spent 200 this month.\nKeep saving!');
    expect(res.body.reply).not.toContain('{"reply"');
  });

  test('POST /ai/parse-sms preserves unredacted reference_no and account match while redacting text sent to Groq', async () => {
    const handler = getHandler(aiToolsRouter, 'post', '/ai/parse-sms');

    db.all
      .mockResolvedValueOnce([{ category: 'Food' }])
      .mockResolvedValueOnce([{ id: 9, name: 'HDFC 1234', type: 'bank' }]);

    mockGroqCreate.mockResolvedValueOnce({
      choices: [{
        message: {
          content: JSON.stringify({
            amount: 450,
            type: 'expense',
            merchant: 'Swiggy',
            description: 'Paid to Swiggy',
            category: 'Food',
            account_id: null,
            date: '2026-06-01',
            reference_no: '[REDACTED_NUMBER]',
            balance: null,
            tags: ['upi']
          })
        }
      }]
    });

    const sms = 'INR 450.00 debited from A/c XX1234 on 01-06-26 at Swiggy. Ref No 431712345678. Avl Bal INR 12500.50';
    const res = makeRes();
    await handler({
      user: { id: 1, ai_consent: true, timezone: 'Asia/Kolkata' },
      body: { sms }
    }, res);

    // Ensure Groq only saw redacted SMS
    const sentPrompt = mockGroqCreate.mock.calls[0][0].messages[1].content;
    expect(sentPrompt).toContain('[REDACTED_NUMBER]');
    expect(sentPrompt).toContain('[REDACTED_ACCOUNT]');
    expect(sentPrompt).not.toContain('431712345678');

    // Ensure response restores real reference_no, account_id, and balance locally
    expect(res.statusCode).toBe(200);
    expect(res.body.result.account_id).toBe(9);
    expect(res.body.result.reference_no).toBe('431712345678');
    expect(res.body.result.balance).toBe(12500.5);
  });

  test('GET /ai/history returns the newest 30 messages in chronological order', async () => {
    const handler = getHandler(aiChatRouter, 'get', '/ai/history');
    db.all.mockResolvedValueOnce([
      { role: 'assistant', content: 'newest', created_at: '2026-06-02' },
      { role: 'user', content: 'older', created_at: '2026-06-01' }
    ]);

    const res = makeRes();
    await handler({ user: { id: 1 } }, res);

    expect(db.all).toHaveBeenCalledWith(expect.stringContaining('ORDER BY created_at DESC LIMIT 30'), [1]);
    expect(res.body.map(m => m.content)).toEqual(['older', 'newest']);
  });

  test('POST /transactions/split rejects >50 parts and >500-char notes', async () => {
    const handler = getHandler(transactionsRouter, 'post', '/transactions/split');

    const tooManySplits = Array.from({ length: 51 }, () => ({ category: 'Food', amount: 10 }));
    const res1 = makeRes();
    await handler({
      user: { id: 1, currency: 'INR' },
      body: { description: 'Big', total_amount: 510, date: '2026-06-01', splits: tooManySplits }
    }, res1);
    expect(res1.statusCode).toBe(400);
    expect(res1.body.error).toMatch(/50/);

    const res2 = makeRes();
    await handler({
      user: { id: 1, currency: 'INR' },
      body: {
        description: 'Bill',
        total_amount: 100,
        date: '2026-06-01',
        splits: [
          { category: 'Food', amount: 50, note: 'x'.repeat(501) },
          { category: 'Bills', amount: 50 }
        ]
      }
    }, res2);
    expect(res2.statusCode).toBe(400);
    expect(res2.body.error).toMatch(/500/);
  });

  test('PUT /transactions/:id with currency: null for USD user uses USD, not INR', async () => {
    const handler = getHandler(transactionsRouter, 'put', '/transactions/:id');
    db.get
      .mockResolvedValueOnce({
        id: 12,
        user_id: 1,
        description: 'Coffee',
        amount: 5,
        type: 'expense',
        category: 'Food',
        date: '2026-06-01',
        account_id: null,
        tags: [],
        notes: null,
        original_amount: 5,
        original_currency: 'USD',
        exchange_rate: 1
      })
      .mockResolvedValueOnce({ currency: 'USD' })
      .mockImplementationOnce(async (_sql, params) => ({
        id: 12,
        amount: params[1],
        original_currency: params[9]
      }));

    const res = makeRes();
    await handler({
      params: { id: '12' },
      user: { id: 1, currency: 'USD' },
      body: { amount: 12, currency: null }
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.amount).toBe(12);
    expect(res.body.original_currency).toBe('USD');
  });

  test('POST /auth/register blocks registering the reserved demo email', async () => {
    const handler = getHandler(authRouter, 'post', '/auth/register');
    const res = makeRes();
    await handler({
      body: { name: 'Attacker', email: 'demo@flowledger.app', password: 'Password123' }
    }, res);

    expect(res.statusCode).toBe(403);
    expect(res.body.error).toMatch(/reserved/i);
  });

  test('compressionMiddleware gzips large JSON responses and skips small or PDF responses', (done) => {
    const runMockReq = (headers, contentType, body) => new Promise((resolve) => {
      const req = { method: 'GET', headers };
      const resHeaders = { 'content-type': contentType };
      const chunks = [];
      const res = new EventEmitter();
      res.statusCode = 200;
      res.setHeader = (k, v) => { resHeaders[k.toLowerCase()] = v; };
      res.getHeader = (k) => resHeaders[k.toLowerCase()];
      res.removeHeader = (k) => { delete resHeaders[k.toLowerCase()]; };
      res.writeHead = (code) => { res.statusCode = code; return res; };
      res.write = (chunk) => { if (chunk) chunks.push(Buffer.from(chunk)); return true; };
      res.end = (chunk) => {
        if (chunk) chunks.push(Buffer.from(chunk));
        res.emit('finish');
        resolve({ headers: resHeaders, body: Buffer.concat(chunks) });
      };
      compressionMiddleware(req, res, () => {
        res.end(body);
      });
    });

    const largeJson = JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => ({ id: i, text: 'hello world' })) });
    Promise.all([
      runMockReq({ 'accept-encoding': 'gzip' }, 'application/json', largeJson),
      runMockReq({ 'accept-encoding': 'gzip' }, 'application/json', '{"ok":true}'),
      runMockReq({ 'accept-encoding': 'gzip' }, 'application/pdf', 'x'.repeat(2000))
    ]).then(([compressedRes, smallRes, pdfRes]) => {
      expect(compressedRes.headers['content-encoding']).toBe('gzip');
      expect(zlib.gunzipSync(compressedRes.body).toString('utf8')).toBe(largeJson);

      expect(smallRes.headers['content-encoding']).toBeUndefined();
      expect(smallRes.body.toString('utf8')).toBe('{"ok":true}');

      expect(pdfRes.headers['content-encoding']).toBeUndefined();
      done();
    }).catch(done);
  });
});

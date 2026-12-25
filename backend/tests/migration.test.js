const { pool, db, initDB } = require('../src/db');

describe('Database schema migration versioning', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await pool.end().catch(() => {});
  });

  test('initDB runs only unapplied migrations and records them in schema_migrations', async () => {
    const mockLockClient = {
      query: jest.fn().mockResolvedValue({ rows: [] }),
      release: jest.fn()
    };
    const mockTxClient = {
      query: jest.fn().mockResolvedValue({ rows: [] }),
      release: jest.fn()
    };

    jest.spyOn(pool, 'connect')
      .mockResolvedValueOnce(mockLockClient) // advisory lock client
      .mockResolvedValueOnce(mockTxClient) // withTransaction for migration 2
      .mockResolvedValueOnce(mockTxClient) // withTransaction for migration 3
      .mockResolvedValueOnce(mockTxClient); // withTransaction for migration 4

    jest.spyOn(db, 'run').mockResolvedValue({ rows: [] });
    // Pretend migration 1 is already applied, migration 2 is pending
    jest.spyOn(db, 'all').mockResolvedValueOnce([{ version: 1 }]);

    await initDB();

    // Acquired and released advisory lock
    expect(mockLockClient.query).toHaveBeenCalledWith('SELECT pg_advisory_lock($1)', [expect.any(Number)]);
    expect(mockLockClient.query).toHaveBeenCalledWith('SELECT pg_advisory_unlock($1)', [expect.any(Number)]);
    expect(mockLockClient.release).toHaveBeenCalledTimes(1);

    // Did NOT re-run migration 1 (CREATE TABLE IF NOT EXISTS users)
    const txSqls = mockTxClient.query.mock.calls.map(c => c[0]);
    expect(txSqls.some(s => s.includes('CREATE TABLE IF NOT EXISTS users'))).toBe(false);
    // DID run migration 2 and recorded version 2
    expect(txSqls.some(s => s.includes('ALTER TABLE budgets ADD COLUMN IF NOT EXISTS original_limit'))).toBe(true);
    expect(mockTxClient.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO schema_migrations'),
      [2, '002_lossless_currency_columns']
    );
  });
});

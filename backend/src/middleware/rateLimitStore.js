const { pool } = require('../db');

/**
 * Shared PostgreSQL-backed store for express-rate-limit v7.
 * Ensures rate limits are enforced consistently across multiple app instances
 * and survive process restarts without requiring a separate Redis service.
 */
class PgRateLimitStore {
  constructor(prefix = 'rl') {
    this.prefix = prefix;
    this.windowMs = 15 * 60 * 1000;
  }

  init(options) {
    if (options && Number.isFinite(options.windowMs)) {
      this.windowMs = options.windowMs;
    }
  }

  _fullKey(key) {
    return `${this.prefix}:${key}`;
  }

  async increment(key) {
    const fullKey = this._fullKey(key);
    try {
      const res = await pool.query(
        `INSERT INTO rate_limits (key, hits, reset_at)
         VALUES ($1, 1, NOW() + ($2 || ' milliseconds')::interval)
         ON CONFLICT (key) DO UPDATE
           SET hits = CASE
             WHEN rate_limits.reset_at <= NOW() THEN 1
             ELSE rate_limits.hits + 1
           END,
           reset_at = CASE
             WHEN rate_limits.reset_at <= NOW() THEN NOW() + ($2 || ' milliseconds')::interval
             ELSE rate_limits.reset_at
           END
         RETURNING hits, reset_at`,
        [fullKey, String(this.windowMs)]
      );
      const row = res.rows && res.rows[0];
      return {
        totalHits: Number(row?.hits || 1),
        resetTime: row?.reset_at ? new Date(row.reset_at) : new Date(Date.now() + this.windowMs)
      };
    } catch (err) {
      // Fail open if DB is temporarily unavailable or table not yet migrated
      console.warn('PgRateLimitStore increment fallback:', err.message);
      return {
        totalHits: 1,
        resetTime: new Date(Date.now() + this.windowMs)
      };
    }
  }

  async decrement(key) {
    const fullKey = this._fullKey(key);
    try {
      await pool.query(
        'UPDATE rate_limits SET hits = GREATEST(hits - 1, 0) WHERE key = $1 AND reset_at > NOW()',
        [fullKey]
      );
    } catch (err) {
      console.warn('PgRateLimitStore decrement warning:', err.message);
    }
  }

  async resetKey(key) {
    const fullKey = this._fullKey(key);
    try {
      await pool.query('DELETE FROM rate_limits WHERE key = $1', [fullKey]);
    } catch (err) {
      console.warn('PgRateLimitStore resetKey warning:', err.message);
    }
  }
}

module.exports = { PgRateLimitStore };

const { pool } = require('../db');

const MAX_FALLBACK_KEYS = 10000;
const DEFAULT_QUERY_TIMEOUT_MS = 1500;

/**
 * Shared PostgreSQL-backed store for express-rate-limit v7.
 * Ensures rate limits are enforced consistently across multiple app instances
 * and survive process restarts without requiring a separate Redis service.
 *
 * On PostgreSQL errors/timeouts, falls back to a bounded in-memory emergency
 * limiter instead of failing open, and supports batched TTL cleanup.
 */
class PgRateLimitStore {
  constructor(prefix = 'rl', options = {}) {
    this.prefix = prefix;
    this.windowMs = 15 * 60 * 1000;
    this.queryTimeoutMs = options.queryTimeoutMs || DEFAULT_QUERY_TIMEOUT_MS;
    this._fallback = new Map();
  }

  init(options) {
    if (options && Number.isFinite(options.windowMs)) {
      this.windowMs = options.windowMs;
    }
  }

  _fullKey(key) {
    return `${this.prefix}:${key}`;
  }

  _incrementFallback(fullKey) {
    const now = Date.now();
    const existing = this._fallback.get(fullKey);
    if (!existing || existing.resetTimeMs <= now) {
      if (this._fallback.size >= MAX_FALLBACK_KEYS) {
        const oldestKey = this._fallback.keys().next().value;
        if (oldestKey !== undefined) this._fallback.delete(oldestKey);
      }
      const entry = { hits: 1, resetTimeMs: now + this.windowMs };
      this._fallback.set(fullKey, entry);
      return { totalHits: 1, resetTime: new Date(entry.resetTimeMs) };
    }
    existing.hits += 1;
    return { totalHits: existing.hits, resetTime: new Date(existing.resetTimeMs) };
  }

  async _queryWithTimeout(sql, params) {
    let timer;
    try {
      return await Promise.race([
        pool.query(sql, params),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Rate-limit store query timeout')), this.queryTimeoutMs);
          if (timer.unref) timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async increment(key) {
    const fullKey = this._fullKey(key);
    try {
      const res = await this._queryWithTimeout(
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
      console.error(JSON.stringify({
        level: 'error',
        component: 'rate_limit_store',
        prefix: this.prefix,
        event: 'pg_store_fallback',
        message: err.message
      }));
      return this._incrementFallback(fullKey);
    }
  }

  async decrement(key) {
    const fullKey = this._fullKey(key);
    const fb = this._fallback.get(fullKey);
    if (fb && fb.hits > 0) fb.hits -= 1;
    try {
      await this._queryWithTimeout(
        'UPDATE rate_limits SET hits = GREATEST(hits - 1, 0) WHERE key = $1 AND reset_at > NOW()',
        [fullKey]
      );
    } catch (err) {
      console.warn('PgRateLimitStore decrement warning:', err.message);
    }
  }

  async resetKey(key) {
    const fullKey = this._fullKey(key);
    this._fallback.delete(fullKey);
    try {
      await this._queryWithTimeout('DELETE FROM rate_limits WHERE key = $1', [fullKey]);
    } catch (err) {
      console.warn('PgRateLimitStore resetKey warning:', err.message);
    }
  }

  static async cleanupExpired(batchSize = 1000) {
    try {
      const res = await pool.query(
        `DELETE FROM rate_limits
         WHERE key IN (
           SELECT key FROM rate_limits WHERE reset_at <= NOW() LIMIT $1
         )`,
        [batchSize]
      );
      return res.rowCount || 0;
    } catch (err) {
      console.warn('PgRateLimitStore cleanup warning:', err.message);
      return 0;
    }
  }
}

module.exports = { PgRateLimitStore };

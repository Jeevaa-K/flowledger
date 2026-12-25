const { Pool } = require('pg');
const { pool: appPool } = require('../db');

const MAX_FALLBACK_KEYS = 10000;
const DEFAULT_QUERY_TIMEOUT_MS = 1500;

let dedicatedRateLimitPool = null;
function getRateLimitPool(timeoutMs = DEFAULT_QUERY_TIMEOUT_MS) {
  if (process.env.NODE_ENV === 'test') {
    return appPool;
  }
  if (!dedicatedRateLimitPool) {
    const connStr = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
    if (!connStr) return appPool;
    dedicatedRateLimitPool = new Pool({
      connectionString: connStr,
      max: 5,
      connectionTimeoutMillis: timeoutMs,
      query_timeout: timeoutMs,
      statement_timeout: timeoutMs,
      ssl: appPool.options?.ssl ?? false
    });
    dedicatedRateLimitPool.on('error', (err) => {
      console.warn('Rate-limit pool idle error:', err.message);
    });
  }
  return dedicatedRateLimitPool;
}

/**
 * Shared PostgreSQL-backed store for express-rate-limit v7.
 * Uses a dedicated bounded connection pool with statement_timeout/query_timeout
 * so rate-limit traffic never starves financial transactions.
 * On DB errors/timeouts, falls back to a bounded local counter (pruning only
 * expired keys; rejecting excess new keys rather than evicting active hot keys).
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
    if (existing && existing.resetTimeMs > now) {
      existing.hits += 1;
      return { totalHits: existing.hits, resetTime: new Date(existing.resetTimeMs) };
    }

    // Prune expired entries first; never evict active keys to prevent hot-key resets
    if (this._fallback.size >= MAX_FALLBACK_KEYS) {
      for (const [k, v] of this._fallback.entries()) {
        if (v.resetTimeMs <= now) this._fallback.delete(k);
      }
    }
    if (this._fallback.size >= MAX_FALLBACK_KEYS) {
      return { totalHits: Number.MAX_SAFE_INTEGER, resetTime: new Date(now + this.windowMs) };
    }

    const entry = { hits: 1, resetTimeMs: now + this.windowMs };
    this._fallback.set(fullKey, entry);
    return { totalHits: 1, resetTime: new Date(entry.resetTimeMs) };
  }

  async _query(sql, params) {
    const targetPool = getRateLimitPool(this.queryTimeoutMs);
    return targetPool.query({
      text: sql,
      values: params,
      query_timeout: this.queryTimeoutMs
    });
  }

  async increment(key) {
    const fullKey = this._fullKey(key);
    try {
      const res = await this._query(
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
        degraded_mode: 'process_local_fallback',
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
      await this._query(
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
      await this._query('DELETE FROM rate_limits WHERE key = $1', [fullKey]);
    } catch (err) {
      console.warn('PgRateLimitStore resetKey warning:', err.message);
    }
  }

  static async cleanupExpired(batchSize = 1000) {
    try {
      const targetPool = getRateLimitPool();
      const res = await targetPool.query(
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

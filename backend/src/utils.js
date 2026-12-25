const { STANDARD_CATEGORIES } = require('./constants/categories');

// Sends a generic message to the client while logging full detail server-side,
// so database schema / internals never leak in API responses.
function safeError(res, err, context, status = 500) {
  console.error(`${context} error:`, err);
  res.status(status).json({ error: 'Something went wrong. Please try again.' });
}

// Normalizes a tags array from the client: trims whitespace, lowercases
// (so "Reimbursable" and "reimbursable" are the same tag), drops empties,
// dedupes, and caps both tag length and count so a bad request can't
// bloat a row or the GIN index.
function sanitizeTags(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim().toLowerCase().slice(0, 30);
    if (t) seen.add(t);
    if (seen.size >= 15) break; // cap tags per transaction
  }
  return [...seen];
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Returns 'YYYY-MM-DD' formatted in user's timezone (defaults to Asia/Kolkata),
// preventing UTC midnight shifts.
function getUserToday(timezone = 'Asia/Kolkata', date = new Date()) {
  try {
    const d = date instanceof Date ? date : new Date(date);
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

// Returns 'YYYY-MM' for the user's current month in their timezone
function getUserYearMonth(timezone = 'Asia/Kolkata', date = new Date()) {
  return getUserToday(timezone, date).slice(0, 7);
}

// Returns 'YYYY-MM' for the previous month relative to user's timezone
function getPreviousMonth(timezone = 'Asia/Kolkata', date = new Date()) {
  const current = getUserToday(timezone, date);
  const [y, m] = current.split('-').map(Number);
  const prevDate = new Date(Date.UTC(y, m - 2, 1));
  const prevYear = prevDate.getUTCFullYear();
  const prevMonth = String(prevDate.getUTCMonth() + 1).padStart(2, '0');
  return `${prevYear}-${prevMonth}`;
}

const { CATEGORY_ALIASES } = require('./constants/categories');

const MAX_AMOUNT = 1e9; // 1 billion upper bound to prevent numeric overflow/UI chart distortion
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function parsePositiveIntId(val) {
  if (typeof val === 'number') {
    return Number.isInteger(val) && val > 0 && val <= 2147483647 ? val : null;
  }
  if (typeof val !== 'string' || !/^\d+$/.test(val.trim())) return null;
  const num = Number(val.trim());
  return Number.isSafeInteger(num) && num > 0 && num <= 2147483647 ? num : null;
}

function isValidAmount(val, { allowZero = false, allowNegative = false, maxDecimals = 2 } = {}) {
  let num = NaN;
  if (typeof val === 'number') {
    num = val;
  } else if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      num = Number(trimmed);
    }
  }
  if (!Number.isFinite(num)) return false;
  if (Math.abs(num) > MAX_AMOUNT) return false;
  if (!allowNegative && num < 0) return false;
  if (!allowZero && num === 0) return false;
  if (Number.isInteger(maxDecimals) && maxDecimals >= 0) {
    const factor = 10 ** maxDecimals;
    if (Math.abs(Math.round(num * factor) - num * factor) > 1e-7) return false;
  }
  return true;
}

function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

function parseMonthYearQuery(query = {}, tz = 'Asia/Kolkata') {
  const hasMonth = query.month !== undefined && query.month !== '';
  const hasYear = query.year !== undefined && query.year !== '';
  if (hasMonth !== hasYear) {
    return { error: 'Both month and year are required together' };
  }
  if (!hasMonth && !hasYear) {
    const ym = getUserYearMonth(tz);
    const [y, m] = ym.split('-').map(Number);
    return { month: m, year: y, ym };
  }
  if (!/^\d{1,2}$/.test(String(query.month).trim()) || !/^\d{4}$/.test(String(query.year).trim())) {
    return { error: 'Invalid month or year' };
  }
  const month = parseInt(String(query.month).trim(), 10);
  const year = parseInt(String(query.year).trim(), 10);
  if (month < 1 || month > 12 || year < 2000 || year > 2100) {
    return { error: 'Month must be 1-12 and year must be 2000-2100' };
  }
  return { month, year, ym: `${year}-${String(month).padStart(2, '0')}` };
}

function getMonthDateRange(ym) {
  const [y, m] = ym.split('-').map(Number);
  const start = `${ym}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const end = `${ym}-${String(lastDay).padStart(2, '0')}`;
  return { start, end };
}

function isValidIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const d = new Date(`${str}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === str;
}

function normalizeCategory(cat, validCats, fallback = 'Other') {
  if (typeof cat !== 'string') return fallback;
  const trimmed = cat.trim().toLowerCase();
  if (!trimmed) return fallback;
  const exact = validCats.find(c => String(c).toLowerCase() === trimmed);
  if (exact) return exact;
  const aliased = CATEGORY_ALIASES[trimmed];
  if (aliased) {
    const match = validCats.find(c => String(c).toLowerCase() === aliased.toLowerCase());
    if (match) return match;
    return aliased;
  }
  return fallback;
}

const COMMON_WEAK_PASSWORD_RE = /^(password\d*|qwerty\d*|letmein\d*|welcome\d*|admin\d*|abc123\d*|123456\d*[a-z]?|[a-z]+\d)$/i;

// Validates password meets 8+ characters (max 72 bytes for bcrypt), letters and numbers (min 6 in test environment)
function isValidPassword(password) {
  if (typeof password !== 'string') return false;
  if (Buffer.byteLength(password, 'utf8') > 72) return false;
  if (process.env.NODE_ENV === 'test') return password.length >= 6;
  if (password.length < 8) return false;
  if (COMMON_WEAK_PASSWORD_RE.test(password)) return false;
  return /[a-zA-Z]/.test(password) && /[0-9]/.test(password);
}

// Formats a Date object or ISO string to 'YYYY-MM-DD' using local date getters,
// avoiding UTC date shifts (e.g. at UTC+05:30, midnight local is 18:30 UTC previous day).
function toDateString(d) {
  if (!d) return '';
  if (typeof d === 'string') {
    const match = d.match(/^\d{4}-\d{2}-\d{2}/);
    if (match) return match[0];
  }
  const date = new Date(d);
  if (isNaN(date.getTime())) return '';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Sanitizes text for PDFKit rendering with standard Helvetica font (WinAnsiEncoding).
// Replaces emojis, unrenderable characters, or undefined values with Latin-1 equivalents
// or question marks, preventing PDFKit crashes.
function pdfSafeText(val, fallback = '') {
  if (val === null || val === undefined) return fallback;
  return String(val)
    .normalize('NFKD')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?')
    .trim() || fallback;
}

// Escapes a CSV field: quotes it, doubles internal quotes, and neutralizes
// leading =/+/-/@ so a description like "=cmd|..." can't execute as a
// formula when the file is opened in Excel/Sheets (CSV injection).
function csvField(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

// Builds parameterized WHERE clause and ORDER BY for transactions list and CSV export
function buildTransactionFilters(query = {}, userId = query.userId || query.user_id) {
  const { type, category, from, to, account_id, tag, search, min_amount, max_amount, sort = 'date_desc' } = query;
  if (from && !isValidIsoDate(String(from))) return { error: 'Invalid "from" date (expected YYYY-MM-DD)' };
  if (to && !isValidIsoDate(String(to))) return { error: 'Invalid "to" date (expected YYYY-MM-DD)' };
  let parsedAccId = null;
  if (account_id !== undefined && account_id !== '') {
    parsedAccId = parsePositiveIntId(String(account_id));
    if (!parsedAccId) return { error: 'Invalid account_id' };
  }

  let where = ' WHERE user_id=$1';
  const params = [userId];
  let i = 2;
  if (type) { where += ` AND type=$${i++}`; params.push(type); }
  if (category) {
    const rawCat = String(category).trim();
    const canonCat = normalizeCategory(rawCat, STANDARD_CATEGORIES, rawCat);
    if (canonCat !== rawCat) {
      where += ` AND category IN ($${i++}, $${i++})`;
      params.push(rawCat, canonCat);
    } else {
      where += ` AND category=$${i++}`;
      params.push(rawCat);
    }
  }
  if (from) { where += ` AND date>=$${i++}`; params.push(from); }
  if (to) { where += ` AND date<=$${i++}`; params.push(to); }
  if (parsedAccId) { where += ` AND account_id=$${i++}`; params.push(parsedAccId); }
  if (tag) { where += ` AND $${i++} = ANY(tags)`; params.push(tag.trim().toLowerCase()); }
  if (search && search.trim()) {
    where += ` AND (description ILIKE $${i} OR notes ILIKE $${i} OR category ILIKE $${i})`;
    params.push(`%${search.trim()}%`);
    i++;
  }
  if (min_amount && Number.isFinite(parseFloat(min_amount))) {
    where += ` AND amount >= $${i++}`;
    params.push(parseFloat(min_amount));
  }
  if (max_amount && Number.isFinite(parseFloat(max_amount))) {
    where += ` AND amount <= $${i++}`;
    params.push(parseFloat(max_amount));
  }

  let orderBy = 'ORDER BY date DESC, created_at DESC';
  if (sort === 'date_asc') orderBy = 'ORDER BY date ASC, created_at ASC';
  else if (sort === 'amount_desc') orderBy = 'ORDER BY amount DESC, date DESC';
  else if (sort === 'amount_asc') orderBy = 'ORDER BY amount ASC, date DESC';
  else if (sort === 'created_desc') orderBy = 'ORDER BY created_at DESC, date DESC';

  return { where, params, orderBy, nextIndex: i };
}

function createMonthlyCache(maxEntries = 500) {
  const store = new Map();
  return {
    get(key, month) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.month !== month) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, month, value) {
      if (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        store.delete(oldestKey);
      }
      store.set(key, { month, value });
    }
  };
}

module.exports = {
  MAX_AMOUNT,
  HEX_COLOR_RE,
  safeError,
  sanitizeTags,
  EMAIL_RE,
  toDateString,
  pdfSafeText,
  csvField,
  getUserToday,
  getUserYearMonth,
  getPreviousMonth,
  getMonthDateRange,
  parseMonthYearQuery,
  isValidPassword,
  isValidAmount,
  isValidTimezone,
  parsePositiveIntId,
  buildTransactionFilters,
  createMonthlyCache,
  isValidIsoDate,
  normalizeCategory
};

// ── Application State Module ──────────────────────────────────
export function getUserDateParts(date = new Date()) {
  let tz = '';
  try {
    tz = JSON.parse(localStorage.getItem('fl_user') || '{}').timezone || '';
  } catch { /* ignore */ }
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(date);
      const year = parseInt(parts.find(p => p.type === 'year')?.value, 10);
      const month = parseInt(parts.find(p => p.type === 'month')?.value, 10);
      const day = parseInt(parts.find(p => p.type === 'day')?.value, 10);
      if (Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)) {
        return { year, month, day };
      }
    } catch { /* invalid or unsupported timezone — fall back to browser date */ }
  }
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate()
  };
}

const _initialDate = getUserDateParts();

export const State = {
  page: 'dashboard',
  month: _initialDate.month,
  year: _initialDate.year,
  transactions: [],
  summary: {},
  goals: [],
  accounts: [],
  txnPage: 1,
  txnPageSize: 50,
  txnTotal: 0,
  aiModel: (localStorage.getItem('fl_ai_model') === 'chatgpt' || localStorage.getItem('fl_ai_model') === 'claude') ? 'llama' : (localStorage.getItem('fl_ai_model') || 'llama'),
  aiSessionId: null,
  aiSessions: [],
  cashflowDays: 30,
  cashflowAccountId: null,
  cashflowData: null
};

if (typeof window !== 'undefined') {
  window.State = State;
}

export default State;

// HTML Sanitizer to prevent XSS in dynamic innerHTML injections
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
const html = (s, ...v) => s.reduce((o, str, i) => o + str + (i < v.length ? escapeHtml(v[i]) : ''), '');
if (typeof window !== 'undefined') {
  window.escapeHtml = escapeHtml;
  window.html = html;
}

// Locale per symbol so number grouping looks native for each currency
const CURRENCY_LOCALE = {
  '₹': 'en-IN', 'INR': 'en-IN',
  '$': 'en-US', 'USD': 'en-US',
  '€': 'de-DE', 'EUR': 'de-DE',
  '£': 'en-GB', 'GBP': 'en-GB',
  'د.إ': 'ar-AE', 'AED': 'ar-AE',
  'C$': 'en-CA', 'CAD': 'en-CA',
  'A$': 'en-AU', 'AUD': 'en-AU',
  'S$': 'en-SG', 'SGD': 'en-SG',
  '¥': 'ja-JP', 'JPY': 'ja-JP',
  'Fr': 'de-CH', 'CHF': 'de-CH'
};

const CURRENCY_SYMBOLS = {
  'INR': '₹', 'USD': '$', 'EUR': '€', 'GBP': '£', 'AED': 'د.إ',
  'CAD': 'C$', 'AUD': 'A$', 'SGD': 'S$', 'JPY': '¥', 'CHF': 'Fr'
};

function getCurrencySymbol(c) {
  if (!c) return currentCurrency();
  const upper = String(c).toUpperCase();
  return CURRENCY_SYMBOLS[upper] || c;
}

function normalizeCurrCode(c) {
  if (!c) return 'INR';
  const clean = String(c).trim();
  for (const [code, sym] of Object.entries(CURRENCY_SYMBOLS)) {
    if (code === clean.toUpperCase() || sym === clean) return code;
  }
  return clean.toUpperCase();
}

// Reads the symbol from localStorage on every call (not cached) so a
// profile change takes effect immediately without a page reload —
// saveProfile() already updates fl_user before re-rendering the page.
function currentCurrency() {
  try { return JSON.parse(localStorage.getItem('fl_user') || '{}').currency || '₹'; }
  catch { return '₹'; }
}

function getLocalDateString(d = new Date()) {
  const dateObj = typeof d === 'string' || typeof d === 'number' ? new Date(d) : d;
  if (!dateObj || isNaN(dateObj.getTime())) return new Date().toISOString().slice(0, 10);
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const safeHexColor = (c, fallback = '#6366f1') => {
  const s = String(c || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
};

const fmt = (n, customCurrency = null) => {
  const num = Number(n) || 0;
  const symbol = customCurrency ? getCurrencySymbol(customCurrency) : currentCurrency();
  const locale = CURRENCY_LOCALE[symbol] || CURRENCY_LOCALE[customCurrency] || 'en-IN';
  const sign = num < 0 ? '-' : '';
  return sign + symbol + Math.abs(num).toLocaleString(locale, {minimumFractionDigits:0, maximumFractionDigits:2});
};

const UI = {
  currentType: 'income',
  editId: null,
  isSplitMode: false,
  splitRows: [],

  setSplitMode(active) {
    this.isSplitMode = Boolean(active);
    const toggleBtn = document.getElementById('btnToggleSplit');
    const singleSection = document.getElementById('singleCategorySection');
    const splitSection = document.getElementById('splitCategorySection');
    if (!toggleBtn || !singleSection || !splitSection) return;

    if (this.isSplitMode) {
      toggleBtn.style.display = 'none';
      singleSection.style.display = 'none';
      splitSection.style.display = 'block';

      if (!this.splitRows || this.splitRows.length < 2) {
        const total = parseFloat(document.getElementById('txnAmount')?.value) || 0;
        const half1 = total > 0 ? Math.round((total / 2) * 100) / 100 : '';
        const half2 = total > 0 ? Math.round((total - (parseFloat(half1) || 0)) * 100) / 100 : '';
        this.splitRows = [
          { category: 'Food', amount: half1, note: '' },
          { category: 'Shopping', amount: half2, note: '' }
        ];
      }
      this.renderSplitRows();
    } else {
      toggleBtn.style.display = 'inline-flex';
      toggleBtn.textContent = 'Split into Multiple Categories';
      singleSection.style.display = 'block';
      splitSection.style.display = 'none';
      this.splitRows = [];
    }
    this.updateSplitCalculator();
  },

  renderSplitRows() {
    const container = document.getElementById('splitRowsContainer');
    if (!container) return;
    const cats = ['Food','Transport','Shopping','Entertainment','Health','Bills','Salary','Freelance','Investment','Other'];

    container.innerHTML = this.splitRows.map((r, i) => `
      <div class="split-row" data-index="${i}">
        <select class="split-cat-select" data-index="${i}">
          ${cats.map(c => `<option value="${escapeHtml(c)}" ${c === r.category ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
        </select>
        <div class="input-prefix" style="max-width:140px">
          <span>${currentCurrency()}</span>
          <input type="number" class="split-amt-input" data-index="${i}" placeholder="0.00" min="0" step="0.01" value="${r.amount !== '' && r.amount !== undefined ? r.amount : ''}" />
        </div>
        <input type="text" class="split-note-input" data-index="${i}" placeholder="Detail/Note (optional)" value="${escapeHtml(r.note || '')}" style="flex:1" />
        <button type="button" class="btn-ghost split-del-btn" data-index="${i}" title="Remove part" ${this.splitRows.length <= 2 ? 'disabled style="opacity:0.35;cursor:not-allowed"' : ''}>${Icons.x(13)}</button>
      </div>
    `).join('');

    container.querySelectorAll('.split-cat-select').forEach(sel => {
      sel.addEventListener('change', e => {
        const idx = parseInt(e.target.dataset.index, 10);
        if (this.splitRows[idx]) this.splitRows[idx].category = e.target.value;
      });
    });

    container.querySelectorAll('.split-amt-input').forEach(inp => {
      inp.addEventListener('input', e => {
        const idx = parseInt(e.target.dataset.index, 10);
        const val = parseFloat(e.target.value);
        if (this.splitRows[idx]) this.splitRows[idx].amount = isNaN(val) ? '' : val;
        this.updateSplitCalculator();
      });
    });

    container.querySelectorAll('.split-note-input').forEach(inp => {
      inp.addEventListener('input', e => {
        const idx = parseInt(e.target.dataset.index, 10);
        if (this.splitRows[idx]) this.splitRows[idx].note = e.target.value;
      });
    });

    container.querySelectorAll('.split-del-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        const idx = parseInt(e.currentTarget.dataset.index, 10);
        if (this.splitRows.length > 2) {
          this.splitRows.splice(idx, 1);
          this.renderSplitRows();
          this.updateSplitCalculator();
        }
      });
    });

    this.updateSplitCalculator();
  },

  addSplitRow(category = 'Other', amount = '', note = '') {
    this.splitRows.push({ category, amount, note });
    this.renderSplitRows();
    this.updateSplitCalculator();
  },

  updateSplitCalculator() {
    const totalEl = document.getElementById('txnAmount');
    const total = parseFloat(totalEl?.value) || 0;
    const allocated = this.splitRows.reduce((sum, r) => sum + (parseFloat(r.amount) || 0), 0);
    const remaining = Math.round((total - allocated) * 100) / 100;

    const allocSpan = document.getElementById('splitAllocatedText');
    const totalSpan = document.getElementById('splitTotalText');
    const remSpan = document.getElementById('splitRemainingText');
    const pill = document.getElementById('splitBalancePill');

    const sym = currentCurrency();
    if (allocSpan) allocSpan.textContent = typeof fmt === 'function' ? fmt(allocated) : `${sym}${allocated.toFixed(0)}`;
    if (totalSpan) totalSpan.textContent = typeof fmt === 'function' ? fmt(total) : `${sym}${total.toFixed(0)}`;

    if (remSpan && pill) {
      if (Math.abs(remaining) < 0.01 && total > 0) {
        remSpan.textContent = `Balanced (${sym}0.00 left)`;
        pill.style.background = 'var(--income-tint)';
        pill.style.borderColor = 'var(--income-border)';
        pill.style.color = 'var(--income)';
      } else if (remaining > 0) {
        remSpan.textContent = `${sym}${remaining.toFixed(2)} left to allocate`;
        pill.style.background = 'var(--warning-tint)';
        pill.style.borderColor = 'var(--warning-border)';
        pill.style.color = 'var(--warning-dark)';
      } else {
        remSpan.textContent = `${sym}${Math.abs(remaining).toFixed(2)} over allocated`;
        pill.style.background = 'var(--expense-tint)';
        pill.style.borderColor = 'var(--expense-border)';
        pill.style.color = 'var(--expense)';
      }
    }
  },

  setType(type) {
    this.currentType = type;
    const inc = document.getElementById('typeIncome');
    const exp = document.getElementById('typeExpense');
    if (inc) inc.className = 'type-btn' + (type==='income'  ? ' active-income'  : '');
    if (exp) exp.className = 'type-btn' + (type==='expense' ? ' active-expense' : '');
    this.buildCatPicker(type, null);
  },

  buildCatPicker(type='income', selected=null) {
    const cats = ['Food','Transport','Shopping','Entertainment','Health','Bills','Salary','Freelance','Investment','Other'];
    const matched = cats.find(c => c.toLowerCase() === (selected || '').toLowerCase());
    const current = matched || selected || (type==='income' ? 'Salary' : 'Food');
    const picker = document.getElementById('catPicker');
    const select = document.getElementById('txnCategory');
    if (!select) return;
    select.innerHTML = cats.map(c=>`<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    select.value = current;
    if (picker) picker.innerHTML = cats.map(c=>`
      <button type="button" class="cat-chip${c===current?' active':''}" data-action="select-cat" data-cat="${escapeHtml(c)}">
        ${CAT_EMOJIS[c]||'•'} ${escapeHtml(c)}
      </button>`).join('');
  },

  openAddModal(txn=null) {
    const isEdit = Boolean(txn && txn.id);
    const isSplitPart = Boolean(isEdit && txn.split_id);
    this.editId = isEdit ? txn.id : null;
    this.setSplitMode(false);
    const toggleBtn = document.getElementById('btnToggleSplit');
    if (toggleBtn) toggleBtn.style.display = isEdit ? 'none' : 'inline-flex';

    const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    const title = document.getElementById('modalTitle');
    if (title) title.textContent = isSplitPart ? 'Edit Split Part (Single Entry)' : (isEdit ? 'Edit Transaction' : 'Add Transaction');
    const saveBtn = document.getElementById('saveTxnBtn');
    if (saveBtn) saveBtn.textContent = isEdit ? 'Update Transaction' : 'Save Transaction';
    set('txnDesc',   txn ? txn.description : '');
    set('txnNotes',  txn ? (txn.notes || '') : '');

    // Currency setup
    const baseCode = normalizeCurrCode(currentCurrency());
    const txnCurrCode = txn?.original_currency ? normalizeCurrCode(txn.original_currency) : baseCode;
    set('txnCurrency', txnCurrCode);
    const currSym = getCurrencySymbol(txnCurrCode);
    const symEl = document.getElementById('txnCurrSymbol');
    if (symEl) symEl.textContent = currSym;
    set('txnAmount', txn ? (txn.original_amount !== null && txn.original_amount !== undefined ? txn.original_amount : txn.amount) : '');
    const rateEl = document.getElementById('txnCustomRate');
    if (rateEl) rateEl.value = (txn && txn.exchange_rate && Number(txn.exchange_rate) !== 1) ? txn.exchange_rate : '';
    const fxEditRow = document.getElementById('fxRateEditRow');
    if (fxEditRow) fxEditRow.style.display = 'none';

    const localToday = typeof getLocalDateString === 'function' ? getLocalDateString() : new Date().toLocaleDateString('en-CA');
    set('txnDate',   txn ? txn.date : localToday);
    const targetType = txn ? txn.type : 'income';
    this.setType(targetType);
    this.buildCatPicker(targetType, txn ? txn.category : null);
    const accSel = document.getElementById('txnAccount');
    if (accSel) {
      if (isEdit) {
        if (txn.account_id) {
          const valStr = String(txn.account_id);
          if (![...accSel.options].some(o => o.value === valStr)) {
            const archOpt = document.createElement('option');
            archOpt.value = valStr;
            archOpt.textContent = `Archived Account (#${valStr})`;
            accSel.appendChild(archOpt);
          }
          accSel.value = valStr;
        } else {
          accSel.value = '';
        }
      } else {
        const firstReal = [...accSel.options].find(o => o.value !== '');
        accSel.value = firstReal ? firstReal.value : '';
      }
    }
    Tags.setPills(txn?.tags || []);
    if (typeof App !== 'undefined' && App.updateFxPreview) App.updateFxPreview();
    document.getElementById('addModal')?.classList.add('open');
    setTimeout(() => document.getElementById('txnDesc')?.focus(), 100);
  },

  closeAddModal() {
    document.getElementById('addModal')?.classList.remove('open');
    this.setSplitMode(false);
    this.editId = null;
    const n = document.getElementById('txnNotes');
    if (n) n.value = '';
    Tags.setPills([]);
  },

  openBudgetModal() {
    const lim = document.getElementById('budgetLimit');
    if (lim) lim.value = '';
    document.getElementById('budgetModal')?.classList.add('open');
    setTimeout(() => document.getElementById('budgetLimit')?.focus(), 100);
  },
  closeBudgetModal() { document.getElementById('budgetModal')?.classList.remove('open'); },

  openGoalModal(goal=null) {
    const title = document.getElementById('goalModalTitle');
    if (title) title.textContent = goal ? 'Edit Goal' : 'Add Financial Goal';
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    set('goalName',   goal ? goal.name   : '');
    set('goalTarget', goal ? goal.target : '');
    set('goalSaved',  goal ? goal.saved  : '0');
    set('goalDate',   goal && goal.date ? getLocalDateString(goal.date) : '');
    set('goalEditId', goal ? goal.id     : '');
    document.getElementById('goalModal')?.classList.add('open');
    setTimeout(() => document.getElementById('goalName')?.focus(), 100);
  },
  closeGoalModal() { document.getElementById('goalModal')?.classList.remove('open'); },

  currentSavingsGoal: null,
  savingsMode: 'deposit', // 'deposit' | 'withdraw'

  openAddSavingsModal(goal) {
    if (!goal) return;
    this.currentSavingsGoal = goal;
    this.savingsMode = 'deposit';

    // Set toggle state
    const depBtn = document.getElementById('asTypeDeposit');
    const wthBtn = document.getElementById('asTypeWithdraw');
    if (depBtn) depBtn.className = 'type-btn active-income';
    if (wthBtn) wthBtn.className = 'type-btn';

    // Labels & text
    const title = document.getElementById('addSavingsTitle');
    const sub = document.getElementById('addSavingsSub');
    const amtLbl = document.getElementById('asAmountLabel');
    const accLbl = document.getElementById('asAccountLabel');
    const submitBtn = document.getElementById('asSubmitBtn');
    const logTxnLbl = document.getElementById('asLogTxnLabel');

    if (title) title.textContent = `Add Savings to "${goal.name}"`;
    if (sub) sub.textContent = 'Deposit money into your target savings fund';
    if (amtLbl) amtLbl.textContent = `Amount to Add (${currentCurrency()})`;
    if (accLbl) accLbl.textContent = 'Deduct From Account';
    if (submitBtn) submitBtn.textContent = 'Deposit Savings';
    if (logTxnLbl) logTxnLbl.textContent = 'Record as a "Savings / Investment" expense transaction';

    // Goal Info Card
    const saved = Number(goal.saved) || 0;
    const target = Number(goal.target) || 0;
    const pct = target > 0 ? Math.min(Math.round((saved / target) * 100), 100) : 0;
    const remaining = Math.max(0, target - saved);

    const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    set('asGoalName', goal.name);
    set('asGoalSaved', fmt(saved));
    set('asGoalTarget', fmt(target));
    set('asGoalPercent', `${pct}% reached`);
    set('asGoalRemaining', remaining > 0 ? `${fmt(remaining)} to reach goal` : 'Goal already reached!');
    set('asProjectedNewPercent', '');

    const bar = document.getElementById('asProgressBar');
    if (bar) bar.style.width = `${pct}%`;

    const fillRemBtn = document.getElementById('asFillRemainingBtn');
    if (fillRemBtn) {
      fillRemBtn.textContent = remaining > 0 ? `Full Remaining (${fmt(remaining)})` : 'Goal Full';
      fillRemBtn.dataset.rem = remaining;
    }

    // Input fields
    const idEl = document.getElementById('asGoalId');
    const amtEl = document.getElementById('asAmount');
    const dateEl = document.getElementById('asDate');
    const noteEl = document.getElementById('asNote');
    const logCheck = document.getElementById('asLogTxn');

    if (idEl) idEl.value = goal.id;
    if (amtEl) amtEl.value = '';
    if (dateEl) dateEl.value = typeof getLocalDateString === 'function' ? getLocalDateString() : new Date().toLocaleDateString('en-CA');
    if (noteEl) noteEl.value = `Savings deposit: ${goal.name}`;
    if (logCheck) logCheck.checked = true;

    // Populate Account select with balances in each account's native currency
    const accSel = document.getElementById('asSourceAccount');
    if (accSel && typeof State !== 'undefined' && Array.isArray(State.accounts)) {
      const active = State.accounts.filter(a => !a.archived);
      let opts = active.map(a => `<option value="${a.id}">${escapeHtml(a.name)} (${fmt(a.balance || 0, a.currency)})</option>`).join('');
      opts += '<option value="">(None - Don\'t change account balance)</option>';
      accSel.innerHTML = opts;
    }

    document.getElementById('addSavingsModal')?.classList.add('open');
    setTimeout(() => amtEl?.focus(), 100);
  },

  closeAddSavingsModal() {
    document.getElementById('addSavingsModal')?.classList.remove('open');
    this.currentSavingsGoal = null;
  },

  setSavingsMode(mode) {
    this.savingsMode = mode;
    const depBtn = document.getElementById('asTypeDeposit');
    const wthBtn = document.getElementById('asTypeWithdraw');
    const amtLbl = document.getElementById('asAmountLabel');
    const accLbl = document.getElementById('asAccountLabel');
    const submitBtn = document.getElementById('asSubmitBtn');
    const logTxnLbl = document.getElementById('asLogTxnLabel');
    const title = document.getElementById('addSavingsTitle');
    const noteEl = document.getElementById('asNote');
    const goal = this.currentSavingsGoal;
    const goalName = goal ? goal.name : 'Goal';

    if (mode === 'deposit') {
      if (depBtn) depBtn.className = 'type-btn active-income';
      if (wthBtn) wthBtn.className = 'type-btn';
      if (title) title.textContent = `Add Savings to "${goalName}"`;
      if (amtLbl) amtLbl.textContent = `Amount to Add (${currentCurrency()})`;
      if (accLbl) accLbl.textContent = 'Deduct From Account';
      if (submitBtn) submitBtn.textContent = 'Deposit Savings';
      if (logTxnLbl) logTxnLbl.textContent = 'Record as a "Savings / Investment" expense transaction';
      if (noteEl) noteEl.value = `Savings deposit: ${goalName}`;
    } else {
      if (wthBtn) wthBtn.className = 'type-btn active-expense';
      if (depBtn) depBtn.className = 'type-btn';
      if (title) title.textContent = `Withdraw from "${goalName}"`;
      if (amtLbl) amtLbl.textContent = `Amount to Withdraw (${currentCurrency()})`;
      if (accLbl) accLbl.textContent = 'Deposit Back Into Account';
      if (submitBtn) submitBtn.textContent = 'Withdraw Funds';
      if (logTxnLbl) logTxnLbl.textContent = 'Record as an income / funds returned transaction';
      if (noteEl) noteEl.value = `Goal withdrawal: ${goalName}`;
    }
    this.updateSavingsPreview();
  },

  updateSavingsPreview() {
    const goal = this.currentSavingsGoal;
    if (!goal) return;

    const amtInput = document.getElementById('asAmount');
    const amt = parseFloat(amtInput?.value) || 0;
    const saved = Number(goal.saved) || 0;
    const target = Number(goal.target) || 0;

    let newSaved = this.savingsMode === 'deposit' ? (saved + amt) : Math.max(0, saved - amt);
    let newPct = target > 0 ? Math.min(Math.round((newSaved / target) * 100), 100) : 0;
    let newRem = Math.max(0, target - newSaved);

    const bar = document.getElementById('asProgressBar');
    const projEl = document.getElementById('asProjectedNewPercent');

    if (amt <= 0) {
      const origPct = target > 0 ? Math.min(Math.round((saved / target) * 100), 100) : 0;
      if (bar) bar.style.width = `${origPct}%`;
      if (projEl) projEl.textContent = '';
      return;
    }

    if (bar) bar.style.width = `${newPct}%`;

    if (projEl) {
      if (this.savingsMode === 'deposit') {
        if (newSaved >= target) {
          projEl.innerHTML = `<span style="color:var(--income)">Will reach 100% (Goal complete!)</span>`;
        } else {
          projEl.innerHTML = `Will reach <strong>${newPct}%</strong> (${fmt(newRem)} left)`;
        }
      } else {
        projEl.innerHTML = `Will become <strong>${newPct}%</strong> (${fmt(newSaved)} saved)`;
      }
    }
  },

  openAccountModal(account=null) {
    const title = document.getElementById('accountModalTitle');
    if (title) title.textContent = account ? 'Edit Account' : 'Add Account';
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    set('accountName',            account ? account.name : '');
    set('accountType',            account ? account.type : 'cash');
    const userCurrCode = normalizeCurrCode(currentCurrency());
    const accCurr = account && account.currency ? account.currency : userCurrCode;
    set('accountCurrency', accCurr);
    const symEl = document.getElementById('accountCurrencySymbol');
    if (symEl) symEl.textContent = getCurrencySymbol(accCurr);
    set('accountStartingBalance', account ? account.starting_balance : '0');
    set('editAccountId',          account ? account.id : '');
    document.getElementById('accountModal')?.classList.add('open');
    setTimeout(() => document.getElementById('accountName')?.focus(), 100);
  },
  closeAccountModal() { document.getElementById('accountModal')?.classList.remove('open'); },

  // Fills every <select id="...Account"> in the DOM with the user's
  // accounts (called after any accounts load, so the transaction modal,
  // the transactions-page filter, and the import page all stay in sync
  // without each needing its own fetch).
  populateAccountSelects(accounts, filterEl='') {
    const active = accounts.filter(a => !a.archived);
    const opts = active.map(a => `<option value="${a.id}" data-currency="${a.currency || ''}">${escapeHtml(a.name)}${a.currency ? ` (${escapeHtml(a.currency)})` : ''}</option>`).join('');

    const preserveSelect = (sel, html, defaultToFirst = false) => {
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = html;
      if (prev && [...sel.options].some(o => o.value === prev)) {
        sel.value = prev;
      } else if (defaultToFirst && active.length) {
        sel.value = String(active[0].id);
      }
    };

    const txnSel = document.getElementById('txnAccount');
    preserveSelect(txnSel, '<option value="">Unassigned (No Account)</option>' + opts, true);

    const importSel = document.getElementById('importAccount');
    preserveSelect(importSel, opts || '<option value="">No accounts yet</option>', true);

    const filterSel = document.getElementById('filterAccount');
    preserveSelect(filterSel, '<option value="">All Accounts</option>' + opts, false);

    const asSel = document.getElementById('asSourceAccount');
    const asOpts = active.map(a => `<option value="${a.id}">${escapeHtml(a.name)} (${fmt(a.balance || 0, a.currency)})</option>`).join('');
    preserveSelect(asSel, asOpts + '<option value="">(None - Don\'t change account balance)</option>', false);
  },

  renderAccounts(accounts) {
    const grid    = document.getElementById('accountGrid');
    const summary = document.getElementById('accountSummary');
    if (!grid) return;
    const baseCurrCode = normalizeCurrCode(currentCurrency());
    const totalBalance = accounts.reduce((s,a) => s + (parseFloat(a.base_balance !== undefined ? a.base_balance : a.balance) || 0), 0);
    const negativeCount = accounts.filter(a => a.balance < 0).length;
    if (summary) summary.innerHTML = `
      <div class="bs-card"><div class="bs-label">Total Balance (Net Liquid)</div><div class="bs-val" style="color:${totalBalance>=0?'var(--income)':'var(--expense)'}">${fmt(totalBalance)}</div></div>
      <div class="bs-card"><div class="bs-label">Accounts</div><div class="bs-val">${accounts.length}</div></div>
      <div class="bs-card"><div class="bs-label">Negative Balance</div><div class="bs-val" style="color:${negativeCount>0?'var(--expense)':'var(--income)'}">${negativeCount} account${negativeCount===1?'':'s'}</div></div>`;
    if (!accounts.length) { grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1">No accounts yet. Add one to start tracking balances!</div>'; return; }
    const typeIcon = {
      cash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" style="vertical-align:middle;margin-right:4px"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/></svg>',
      bank: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" style="vertical-align:middle;margin-right:4px"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
      credit_card: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" style="vertical-align:middle;margin-right:4px"><rect x="1" y="4" width="22" height="16" rx="2"/><line x1="1" y1="10" x2="23" y2="10"/></svg>',
      wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" style="vertical-align:middle;margin-right:4px"><path d="M20 7H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2z"/><path d="M16 2l-4 5-4-5"/><circle cx="17" cy="13" r="1"/></svg>',
      other: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" style="vertical-align:middle;margin-right:4px"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>'
    };
    const typeLabel = { cash:'Cash', bank:'Bank', credit_card:'Credit Card', wallet:'Wallet', other:'Other' };
    grid.innerHTML = accounts.map(a => {
      const isDiffCurr = a.currency && normalizeCurrCode(a.currency) !== baseCurrCode;
      const accCurrSym = a.currency_symbol || getCurrencySymbol(a.currency);
      const nativeBalDisplay = fmt(a.balance, a.currency);
      const convertedDisplay = isDiffCurr && a.base_balance !== undefined
        ? `<div class="acc-card-converted acc-card-bal" style="font-size:12px;opacity:0.8;font-weight:500;margin-top:2px">≈ ${fmt(a.base_balance)}</div>`
        : '';
      const startBalDisplay = fmt(a.starting_balance, a.currency);
      const currBadge = a.currency ? `<span style="font-size:10px;font-weight:700;background:var(--surface-sunken);padding:2px 6px;border-radius:6px;border:1px solid var(--border);color:var(--text-tertiary)">${a.currency}</span>` : '';

      return `
      <div class="budget-card account-card" style="${a.archived?'opacity:0.55':''}">
        <div class="budget-header">
          <div class="budget-cat-wrap">
            <div class="budget-cat-dot" style="background:${safeHexColor(a.color)}"></div>
            <div class="budget-cat">${typeIcon[a.type]||typeIcon.other} ${escapeHtml(a.name)} ${currBadge}</div>
          </div>
          <div style="display:flex;gap:4px">
            <button class="txn-btn edit" data-action="edit-account" data-id="${a.id}" title="Edit Account">${Icons.edit(13)}</button>
            <button class="txn-btn del budget-delete" data-action="del-account" data-id="${a.id}" title="Delete Account">${Icons.x(13)}</button>
          </div>
        </div>
        <div class="budget-amounts">
          <span>Type: <span>${typeLabel[a.type]||a.type}</span></span>
          <span>Starting: <span class="acc-card-bal acc-starting-bal">${startBalDisplay}</span></span>
        </div>
        <div class="budget-footer" style="margin-top:8px">
          <div class="budget-percent acc-card-bal" style="color:${a.balance>=0?'var(--income)':'var(--expense)'};font-size:20px">
            <span class="acc-balance-num">${nativeBalDisplay}</span>
            ${convertedDisplay}
          </div>
          <div class="budget-remaining">${a.archived ? 'Archived' : 'Current balance'}</div>
        </div>
      </div>`;
    }).join('');
  },

  renderAccountStrip(accounts) {
    const card = document.getElementById('dashAccountsCard');
    const el   = document.getElementById('dashAccountStrip');
    if (!card || !el) return;
    const active = accounts.filter(a => !a.archived);
    if (active.length < 2) { card.style.display = 'none'; return; }
    card.style.display = 'block';
    const baseCurrCode = normalizeCurrCode(currentCurrency());
    el.innerHTML = active.map(a => {
      const isDiff = a.currency && normalizeCurrCode(a.currency) !== baseCurrCode;
      const subVal = isDiff && a.base_balance !== undefined ? `<div class="acc-card-converted acc-card-bal" style="font-size:11px;opacity:0.8">≈ ${fmt(a.base_balance)}</div>` : '';
      return `
      <div style="flex:1;min-width:150px;padding:14px 18px;border-radius:10px;background:var(--surface-sunken);border-left:3px solid ${safeHexColor(a.color, 'var(--brand)')}">
        <div style="font-size:12px;color:var(--text-tertiary);margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:8px">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(a.name)}</span>
          ${a.currency ? `<span style="font-size:10px;font-weight:700;flex-shrink:0">${a.currency}</span>` : ''}
        </div>
        <div class="acc-card-bal" style="font-size:17px;font-weight:600;color:${a.balance>=0?'var(--income)':'var(--expense)'};line-height:1.3">
          ${fmt(a.balance, a.currency)}
          ${subVal}
        </div>
      </div>`;
    }).join('');
  },

  toast(msg, type='success', duration=2800) {
    const el = document.getElementById('toast');
    if (!el) { console.warn('Toast:', msg); return; }
    el.textContent = msg;
    el.className = `toast show ${type}`;
    setTimeout(() => el.classList.remove('show'), duration);
  },

  updateSidebar(income, expense, balance) {
    const balEl = document.getElementById('sidebarBalance');
    if (balEl) {
      balEl.textContent = fmt(balance);
      balEl.style.color = balance >= 0 ? 'white' : 'var(--expense-tint)';
    }
    const incEl = document.getElementById('sidebarInc');
    const expEl = document.getElementById('sidebarExp');
    if (incEl) incEl.textContent = '↑ ' + fmt(income);
    if (expEl) expEl.textContent = '↓ ' + fmt(expense);
    const pct = income > 0 ? Math.min((income - expense) / income * 100, 100) : 0;
    const fillEl = document.getElementById('sidebarBarFill');
    if (fillEl) fillEl.style.width = Math.max(pct, 0) + '%';
  },

  renderTxnList(txns, containerId, limit=null, tableMode=false) {
    const el = document.getElementById(containerId);
    if (!el) return;
    if (tableMode) el.classList.add('table-mode');
    else el.classList.remove('table-mode');
    const list = limit ? txns.slice(0, limit) : txns;
    if (!list.length) {
      // tableMode is only ever true on the Transactions page, where an
      // empty list usually means the filters excluded everything rather
      // than there being no data at all — different message, same markup.
      const filtersActive = tableMode && ['filterType','filterCategory','filterFrom','filterTo']
        .some(id => document.getElementById(id)?.value);
      el.innerHTML = filtersActive
        ? `<div class="empty-state"><div class="empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="32" height="32"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></div><div class="empty-title">No matches</div><div class="empty-sub">Nothing fits these filters. Try widening the date range or clearing a filter.</div></div>`
        : `<div class="empty-state"><div class="empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="32" height="32"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/></svg></div><div class="empty-title">No transactions yet</div><div class="empty-sub">Add your first one to start tracking.</div></div>`;
      return;
    }
    el.innerHTML = list.map(t => {
      const color = CAT_COLORS[t.category] || '#94A3B8';
      const isIncome = t.type === 'income';
      const borderColor = isIncome ? 'var(--income)' : 'var(--expense)';
      const splitBadge = t.split_id
        ? `<span class="txn-split-chip" title="Part of a split transaction">Split</span>`
        : '';
      const tagsHtml = (t.tags && t.tags.length)
        ? `<div class="txn-tags">${t.tags.map(g => `<span class="txn-tag-chip">#${escapeHtml(g)}</span>`).join('')}</div>`
        : '';
      let amountHtml = `${isIncome?'+':'-'}${fmt(t.amount)}`;
      const baseCurrCode = normalizeCurrCode(currentCurrency());
      if (t.original_currency && t.original_amount && normalizeCurrCode(t.original_currency) !== baseCurrCode) {
        const origSym = getCurrencySymbol(t.original_currency);
        const origAmtStr = Math.abs(t.original_amount).toLocaleString(CURRENCY_LOCALE[origSym] || 'en-US', {maximumFractionDigits:2});
        amountHtml = `
          <div style="display:flex;flex-direction:column;align-items:flex-end;line-height:1.2">
            <span>${isIncome?'+':'-'}${origSym}${origAmtStr}</span>
            <span style="font-size:11px;opacity:0.75;font-weight:500">≈ ${isIncome?'+':'-'}${fmt(t.amount)}</span>
          </div>
        `;
      }

      return `<div class="txn-item" style="border-left-color:${borderColor}">
        <div class="txn-name-wrap">
          <div class="txn-dot" style="background:${color}"></div>
          <div class="txn-meta-col">
            <div class="txn-name">${escapeHtml(t.description)} ${splitBadge}</div>
            <div class="txn-date">${escapeHtml(t.category)} · ${t.date}</div>
            ${tagsHtml}
          </div>
        </div>
        <div class="txn-cat-badge">${CAT_EMOJIS[t.category]||''} ${escapeHtml(t.category)}</div>
        <div class="txn-date-col">${t.date}</div>
        <div class="txn-amount ${isIncome?'inc':'exp'}">${amountHtml}</div>
        <div class="txn-actions">
          <button class="txn-btn edit" data-action="edit-txn" data-id="${t.id}" aria-label="Edit ${escapeHtml(t.description)}" title="Edit">${Icons.edit(13)}</button>
          <button class="txn-btn del"  data-action="del-txn"  data-id="${t.id}" aria-label="Delete ${escapeHtml(t.description)}" title="Delete">${Icons.x(13)}</button>
        </div>
      </div>`;
    }).join('');
  },

  renderBudgets(budgets) {
    const grid    = document.getElementById('budgetGrid');
    const summary = document.getElementById('budgetSummary');
    if (!grid) return;
    const totalLimit = (budgets || []).reduce((s,b) => s + (parseFloat(b.monthly_limit) || 0), 0);
    const totalSpent = (budgets || []).reduce((s,b) => s + (parseFloat(b.spent) || 0), 0);
    const overBudget = (budgets || []).filter(b => (parseFloat(b.percent) || 0) >= 100).length;
    if (summary) summary.innerHTML = `
      <div class="bs-card"><div class="bs-label">Total Budget</div><div class="bs-val">${fmt(totalLimit)}</div></div>
      <div class="bs-card"><div class="bs-label">Total Spent</div><div class="bs-val" style="color:var(--expense)">${fmt(totalSpent)}</div></div>
      <div class="bs-card"><div class="bs-label">Over Budget</div><div class="bs-val" style="color:${overBudget>0?'var(--expense)':'var(--income)'}">${overBudget} categor${overBudget===1?'y':'ies'}</div></div>`;
    if (!budgets.length) { grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1">No budgets yet. Set one to start tracking!</div>'; return; }
    grid.innerHTML = budgets.map(b => {
      const limit     = parseFloat(b.monthly_limit) || 0;
      const spent     = parseFloat(b.spent) || 0;
      const percent   = Number.isFinite(b.percent) ? b.percent : (limit > 0 ? Math.min(Math.round((spent / limit) * 100), 100) : 0);
      const color     = percent >= 100 ? 'var(--expense)' : percent >= 80 ? 'var(--warning)' : 'var(--income)';
      const barBg     = percent >= 100 ? 'var(--expense)' : percent >= 80 ? 'var(--warning)'  : 'var(--income)';
      const remaining = limit - spent;
      return `<div class="budget-card">
        <div class="budget-header">
          <div class="budget-cat-wrap">
            <div class="budget-cat-dot" style="background:${CAT_COLORS[b.category]||'#94A3B8'}"></div>
            <div class="budget-cat">${CAT_EMOJIS[b.category]||''} ${escapeHtml(b.category)}</div>
          </div>
          <button class="txn-btn del budget-delete" data-action="del-budget" data-id="${b.id}" title="Delete Budget">${Icons.x(13)}</button>
        </div>
        <div class="budget-amounts">
          <span>Spent: <span>${fmt(spent)}</span></span>
          <span>Limit: <span>${fmt(limit)}</span></span>
        </div>
        <div class="budget-bar-bg"><div class="budget-bar-fill" style="width:${Math.min(Math.max(percent, 0), 100)}%;background:${barBg}"></div></div>
        <div class="budget-footer">
          <div class="budget-percent" style="color:${color}">${percent}%</div>
          <div class="budget-remaining" style="color:${remaining>=0?'var(--income)':'var(--expense)'}">${remaining>=0?fmt(remaining)+' left':fmt(Math.abs(remaining))+' over'}</div>
        </div>
      </div>`;
    }).join('');
  },

  renderTopCats(cats) {
    const el = document.getElementById('topCats');
    if (!el) return;
    const max = cats[0]?.total || 1;
    el.innerHTML = cats.slice(0,5).map(c => `
      <div class="top-cat-row">
        <div class="tc-dot" style="background:${CAT_COLORS[c.category]||'#A79C8C'}"></div>
        <div class="tc-name">${CAT_EMOJIS[c.category]||''} ${escapeHtml(c.category)}</div>
        <div class="tc-bar-bg"><div class="tc-bar-fill" style="width:${Math.round(c.total/max*100)}%;background:${CAT_COLORS[c.category]||'#A79C8C'}"></div></div>
        <div class="tc-amount">${fmt(c.total)}</div>
      </div>`).join('') || '<div class="empty-state">No data yet.</div>';
  },

  renderCatBreakdown(cats) {
    const el = document.getElementById('catBreakdown');
    if (!el) return;
    const max = cats[0]?.total || 1;
    el.innerHTML = cats.slice(0,8).map(c => `
      <div class="cat-row">
        <div class="cat-dot" style="background:${CAT_COLORS[c.category]||'#A79C8C'}"></div>
        <div class="cat-name">${CAT_EMOJIS[c.category]||''} ${escapeHtml(c.category)}</div>
        <div class="cat-bar-bg"><div class="cat-bar-fill" style="width:${Math.round(c.total/max*100)}%;background:${CAT_COLORS[c.category]||'#A79C8C'}"></div></div>
        <div class="cat-amount">${fmt(c.total)}</div>
      </div>`).join('') || '<div class="empty-state">No expense data yet.</div>';
  },

  renderTopDays(items) {
    const el = document.getElementById('topDays');
    if (!el) return;
    const list = Array.isArray(items) ? items : [];
    let sorted;
    if (list.length && list[0].total !== undefined && list[0].type === undefined) {
      sorted = list
        .map(d => [String(d.date || '').slice(0, 10), parseFloat(d.total) || 0])
        .filter(([date, total]) => date && total > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 7);
    } else {
      const dayMap = {};
      list.filter(t => t.type==='expense').forEach(t => {
        const dateStr = t.date ? (typeof t.date === 'string' ? t.date.slice(0,10) : new Date(t.date).toISOString().slice(0,10)) : '';
        if (dateStr) dayMap[dateStr] = (dayMap[dateStr]||0) + parseFloat(t.amount);
      });
      sorted = Object.entries(dayMap).sort((a,b) => b[1]-a[1]).slice(0,7);
    }
    const max = sorted[0]?.[1] || 1;
    el.innerHTML = sorted.map(([date,total]) => `
      <div class="cat-row">
        <div class="cat-name" style="font-family:'JetBrains Mono',monospace;font-size:12px">${date}</div>
        <div class="cat-bar-bg"><div class="cat-bar-fill" style="width:${Math.round(total/max*100)}%;background:var(--expense)"></div></div>
        <div class="cat-amount">${fmt(total)}</div>
      </div>`).join('') || '<div class="empty-state">No data yet.</div>';
  },

  renderGoals(goals) {
    const el = document.getElementById('goalsGrid');
    if (!el) return;
    if (!goals.length) { el.innerHTML = '<div class="empty-state">No goals yet. Add one to start tracking!</div>'; return; }
    const goalIcons = [
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.5 19.5 0 0 1 4.49 12 19.79 19.79 0 0 1 1.21 3.4a2 2 0 0 1 1.95-2.18H6a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L7.09 9a16 16 0 0 0 7.59 7.59l.72-.72a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><path d="M22 10v6M2 10l10-7 10 7-10 7-10-7z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><rect x="1" y="3" width="15" height="13" rx="1"/><path d="M16 8h4l3 3v5h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><circle cx="12" cy="12" r="10"/><path d="M12 8v4l3 3"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><circle cx="12" cy="8" r="6"/><path d="M15.477 12.89L17 22l-5-3-5 3 1.523-9.11"/></svg>',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="26" height="26"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>'
    ];
    el.innerHTML = goals.map((g,i) => {
      const pct       = Math.min(Math.round((g.saved / g.target) * 100), 100);
      const remaining = g.target - g.saved;
      const barColor  = pct >= 100 ? 'var(--income)' : pct >= 75 ? 'var(--brand)' : pct >= 40 ? 'var(--warning)' : 'var(--savings)';
      return `<div class="goal-card">
        <div style="margin-bottom:10px">${goalIcons[i % goalIcons.length]}</div>
        <div class="goal-header">
          <div>
            <div class="goal-name">${escapeHtml(g.name)}</div>
            <div class="goal-date">${g.date ? 'Target: ' + getLocalDateString(g.date) : 'No deadline'}</div>
          </div>
          <div style="display:flex;gap:4px">
            <button class="txn-btn edit" data-action="edit-goal" data-id="${g.id}" title="Edit Goal">${Icons.edit(13)}</button>
            <button class="txn-btn del goal-delete"  data-action="del-goal"  data-id="${g.id}" title="Delete Goal">${Icons.x(13)}</button>
          </div>
        </div>
        <div class="goal-amounts">
          <span>Saved: <strong>${fmt(g.saved)}</strong></span>
          <span>Goal: <strong>${fmt(g.target)}</strong></span>
        </div>
        <div class="goal-bar-bg"><div class="goal-bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px">
          <div class="goal-percent" style="color:${barColor}">${pct}% complete</div>
          <div class="goal-remaining" style="font-size:12px;color:var(--text-tertiary)">${remaining > 0 ? fmt(remaining)+' to go' : 'Goal reached!'}</div>
        </div>
        <button class="tip-btn" style="margin-top:12px" data-action="add-savings" data-id="${g.id}">+ Add Savings</button>
      </div>`;
    }).join('');
  }
};

if (typeof window !== 'undefined') {
  window.UI = UI;
}
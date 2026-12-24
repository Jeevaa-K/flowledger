import { State } from './state.js';

export const ProfileModule = {
  async loadAccounts(forceRerender = false) {
    try {
      State.accounts = await API.get('/accounts');
      UI.populateAccountSelects(State.accounts);
      UI.renderAccountStrip(State.accounts);
      if (forceRerender) {
        UI.renderAccounts(State.accounts);
        if (typeof this.loadCashflowForecast === 'function') this.loadCashflowForecast();
      }
    } catch (e) {
      console.error('Load accounts error:', e);
      if (forceRerender) UI.toast('Could not load accounts', 'error');
    }
  },

  async saveAccount() {
    const nameEl = document.getElementById('accountName');
    const typeEl = document.getElementById('accountType');
    const balEl = document.getElementById('accountStartingBalance');
    const currEl = document.getElementById('accountCurrency');
    const editIdEl = document.getElementById('editAccountId');
    if (!nameEl || !typeEl || !balEl || !editIdEl) { UI.toast('Something went wrong loading the form', 'error'); return; }

    const name = nameEl.value.trim();
    const type = typeEl.value;
    const starting_balance = parseFloat(balEl.value) || 0;
    const currency = currEl?.value || 'INR';
    const editId = editIdEl.value;
    if (!name) { UI.toast('Enter an account name', 'error'); return; }

    const btn = document.getElementById('saveAccountBtn');
    if (btn) { btn.disabled = true; btn.dataset.origText = btn.textContent; btn.textContent = 'Saving...'; }
    try {
      if (editId) {
        await API.put(`/accounts/${editId}`, { name, type, starting_balance, currency });
        UI.toast('Account updated', 'success');
      } else {
        await API.post('/accounts', { name, type, starting_balance, currency });
        UI.toast('Account added', 'success');
      }
      UI.closeAccountModal();
      await this.loadAccounts(State.page === 'accounts');
      if (State.page === 'dashboard' && typeof this.loadDashboard === 'function') await this.loadDashboard();
    } catch (e) {
      UI.toast('' + e.message.replace(/^\d+:\s*/, ''), 'error');
    } finally { if (btn) { btn.disabled = false; btn.textContent = btn.dataset.origText || 'Save Account'; } }
  },

  editAccount(id) {
    const account = State.accounts.find(a => a.id === id);
    if (account) UI.openAccountModal(account);
  },

  async deleteAccount(id) {
    if (!confirm('Delete this account? Transactions on it will stay in your history but become unassigned.')) return;
    try {
      await API.del(`/accounts/${id}`);
      UI.toast('Account removed', 'success');
      await this.loadAccounts(true);
      if (State.page === 'dashboard' && typeof this.loadDashboard === 'function') await this.loadDashboard();
    } catch (e) {
      UI.toast('' + e.message.replace(/^\d+:\s*/, ''), 'error');
    }
  },

  closeMobileSidebar() {
    document.getElementById('sidebar')?.classList.remove('open');
    document.getElementById('sidebarOverlay')?.classList.remove('show');
    document.getElementById('hamburger')?.setAttribute('aria-expanded', 'false');
  },

  bindMobile() {
    const hb = document.getElementById('hamburger');
    const sb = document.getElementById('sidebar');
    const ov = document.getElementById('sidebarOverlay');
    hb?.addEventListener('click', () => {
      const open = sb?.classList.toggle('open');
      ov?.classList.toggle('show', open);
      hb?.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    ov?.addEventListener('click', () => this.closeMobileSidebar());
  },

  bindTheme() {
    const saved = localStorage.getItem('fl_theme');
    if (saved === 'dark') document.body.classList.add('dark');

    const btn = document.getElementById('themeToggleBtn');
    btn?.addEventListener('click', () => {
      const isDark = document.body.classList.toggle('dark');
      localStorage.setItem('fl_theme', isDark ? 'dark' : 'light');
      document.querySelector('meta[name="theme-color"]')
        ?.setAttribute('content', isDark ? '#0F172A' : '#6366F1');
    });
  },

  bindSidebarCollapse() {
    const isCompact = localStorage.getItem('fl_sidebar_compact') === 'true';
    if (isCompact) {
      document.body.classList.add('sidebar-compact');
      document.getElementById('sidebar')?.classList.add('collapsed');
    }

    const btn = document.getElementById('sidebarCollapseBtn');
    btn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const compact = document.body.classList.toggle('sidebar-compact');
      document.getElementById('sidebar')?.classList.toggle('collapsed', compact);
      localStorage.setItem('fl_sidebar_compact', compact ? 'true' : 'false');
    });
  },

  bindPrivacyMode() {
    const isPrivacy = localStorage.getItem('fl_privacy_mode') === 'true';
    if (isPrivacy) document.body.classList.add('privacy-mode');

    const btn = document.getElementById('privacyModeBtn');
    btn?.addEventListener('click', () => {
      this.togglePrivacyMode();
    });
  },

  togglePrivacyMode() {
    const isPrivacy = document.body.classList.toggle('privacy-mode');
    localStorage.setItem('fl_privacy_mode', isPrivacy ? 'true' : 'false');
    UI.toast(isPrivacy ? 'Privacy mode ON — sensitive amounts blurred' : 'Privacy mode OFF — amounts visible', 'info');
  },

  bindKeyboard() {
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        const s = document.getElementById('globalSearch');
        if (s) { s.focus(); s.select(); }
      }
      if (e.key === 'Escape') {
        const openModals = [...document.querySelectorAll('.modal-overlay.open, .modal.open')];
        const top = openModals[openModals.length - 1];
        if (top) {
          if (top.id === 'addModal' && typeof UI !== 'undefined' && UI.closeAddModal) UI.closeAddModal();
          else if (top.id === 'budgetModal' && typeof UI !== 'undefined' && UI.closeBudgetModal) UI.closeBudgetModal();
          else if (top.id === 'addSavingsModal' && typeof UI !== 'undefined' && UI.closeAddSavingsModal) UI.closeAddSavingsModal();
          else if (top.id === 'goalModal' && typeof UI !== 'undefined' && UI.closeGoalModal) UI.closeGoalModal();
          else top.classList.remove('open');
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'T') {
        e.preventDefault();
        UI.openAddModal();
      }
      if (e.shiftKey && (e.key === 'P' || e.key === 'p') && !e.ctrlKey && !e.metaKey) {
        const tag = (e.target.tagName || '').toLowerCase();
        if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
          e.preventDefault();
          this.togglePrivacyMode();
        }
      }
    });
  },

  bindCurrencyFeatures() {
    const accCurr = document.getElementById('accountCurrency');
    if (accCurr) {
      accCurr.addEventListener('change', () => {
        const sym = getCurrencySymbol(accCurr.value);
        const symEl = document.getElementById('accountCurrencySymbol');
        if (symEl) symEl.textContent = sym;
      });
    }

    const txnCurr = document.getElementById('txnCurrency');
    if (txnCurr) {
      txnCurr.addEventListener('change', () => {
        const sym = getCurrencySymbol(txnCurr.value);
        const symEl = document.getElementById('txnCurrSymbol');
        if (symEl) symEl.textContent = sym;
        this.updateFxPreview();
      });
    }

    const txnAmt = document.getElementById('txnAmount');
    if (txnAmt) {
      txnAmt.addEventListener('input', () => this.updateFxPreview());
    }

    const txnAcc = document.getElementById('txnAccount');
    if (txnAcc) {
      txnAcc.addEventListener('change', () => {
        const selectedOpt = txnAcc.selectedOptions[0];
        const accCurrency = selectedOpt?.dataset?.currency;
        if (accCurrency && txnCurr) {
          txnCurr.value = accCurrency;
          const sym = getCurrencySymbol(accCurrency);
          const symEl = document.getElementById('txnCurrSymbol');
          if (symEl) symEl.textContent = sym;
          this.updateFxPreview();
        }
      });
    }

    const toggleRateBtn = document.getElementById('btnToggleCustomFxRate');
    const fxRateRow = document.getElementById('fxRateEditRow');
    if (toggleRateBtn && fxRateRow) {
      toggleRateBtn.addEventListener('click', () => {
        const isHidden = fxRateRow.style.display === 'none';
        fxRateRow.style.display = isHidden ? 'block' : 'none';
        toggleRateBtn.textContent = isHidden ? 'Hide Custom Rate' : 'Custom Rate';
      });
    }

    const customRateInput = document.getElementById('txnCustomRate');
    if (customRateInput) {
      customRateInput.addEventListener('input', () => this.updateFxPreview());
    }

    const resetRateBtn = document.getElementById('btnResetFxRate');
    if (resetRateBtn && customRateInput) {
      resetRateBtn.addEventListener('click', () => {
        customRateInput.value = '';
        this.updateFxPreview();
      });
    }

    const openConvBtn = document.getElementById('openConverterBtn');
    const convModal = document.getElementById('currencyConverterModal');
    const closeConvBtn = document.getElementById('closeConverterModal');
    if (openConvBtn && convModal) {
      openConvBtn.addEventListener('click', () => {
        convModal.classList.add('open');
        this.setupConverterDropdowns();
        this.updateConverterCalc();
      });
    }
    if (closeConvBtn && convModal) {
      closeConvBtn.addEventListener('click', () => convModal.classList.remove('open'));
    }
    if (convModal && !convModal._backdropInit) {
      convModal._backdropInit = true;
      convModal.addEventListener('click', (e) => {
        if (e.target === convModal) convModal.classList.remove('open');
      });
    }

    const convAmt = document.getElementById('convAmount');
    const convSwap = document.getElementById('convSwapBtn');

    if (convAmt) convAmt.addEventListener('input', () => this.updateConverterCalc());

    if (convSwap) {
      convSwap.addEventListener('click', () => {
        const fromEl = document.getElementById('convFrom');
        const toEl = document.getElementById('convTo');
        if (!fromEl || !toEl) return;
        const temp = fromEl.value;
        fromEl.value = toEl.value;
        toEl.value = temp;
        this._syncConvUI && this._syncConvUI();
        this.updateConverterCalc();
      });
    }
  },

  async updateFxPreview() {
    const currEl = document.getElementById('txnCurrency');
    const amtEl = document.getElementById('txnAmount');
    const previewEl = document.getElementById('txnFxPreview');
    const previewText = document.getElementById('txnFxText');
    const customRateEl = document.getElementById('txnCustomRate');
    if (!currEl || !amtEl || !previewEl || !previewText) return;

    const baseCurrCode = normalizeCurrCode(currentCurrency());
    const selectedCurr = currEl.value || baseCurrCode;
    const amount = parseFloat(amtEl.value) || 0;

    if (normalizeCurrCode(selectedCurr) === baseCurrCode || amount <= 0) {
      previewEl.style.display = 'none';
      return;
    }

    previewEl.style.display = 'flex';
    const customRate = (customRateEl && customRateEl.value && !isNaN(parseFloat(customRateEl.value)))
      ? parseFloat(customRateEl.value)
      : null;

    const reqSeq = (this._fxPreviewSeq = (this._fxPreviewSeq || 0) + 1);
    try {
      const res = await API.convertCurrency(amount, selectedCurr, baseCurrCode, customRate);
      if (reqSeq !== this._fxPreviewSeq) return;
      if ((parseFloat(amtEl.value) || 0) !== amount || (currEl.value || baseCurrCode) !== selectedCurr) return;
      if (res && res.converted !== undefined) {
        const baseSym = getCurrencySymbol(baseCurrCode);
        let sourceTag = '';
        if (res.rateSource === 'custom') {
          sourceTag = ' · Custom rate';
        } else if (res.isFallback) {
          sourceTag = ` · ⚠ Fallback rate (${res.rateAsOf || 'offline'}) — enter Custom Rate if needed`;
        } else if (res.isStale) {
          sourceTag = ` · ⚠ Stale rate (${String(res.rateAsOf || '').slice(0, 10)})`;
        } else if (res.rateAsOf) {
          sourceTag = ` · Live (${String(res.rateAsOf).slice(0, 10)})`;
        }
        previewText.textContent = `≈ ${baseSym}${res.converted.toLocaleString(CURRENCY_LOCALE[baseSym]||'en-IN')} (1 ${selectedCurr} = ${baseSym}${res.rate}${sourceTag})`;
        previewEl.style.borderColor = (res.isFallback || res.isStale) ? 'rgba(245,158,11,0.55)' : 'rgba(99,102,241,0.2)';
        previewEl.style.color = (res.isFallback || res.isStale) ? '#d97706' : 'var(--brand)';
        if (customRateEl && !customRateEl.value) {
          customRateEl.placeholder = res.rate;
        }
      }
    } catch (e) {
      if (reqSeq === this._fxPreviewSeq) {
        previewText.textContent = 'Conversion preview unavailable';
      }
      console.warn('FX preview error:', e);
    }
  },

  setupConverterDropdowns() {
    const currencies = [
      { code: 'USD', symbol: '$',    name: 'US Dollar' },
      { code: 'EUR', symbol: '€',    name: 'Euro' },
      { code: 'GBP', symbol: '£',    name: 'British Pound' },
      { code: 'INR', symbol: '₹',    name: 'Indian Rupee' },
      { code: 'AED', symbol: 'د.إ',  name: 'UAE Dirham' },
      { code: 'CAD', symbol: 'C$',   name: 'Canadian Dollar' },
      { code: 'AUD', symbol: 'A$',   name: 'Australian Dollar' },
      { code: 'SGD', symbol: 'S$',   name: 'Singapore Dollar' },
      { code: 'JPY', symbol: '¥',    name: 'Japanese Yen' },
      { code: 'CHF', symbol: 'Fr',   name: 'Swiss Franc' }
    ];
    const types = ['From', 'To'];

    const closeAll = () => {
      types.forEach(t => {
        const m = document.getElementById(`conv${t}Menu`);
        const b = document.getElementById(`conv${t}Btn`);
        if (m) m.style.display = 'none';
        if (b) b.setAttribute('aria-expanded', 'false');
      });
    };

    const updateBtnUI = (type, code) => {
      const c = currencies.find(x => x.code === code) || { code, symbol: code, name: code };
      const badge = document.getElementById(`conv${type}Badge`);
      const codeEl = document.getElementById(`conv${type}Code`);
      const nameEl = document.getElementById(`conv${type}Name`);
      if (badge)  badge.textContent  = c.symbol;
      if (codeEl) codeEl.textContent = c.code;
      if (nameEl) nameEl.textContent = c.name;
      if (type === 'From') {
        const sym = document.getElementById('convCurrSymbol');
        if (sym) sym.textContent = c.symbol;
      }
      // Update active state in menu
      const listEl = document.getElementById(`conv${type}List`);
      if (listEl) {
        listEl.querySelectorAll('.cc-opt').forEach(opt => {
          const isActive = opt.dataset.code === code;
          opt.classList.toggle('active', isActive);
          opt.setAttribute('aria-selected', String(isActive));
        });
      }
    };

    const selectCurrency = (type, code) => {
      const sel = document.getElementById(`conv${type}`);
      if (sel) sel.value = code;
      updateBtnUI(type, code);
      closeAll();
      this.updateConverterCalc();
    };

    const renderList = (type) => {
      const listEl = document.getElementById(`conv${type}List`);
      const sel    = document.getElementById(`conv${type}`);
      if (!listEl) return;
      const current = sel ? sel.value : '';
      listEl.innerHTML = '';

      currencies.forEach(c => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `cc-opt${c.code === current ? ' active' : ''}`;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', String(c.code === current));
        btn.dataset.code = c.code;

        // Symbol badge
        const sym = document.createElement('span');
        sym.className = 'cc-opt-sym';
        sym.textContent = c.symbol;

        // Label wrapper
        const label = document.createElement('span');
        label.className = 'cc-opt-label';

        const code = document.createElement('span');
        code.className = 'cc-opt-code';
        code.textContent = c.code;

        const name = document.createElement('span');
        name.className = 'cc-opt-name';
        name.textContent = c.name;

        label.appendChild(code);
        label.appendChild(name);

        // Checkmark SVG
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'cc-opt-check');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2.5');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        pl.setAttribute('points', '20 6 9 17 4 12');
        svg.appendChild(pl);

        btn.appendChild(sym);
        btn.appendChild(label);
        btn.appendChild(svg);

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          selectCurrency(type, c.code);
        });
        listEl.appendChild(btn);
      });
    };

    // Initialise each dropdown
    types.forEach(type => {
      const btn  = document.getElementById(`conv${type}Btn`);
      const menu = document.getElementById(`conv${type}Menu`);
      const sel  = document.getElementById(`conv${type}`);

      renderList(type);
      if (sel) updateBtnUI(type, sel.value);

      if (btn && menu && !btn._ccInit) {
        btn._ccInit = true;
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const isOpen = menu.style.display !== 'none';
          closeAll();
          if (!isOpen) {
            menu.style.display = 'block';
            btn.setAttribute('aria-expanded', 'true');
          }
        });
      }
    });

    // Popular pair pills
    const pills = document.querySelectorAll('.cc-pair-pill');
    pills.forEach(pill => {
      if (!pill._ccInit) {
        pill._ccInit = true;
        pill.addEventListener('click', () => {
          const from = pill.dataset.from;
          const to = pill.dataset.to;
          const fromSel = document.getElementById('convFrom');
          const toSel = document.getElementById('convTo');
          if (fromSel && toSel) {
            fromSel.value = from;
            toSel.value = to;
            this._syncConvUI && this._syncConvUI();
            this.updateConverterCalc();
          }
        });
      }
    });

    // Copy result button
    const copyBtn = document.getElementById('convCopyBtn');
    if (copyBtn && !copyBtn._ccInit) {
      copyBtn._ccInit = true;
      copyBtn.addEventListener('click', async () => {
        const resEl = document.getElementById('convResultAmount');
        const textEl = document.getElementById('convCopyText');
        if (!resEl) return;
        try {
          await navigator.clipboard.writeText(resEl.textContent.trim());
          if (textEl) {
            const original = textEl.textContent;
            textEl.textContent = 'Copied!';
            copyBtn.style.color = 'var(--brand)';
            setTimeout(() => {
              textEl.textContent = original;
              copyBtn.style.color = '';
            }, 1600);
          }
        } catch (e) {
          console.warn('Copy failed:', e);
        }
      });
    }

    // Global close listeners (once)
    if (!this._convListeners) {
      this._convListeners = true;
      document.addEventListener('click', (e) => {
        if (!e.target.closest('#convFromDropdown') && !e.target.closest('#convToDropdown')) {
          closeAll();
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAll();
      });
    }

    // Expose a sync helper used by the swap button
    this._syncConvUI = () => {
      types.forEach(type => {
        const sel = document.getElementById(`conv${type}`);
        if (sel) updateBtnUI(type, sel.value);
      });
    };
  },

  async updateConverterCalc() {
    const amtEl = document.getElementById('convAmount');
    const fromEl = document.getElementById('convFrom');
    const toEl = document.getElementById('convTo');
    const lineEl = document.getElementById('convRateLine');
    const resEl = document.getElementById('convResultAmount');
    if (!amtEl || !fromEl || !toEl || !lineEl || !resEl) return;

    const val = parseFloat(amtEl.value);
    const amount = isNaN(val) ? 0 : val;
    const from = fromEl.value || 'USD';
    const to = toEl.value || 'INR';
    const toSym = getCurrencySymbol(to);

    try {
      const data = await API.convertCurrency(amount, from, to);
      lineEl.textContent = `1 ${from} = ${data.rate} ${to}`;
      resEl.textContent = `${toSym}${data.converted.toLocaleString(CURRENCY_LOCALE[toSym] || 'en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
    } catch (err) {
      console.warn('Converter calc error:', err);
      // Fallback calculation in case of network issue
      const fallbackRates = { USD: 1.0, EUR: 0.92, GBP: 0.79, INR: 86.50, AED: 3.67, CAD: 1.39, AUD: 1.52, SGD: 1.34, JPY: 153.20, CHF: 0.88 };
      const fromRate = fallbackRates[from] || 1.0;
      const toRate = fallbackRates[to] || 1.0;
      const rate = parseFloat((toRate / fromRate).toFixed(4));
      const converted = parseFloat((amount * rate).toFixed(2));
      lineEl.textContent = `1 ${from} = ${rate} ${to}`;
      resEl.textContent = `${toSym}${converted.toLocaleString(CURRENCY_LOCALE[toSym] || 'en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
    }
  }
};

export default ProfileModule;

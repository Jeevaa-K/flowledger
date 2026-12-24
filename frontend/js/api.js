// The session uses httpOnly cookies on the web and native secure storage / Capacitor Preferences (Bearer token) in native apps.
// In native hybrid apps (Capacitor), backend URL can be configured via fl_api_url or <meta name="api-base-url">.
const API = {
  _token: null,

  isNative() {
    return !!(window.Capacitor && (typeof window.Capacitor.isNativePlatform === 'function' ? window.Capacitor.isNativePlatform() : true));
  },

  _getNativeTokenPlugin() {
    const plugins = window.Capacitor?.Plugins;
    if (plugins?.SecureStoragePlugin) return plugins.SecureStoragePlugin;
    if (plugins?.Preferences) return plugins.Preferences;
    return null;
  },

  async getToken() {
    if (!this.isNative()) return null;
    if (this._token) return this._token;
    const plugin = this._getNativeTokenPlugin();
    if (plugin) {
      try {
        const { value } = await plugin.get({ key: 'fl_token' });
        if (value) {
          this._token = value;
          try { localStorage.removeItem('fl_token'); } catch (_) {}
          return value;
        }
      } catch (_) {}
    }
    // Migrate legacy localStorage token into native storage when available
    let legacy = null;
    try { legacy = localStorage.getItem('fl_token') || null; } catch (_) {}
    if (legacy && plugin) {
      try {
        await plugin.set({ key: 'fl_token', value: legacy });
        localStorage.removeItem('fl_token');
      } catch (_) {}
    }
    this._token = legacy;
    return this._token;
  },

  async setToken(token) {
    if (!token || !this.isNative()) return;
    this._token = token;
    const plugin = this._getNativeTokenPlugin();
    if (plugin) {
      try {
        await plugin.set({ key: 'fl_token', value: token });
        // Do not duplicate the bearer token in web localStorage when native storage succeeds
        try { localStorage.removeItem('fl_token'); } catch (_) {}
        return;
      } catch (_) {}
    }
    try { localStorage.setItem('fl_token', token); } catch (_) {}
  },

  async clearToken() {
    this._token = null;
    const plugins = window.Capacitor?.Plugins;
    if (plugins?.SecureStoragePlugin) {
      try { await plugins.SecureStoragePlugin.remove({ key: 'fl_token' }); } catch (_) {}
    }
    if (plugins?.Preferences) {
      try { await plugins.Preferences.remove({ key: 'fl_token' }); } catch (_) {}
    }
    try { localStorage.removeItem('fl_token'); } catch (_) {}
  },

  getBase() {
    const meta = document.querySelector?.('meta[name="api-base-url"]')?.content?.trim();
    const custom = localStorage.getItem('fl_api_url') || meta || (window.FLOWLEDGER_API_URL || null);
    if (custom) return custom.replace(/\/+$/, '') + '/api';
    return '/api';
  },

  async headers() {
    const h = { 'Content-Type': 'application/json' };
    if (this.isNative()) {
      h['X-Client'] = 'native';
      const token = await this.getToken();
      if (token) {
        h['Authorization'] = `Bearer ${token}`;
      }
    }
    return h;
  },

  // Session expired or missing: drop the cached profile and show the login screen.
  handleUnauthorized() {
    this.clearToken();
    localStorage.removeItem('fl_user');
    window.location.reload();
  },

  // Credential-verification endpoints may legitimately reject wrong passwords
  // without meaning the user's session cookie has expired.
  isCredentialRoute(path) {
    return /^\/auth\/(login|register|password|account|forgot|reset)(\?|$)/.test(path);
  },

  async request(method, path, body) {
    const headers = await this.headers();
    const opts = { method, headers, credentials: 'include' };
    if (body) opts.body = JSON.stringify(body);
    let r;
    const base = this.getBase();
    try {
      r = await fetch(base + path, opts);
    } catch {
      // fetch() throws (not a rejected HTTP status) when there's no network at all
      throw new Error("You're offline — check your connection and try again.");
    }
    const tokenHeader = r.headers.get('x-auth-token');
    if (tokenHeader) {
      await this.setToken(tokenHeader);
    }
    if (r.status === 401 && !this.isCredentialRoute(path)) {
      this.handleUnauthorized();
      return;
    }
    if (!r.ok) {
      let msg;
      try { const j = await r.json(); msg = j.error || JSON.stringify(j); }
      catch { msg = await r.text(); }
      throw new Error(`${r.status}: ${msg}`);
    }
    return r.json();
  },

  get(path) { return this.request('GET', path); },
  post(path, body) { return this.request('POST', path, body); },
  put(path, body) { return this.request('PUT', path, body); },
  del(path, body) { return this.request('DELETE', path, body); },

  async getCashflowForecast(days = 30, accountId = null, discretionary = true) {
    let q = `?days=${days}&discretionary=${discretionary}`;
    if (accountId) q += `&account_id=${accountId}`;
    return this.get(`/cashflow-forecast${q}`);
  },

  async getCurrencies() {
    return this.get('/currencies');
  },

  async getCurrencyRates(base) {
    const q = base ? `?base=${base}` : '';
    return this.get(`/currencies/rates${q}`);
  },

  async convertCurrency(amount, from, to, rate) {
    return this.post('/currencies/convert', { amount, from, to, rate });
  },

  // Same as get(), but also returns the X-Total-Count header — used only
  // by the paginated transactions list, so request()'s return shape
  // (plain parsed JSON) stays unchanged for every other call site.
  async getWithCount(path) {
    const headers = await this.headers();
    const r = await fetch(this.getBase() + path, { headers, credentials: 'include' });
    if (r.status === 401) {
      this.handleUnauthorized();
      return { data: [], total: 0 };
    }
    if (!r.ok) {
      let msg;
      try { const j = await r.json(); msg = j.error || JSON.stringify(j); }
      catch { msg = await r.text(); }
      throw new Error(`${r.status}: ${msg}`);
    }
    const data = await r.json();
    const rawTotal = parseInt(r.headers.get('X-Total-Count'), 10);
    const total = Number.isFinite(rawTotal) ? rawTotal : data.length;
    return { data, total };
  },

  parseNaturalLanguage(text) {
    return this.post('/ai/parse-text', { text });
  },

  parseBankSms(sms, save = false) {
    return this.post('/ai/parse-sms', { sms, save });
  },

  scanReceipt(image) {
    return this.post('/ai/scan-receipt', { image });
  },

  createSplitTransaction(data) {
    return this.post('/transactions/split', data);
  },

  getSplitGroup(splitId) {
    return this.get(`/transactions/split/${splitId}`);
  },

  deleteSplitGroup(splitId) {
    return this.del(`/transactions/split/${splitId}`);
  },

  getGroups()                         { return this.get('/groups'); },
  createGroup(data)                  { return this.post('/groups', data); },
  getGroupDetails(id)                { return this.get(`/groups/${id}`); },
  addGroupExpense(groupId, data)     { return this.post(`/groups/${groupId}/expenses`, data); },
  settleGroup(groupId, data)         { return this.post(`/groups/${groupId}/settle`, data); },
  deleteGroupExpense(groupId, expId) { return this.del(`/groups/${groupId}/expenses/${expId}`); },
  deleteGroup(id) { return this.del(`/groups/${id}`); },

  async download(path, fallbackFilename) {
    const headers = await this.headers();
    delete headers['Content-Type'];
    const base = this.getBase();
    let res;
    try {
      res = await fetch(base + path, { headers, credentials: 'include' });
    } catch {
      throw new Error("You're offline — check your connection and try again.");
    }
    const tokenHeader = res.headers.get('x-auth-token');
    if (tokenHeader) {
      await this.setToken(tokenHeader);
    }
    if (res.status === 401) {
      this.handleUnauthorized();
      return { truncated: false };
    }
    if (!res.ok) {
      let msg = 'Download failed';
      try {
        const text = await res.text();
        try {
          const j = JSON.parse(text);
          msg = j.error || j.details || msg;
        } catch {
          if (text) msg = text;
        }
      } catch {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    if (blob.size === 0) throw new Error('Empty file received');
    const truncated = res.headers.get('x-export-truncated') === 'true';
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = fallbackFilename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(blobUrl);
    return { truncated };
  },

  async exportCSV(queryString = '') {
    try {
      const path = '/transactions/export-csv' + (queryString ? '?' + queryString : '');
      const filename = queryString ? `transactions-export-${new Date().toISOString().slice(0, 10)}.csv` : 'expenses.csv';
      const { truncated } = await this.download(path, filename);
      if (truncated && typeof UI !== 'undefined' && UI.toast) {
        UI.toast('Export reached the 50,000-row limit — filter by date for smaller batches.', 'info');
      }
    } catch (e) {
      if (typeof UI !== 'undefined' && UI.toast) {
        UI.toast('CSV export failed: ' + e.message, 'error');
      } else {
        alert('CSV export failed: ' + e.message);
      }
    }
  }
};

// ── Centralized SVG Icon Helper ───────────────────────────────
const Icons = {
  svg(paths, size = 15, cls = '') {
    return `<svg class="fl-icon${cls ? ' ' + cls : ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  },
  check(s = 15) { return this.svg('<polyline points="20 6 9 17 4 12"/>', s); },
  x(s = 15)     { return this.svg('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>', s); },
  edit(s = 14)  { return this.svg('<path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>', s); },
  trash(s = 14) { return this.svg('<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>', s); }
};

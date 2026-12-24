const Importer = {
  parsed: [],
  rawRows: [],       // holds {..., _rawDate} so changing date format can re-parse without re-reading the file
  dateFormat: 'auto', // 'auto' | 'dmy' | 'mdy'

  init() {
    // Always rebind — remove old listeners by cloning elements
    const oldDropzone = document.getElementById('csvDropzone');
    const oldInput    = document.getElementById('csvFileInput');
    if (!oldDropzone || !oldInput) return;

    // Clone to remove all old listeners
    const dropzone = oldDropzone.cloneNode(true);
    const fileInput = oldInput.cloneNode(true);
    oldDropzone.replaceWith(dropzone);
    oldInput.replaceWith(fileInput);

    // Date-format radios — re-parse in place when the user picks a format,
    // no need to re-read the file since rawRows keeps the original strings.
    document.querySelectorAll('input[name="dateFormat"]').forEach(el => {
      el.addEventListener('change', () => {
        this.dateFormat = document.querySelector('input[name="dateFormat"]:checked')?.value || 'auto';
        this.reparseDates();
      });
    });

    // File input change
    fileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) this.handleFile(file);
    });

    // Drag and drop
    dropzone.addEventListener('dragover', e => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.add('drag-over');
    });

    dropzone.addEventListener('dragleave', e => {
      e.preventDefault();
      dropzone.classList.remove('drag-over');
    });

    dropzone.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove('drag-over');
      const file = e.dataTransfer.files[0];
      if (file) this.handleFile(file);
    });

    // Click to browse. The file input now lives OUTSIDE the dropzone in the
    // DOM (previously nested inside it), so this click can never bubble
    // back into a listener on the input itself — no double-open risk.
    // Uses the `fileInput` reference from this same init() call (not a
    // fresh getElementById) so it's guaranteed to be the element that
    // actually has the change listener bound just above.
    dropzone.addEventListener('click', (e) => {
      e.stopPropagation();
      fileInput.click();
    });

    console.log('Importer initialized');
  },

  handleFile(file) {
    console.log('File received:', file.name, file.size);
    if (!file.name.toLowerCase().endsWith('.csv')) {
      UI.toast('Please upload a .csv file', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => this.parseCSV(e.target.result);
    reader.onerror = () => UI.toast('Could not read file', 'error');
    reader.readAsText(file);
  },

  parseCSVRecords(text) {
    const src = String(text || '').replace(/^\uFEFF/, '');
    const records = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(field);
        field = '';
        if (row.some(cell => cell.trim() !== '')) records.push(row);
        row = [];
      } else {
        field += ch;
      }
    }
    row.push(field);
    if (row.some(cell => cell.trim() !== '')) records.push(row);
    return records;
  },

  parseCSV(text) {
    const records = this.parseCSVRecords(text);
    if (records.length < 2) {
      UI.toast('CSV has no data rows', 'error');
      return;
    }

    const headers = records[0].map(h => h.toLowerCase().trim());
    const rows = [];

    for (let i = 1; i < records.length; i++) {
      const vals = records[i];
      const row = {};
      headers.forEach((h, idx) => { row[h] = (vals[idx] !== undefined ? String(vals[idx]) : '').trim(); });

      const rawAmtStr = (row.amount || row.debit || row.credit || row.value || '').replace(/[,₹$€£\s]/g, '');
      const rawNum = parseFloat(rawAmtStr);
      const amount = Number.isFinite(rawNum) ? Math.abs(rawNum) : NaN;
      const typeInfo = this.detectType(row, rawNum);

      const rawOrigAmtStr = (row.originalamount || row.original_amount || '').replace(/[,₹$€£\s]/g, '');
      const rawOrigNum = rawOrigAmtStr ? parseFloat(rawOrigAmtStr) : NaN;
      const originalAmount = rawOrigAmtStr ? (Number.isFinite(rawOrigNum) ? Math.abs(rawOrigNum) : NaN) : undefined;
      const originalCurrency = (row.originalcurrency || row.original_currency || '').trim() || undefined;
      const baseCurrency = (row.basecurrency || row.base_currency || '').trim() || undefined;
      const notes = (row.notes || row.note || '').trim() || undefined;
      const tags = row.tags ? row.tags.split(';').map(t => t.trim()).filter(Boolean) : undefined;

      const errs = [];
      if (!Number.isFinite(amount) || amount <= 0) errs.push('Invalid or zero amount');
      if (rawOrigAmtStr && (!Number.isFinite(originalAmount) || originalAmount <= 0)) errs.push('Invalid original amount');
      if (typeInfo.error) errs.push(typeInfo.error);

      rows.push({
        _rowNum: i + 1,
        description: row.description || row.desc || row.name || row.narration || row.particulars || `Row ${i + 1}`,
        amount: Number.isFinite(amount) ? amount : 0,
        type: typeInfo.type,
        category: row.category || 'Other',
        original_amount: originalAmount,
        original_currency: originalCurrency,
        base_currency: baseCurrency,
        notes,
        tags,
        _rawDate: row.date || row.txn_date || row.transaction_date || '',
        _baseErrors: errs,
        _excluded: false
      });
    }

    if (!rows.length) { UI.toast('No rows found. Check your CSV format.', 'error'); return; }

    this.rawRows = rows;
    this.dateFormat = 'auto';
    const auto = document.querySelector('input[name="dateFormat"][value="auto"]');
    if (auto) auto.checked = true;
    this.reparseDates();
  },

  // Re-derives `date` on every row from `_rawDate` using the currently
  // selected format. Called on initial parse and whenever the user
  // switches the date-format radio, so no re-read of the file is needed.
  reparseDates() {
    const rows = this.rawRows.map(r => {
      const date = this.parseDate(r._rawDate);
      const errs = [...(r._baseErrors || [])];
      if (!date) {
        errs.push(r._rawDate ? `Invalid date "${r._rawDate}"` : 'Missing date');
      }
      return { ...r, date, _errors: errs, _valid: errs.length === 0 };
    });
    this.parsed = rows;
    this.updateAmbiguityWarning();
    this.showPreview(rows);
  },

  // A slash-separated date like 03/04/2025 is ambiguous only when BOTH
  // parts could be a day (i.e. both ≤ 12) — 25/03/2025 is unambiguous
  // (25 can't be a month) and doesn't need a warning.
  isAmbiguousDate(s) {
    const m = /^(\d{1,2})\/(\d{1,2})\/\d{4}$/.exec((s || '').trim());
    if (!m) return false;
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    return a <= 12 && b <= 12 && a !== b;
  },

  updateAmbiguityWarning() {
    const warning = document.getElementById('dateFormatWarning');
    if (!warning) return;
    const anyAmbiguous = this.rawRows.some(r => this.isAmbiguousDate(r._rawDate));
    warning.style.display = anyAmbiguous ? 'block' : 'none';
  },

  detectType(row, rawNum) {
    if (row.type) {
      const t = row.type.toLowerCase().trim();
      if (t === 'income' || t === 'credit') return { type: 'income', error: null };
      if (t === 'expense' || t === 'debit') return { type: 'expense', error: null };
      return { type: 'expense', error: `Unrecognized type "${row.type}"` };
    }
    const credit = parseFloat(String(row.credit || '').replace(/[,₹$€£\s]/g, ''));
    const debit = parseFloat(String(row.debit || '').replace(/[,₹$€£\s]/g, ''));
    if (Number.isFinite(credit) && credit > 0 && !(Number.isFinite(debit) && debit > 0)) {
      return { type: 'income', error: null };
    }
    if (Number.isFinite(debit) && debit > 0 && !(Number.isFinite(credit) && credit > 0)) {
      return { type: 'expense', error: null };
    }
    if (Number.isFinite(rawNum)) {
      if (rawNum < 0) return { type: 'expense', error: null };
      if (rawNum > 0) return { type: 'income', error: null };
    }
    return { type: 'expense', error: null };
  },

  isValidCalendarDate(y, m, d) {
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  },

  // format: 'auto' (day-first when ambiguous — matches most non-US bank
  // exports), 'dmy' (always day/month/year), or 'mdy' (always month/day/
  // year, US-style). ISO (YYYY-MM-DD) and DD-MM-YYYY are unambiguous and
  // ignore the format setting. Returns null for missing or invalid dates.
  parseDate(s, format = this.dateFormat) {
    if (!s || typeof s !== 'string') return null;
    s = s.trim();
    if (!s) return null;
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (iso) {
      const y = parseInt(iso[1], 10), m = parseInt(iso[2], 10), d = parseInt(iso[3], 10);
      return this.isValidCalendarDate(y, m, d) ? s : null;
    }
    const dmyDash = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
    if (dmyDash) {
      const d = parseInt(dmyDash[1], 10), m = parseInt(dmyDash[2], 10), y = parseInt(dmyDash[3], 10);
      return this.isValidCalendarDate(y, m, d)
        ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
        : null;
    }
    const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (slash) {
      const aNum = parseInt(slash[1], 10), bNum = parseInt(slash[2], 10), yNum = parseInt(slash[3], 10);
      let day, month;
      if (aNum > 12)      { day = aNum; month = bNum; }
      else if (bNum > 12) { day = bNum; month = aNum; }
      else if (format === 'mdy') { month = aNum; day = bNum; }
      else                { day = aNum; month = bNum; }
      return this.isValidCalendarDate(yNum, month, day)
        ? `${yNum}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
        : null;
    }
    return null;
  },

  showPreview(rows) {
    const section = document.getElementById('importPreviewSection');
    const preview = document.getElementById('csvPreview');
    const btn     = document.getElementById('importBtn');
    if (section) section.style.display = 'block';
    if (!preview) return;

    const validRows = rows.filter(r => r._valid && !r._excluded);
    const invalidRows = rows.filter(r => !r._valid && !r._excluded);

    preview.innerHTML = `
      <div class="import-summary">
        Found <strong>${validRows.length}</strong> valid transaction${validRows.length === 1 ? '' : 's'} ready to import
        ${invalidRows.length ? ` · <span style="color:var(--expense,#A6402F);font-weight:600">${invalidRows.length} invalid row${invalidRows.length === 1 ? '' : 's'}</span>` : ''}
      </div>
      ${invalidRows.length ? `
        <div style="margin-top:10px;padding:10px 12px;border:1px solid rgba(166,64,47,0.35);border-radius:8px;background:rgba(166,64,47,0.06)">
          <div style="font-size:12px;font-weight:600;color:var(--expense,#A6402F);margin-bottom:6px">
            Rows with errors (fix date or exclude before importing):
          </div>
          <div style="max-height:160px;overflow-y:auto">
            ${invalidRows.map(r => `
              <div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid rgba(166,64,47,0.15);font-size:12px">
                <span style="font-family:monospace;color:var(--text-tertiary)">Row ${r._rowNum}</span>
                <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(r.description)} — <strong>${escapeHtml(r._errors.join('; '))}</strong></span>
                <input type="date" class="csv-fix-date" data-rownum="${r._rowNum}" value="${escapeHtml(r.date || '')}" style="font-size:11px;padding:2px 6px" aria-label="Fix date for row ${r._rowNum}" />
                <button type="button" class="btn-secondary csv-exclude-row" data-rownum="${r._rowNum}" style="font-size:11px;padding:2px 8px">Exclude</button>
              </div>
            `).join('')}
          </div>
        </div>` : ''}
      <div style="max-height:280px;overflow-y:auto;margin-top:10px">
        ${validRows.slice(0, 15).map(r => `
          <div style="display:flex;align-items:center;gap:12px;padding:8px 0;border-bottom:1px solid #EFE8D8">
            <div style="flex:1;min-width:0">
              <div style="font-size:13px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(r.description)}</div>
              <div style="font-size:11px;color:#A79C8C">${escapeHtml(r.category)} · ${escapeHtml(r.date)} · ${escapeHtml(r.type)}</div>
            </div>
            <div style="font-size:13px;font-family:monospace;font-weight:600;color:${r.type==='income'?'#3E6154':'#A6402F'};flex-shrink:0">
              ${r.type==='income'?'+':'-'}${fmt(r.amount)}
            </div>
          </div>`).join('')}
        ${validRows.length > 15 ? `<div style="text-align:center;padding:10px;color:#A79C8C;font-size:12px">...and ${validRows.length-15} more</div>` : ''}
      </div>`;

    preview.querySelectorAll('.csv-fix-date').forEach(inp => {
      inp.addEventListener('change', (e) => {
        const rn = parseInt(e.target.dataset.rownum, 10);
        const target = this.rawRows.find(r => r._rowNum === rn);
        if (target && e.target.value) {
          target._rawDate = e.target.value;
          this.reparseDates();
        }
      });
    });
    preview.querySelectorAll('.csv-exclude-row').forEach(b => {
      b.addEventListener('click', (e) => {
        const rn = parseInt(e.target.dataset.rownum, 10);
        const target = this.rawRows.find(r => r._rowNum === rn);
        if (target) {
          target._excluded = true;
          this.reparseDates();
        }
      });
    });

    if (btn) btn.disabled = validRows.length === 0;
  },

  async importAll() {
    const validRows = (this.parsed || []).filter(r => r._valid && !r._excluded);
    if (!validRows.length) { UI.toast('No valid transactions to import', 'error'); return; }
    const btn = document.getElementById('importBtn');
    if (btn) { btn.textContent = 'Importing...'; btn.disabled = true; }
    try {
      const accEl = document.getElementById('importAccount');
      const payloadRows = validRows.map(r => {
        const item = {
          description: r.description,
          amount: r.amount,
          type: r.type,
          category: r.category,
          date: r.date
        };
        if (r.original_amount !== undefined) item.original_amount = r.original_amount;
        if (r.original_currency) item.original_currency = r.original_currency;
        if (r.base_currency) item.base_currency = r.base_currency;
        if (r.notes) item.notes = r.notes;
        if (r.tags && r.tags.length) item.tags = r.tags;
        return item;
      });
      const result = await API.post('/transactions/import', { transactions: payloadRows, account_id: accEl?.value || null });
      const imported = result.imported || 0;
      const skipped = result.skipped || 0;
      const invalid = result.invalid || 0;
      const parts = [`Imported ${imported}`];
      if (skipped > 0) parts.push(`skipped ${skipped} duplicate${skipped === 1 ? '' : 's'}`);
      if (invalid > 0) parts.push(`rejected ${invalid} invalid`);
      UI.toast(parts.join(', '), invalid > 0 ? 'error' : 'success', (skipped > 0 || invalid > 0) ? 4500 : 2800);

      App.loadAccounts(State.page === 'accounts');
      const remainingInvalid = (this.rawRows || []).filter(r => !r._excluded && !this.parseDate(r._rawDate));
      const serverRejected = Array.isArray(result.rejectedRows) ? result.rejectedRows : [];

      if (serverRejected.length || remainingInvalid.length) {
        const rejectedMapped = serverRejected.map((rej, idx) => ({
          _rowNum: rej.index + 1 || idx + 1,
          description: rej.row?.description || `Rejected row ${idx + 1}`,
          amount: Number(rej.row?.amount) || 0,
          type: rej.row?.type || 'expense',
          category: rej.row?.category || 'Other',
          _rawDate: rej.row?.date || '',
          _baseErrors: [rej.reason || 'Rejected by server'],
          _excluded: false
        }));
        this.rawRows = [...remainingInvalid, ...rejectedMapped];
        this.reparseDates();
        if (btn) { btn.textContent = 'Import All'; }
        return;
      }

      this.parsed = [];
      this.rawRows = [];
      const section = document.getElementById('importPreviewSection');
      const preview = document.getElementById('csvPreview');
      const fi      = document.getElementById('csvFileInput');
      const warning = document.getElementById('dateFormatWarning');
      if (section) section.style.display = 'none';
      if (preview) preview.innerHTML = '';
      if (fi)      fi.value = '';
      if (warning) warning.style.display = 'none';
      if (btn)     { btn.textContent = 'Import All'; btn.disabled = true; }
    } catch(e) {
      UI.toast('Error: ' + e.message, 'error');
      if (btn) { btn.textContent = 'Import All'; btn.disabled = false; }
    }
  }
};
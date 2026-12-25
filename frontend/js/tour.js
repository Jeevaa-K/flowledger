/**
 * FlowLedger Interactive Spotlight Tutorial (CSP-safe, keyboard-accessible).
 * Guides users through every major button and workflow with smooth spotlight
 * transitions, smart viewport positioning, and first-visit persistence.
 */
(function () {
  const STORAGE_KEY = 'fl_tour_done';

  const STEPS = [
    {
      selector: '#quickAdd',
      title: 'Quick Add Transaction',
      description: 'Log any income or expense in seconds. You can also split a single bill across multiple categories or record foreign-currency amounts with automatic FX conversion.',
      tip: 'Use "Split Bill" inside the modal to divide groceries, tax, and tips cleanly.'
    },
    {
      selector: '#btnScanReceipt',
      title: 'Scan Receipt (AI OCR)',
      description: 'Upload or snap a photo of any receipt. FlowLedger extracts the merchant, total amount, category, and date so you can review and save without typing.',
      tip: 'Requires AI Data Sharing to be enabled in Profile settings.'
    },
    {
      selector: '#btnOpenSmsModal',
      title: 'Paste Bank SMS & UPI Alerts',
      description: 'Copy any bank debit/credit SMS or UPI alert (HDFC, SBI, ICICI, GPay, PhonePe) and paste it here to auto-fill the merchant, account, and amount.',
      tip: 'Account numbers are redacted automatically before any external AI call.'
    },
    {
      selector: '#globalSearch',
      title: 'Instant Global Search',
      description: 'Jump straight to any transaction by typing a merchant name, category, tag, or note.',
      tip: 'Shortcut: Press Ctrl + K (or Cmd + K) from anywhere.'
    },
    {
      selector: '#openConverterBtn',
      title: 'Currency & FX Converter',
      description: 'Check live exchange rates and convert amounts across 10 supported currencies (INR, USD, EUR, GBP, AED, CAD, AUD, SGD, JPY, CHF).',
      tip: 'Stale or fallback FX rates are clearly flagged before saving.'
    },
    {
      selector: '#privacyModeBtn',
      title: 'Privacy Mode',
      description: 'Instantly blur all balances, totals, and transaction amounts when working in public or sharing your screen.',
      tip: 'Shortcut: Press Shift + P to toggle Privacy Mode.'
    },
    {
      selector: '.nav-item[data-page="budgets"]',
      sidebar: true,
      title: 'Budgets & Savings Goals',
      description: 'Set monthly spending limits per category with pace alerts, and track dedicated savings goals under Tools → Goals.',
      tip: 'Dashboard cards automatically highlight categories nearing 80%+ of budget.'
    },
    {
      selector: '.nav-item[data-page="recurring"]',
      sidebar: true,
      title: 'Subscriptions & Recurring Bills',
      description: 'Schedule rent, salary, or streaming subscriptions. FlowLedger posts due items automatically in your timezone and lets you quick-log any upcoming bill.',
      tip: 'Duplicate postings are prevented by unique occurrence keys.'
    },
    {
      selector: '.nav-item[data-page="groups"]',
      sidebar: true,
      title: 'Personal Group Split Ledger',
      description: 'Track shared trip or roommate expenses from your account and calculate exact who-owes-whom settlements with zero rounding drift.',
      tip: 'This is a private split ledger managed under your own account.'
    },
    {
      selector: '.nav-item[data-page="reports"]',
      sidebar: true,
      title: 'Financial Audit, CSV & PDF Reports',
      description: 'Generate monthly CFO health scores, category breakdowns, and download formatted PDF statements or full CSV exports.',
      tip: 'You can replay this guide anytime from the ? icon in the top bar.'
    }
  ];

  const Tour = {
    active: false,
    index: 0,
    spotlightEl: null,
    cardEl: null,
    _boundKeyHandler: null,
    _boundResizeHandler: null,

    init() {
      document.getElementById('startTourBtn')?.addEventListener('click', () => this.start(0));
      document.getElementById('avStartTour')?.addEventListener('click', () => {
        document.getElementById('avatarDropdown')?.classList.remove('show');
        this.start(0);
      });

      // Auto-launch once for first-time logged-in users
      const authOverlay = document.getElementById('authOverlay');
      const checkAndLaunch = () => {
        const loggedIn = authOverlay && !authOverlay.classList.contains('show');
        if (loggedIn && !localStorage.getItem(STORAGE_KEY) && !this.active) {
          setTimeout(() => {
            if (!localStorage.getItem(STORAGE_KEY) && !this.active) {
              this.start(0);
            }
          }, 800);
        }
      };

      if (authOverlay) {
        const observer = new MutationObserver(checkAndLaunch);
        observer.observe(authOverlay, { attributes: true, attributeFilter: ['class'] });
        checkAndLaunch();
      }
    },

    start(startIndex = 0) {
      if (this.active) this.stop(false);
      this.active = true;
      this.index = Math.max(0, Math.min(startIndex, STEPS.length - 1));
      this._createElements();
      this._attachGlobalListeners();
      this.renderStep();
    },

    stop(markDone = true) {
      this.active = false;
      if (markDone) {
        try { localStorage.setItem(STORAGE_KEY, '1'); } catch (_) {}
      }
      if (this.spotlightEl) {
        this.spotlightEl.remove();
        this.spotlightEl = null;
      }
      if (this.cardEl) {
        this.cardEl.remove();
        this.cardEl = null;
      }
      this._detachGlobalListeners();
    },

    next() {
      if (this.index < STEPS.length - 1) {
        this.index += 1;
        this.renderStep();
      } else {
        this.stop(true);
      }
    },

    prev() {
      if (this.index > 0) {
        this.index -= 1;
        this.renderStep();
      }
    },

    _createElements() {
      const spot = document.createElement('div');
      spot.className = 'tour-spotlight';
      spot.setAttribute('aria-hidden', 'true');
      document.body.appendChild(spot);
      this.spotlightEl = spot;

      const card = document.createElement('div');
      card.className = 'tour-card entering';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      card.setAttribute('aria-labelledby', 'tourStepTitle');
      card.innerHTML = `
        <div class="tour-card-top">
          <span class="tour-step-pill" id="tourStepPill">Step 1 of ${STEPS.length}</span>
          <button type="button" class="tour-close-btn" id="tourCloseBtn" aria-label="Close tutorial">×</button>
        </div>
        <div class="tour-progress-track"><div class="tour-progress-fill" id="tourProgressFill"></div></div>
        <h3 class="tour-title" id="tourStepTitle"></h3>
        <p class="tour-desc" id="tourStepDesc"></p>
        <div class="tour-tip" id="tourStepTip"></div>
        <div class="tour-actions">
          <button type="button" class="btn-ghost btn-sm" id="tourSkipBtn">Skip</button>
          <div class="tour-nav-btns">
            <button type="button" class="btn-ghost btn-sm" id="tourPrevBtn">Back</button>
            <button type="button" class="btn-primary btn-sm" id="tourNextBtn">Next →</button>
          </div>
        </div>
      `;
      document.body.appendChild(card);
      this.cardEl = card;

      card.querySelector('#tourCloseBtn').addEventListener('click', () => this.stop(true));
      card.querySelector('#tourSkipBtn').addEventListener('click', () => this.stop(true));
      card.querySelector('#tourPrevBtn').addEventListener('click', () => this.prev());
      card.querySelector('#tourNextBtn').addEventListener('click', () => this.next());
    },

    _attachGlobalListeners() {
      this._boundKeyHandler = (e) => {
        if (!this.active) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          this.stop(true);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          this.next();
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          this.prev();
        }
      };
      this._boundResizeHandler = () => {
        if (this.active) this._positionElements(STEPS[this.index]);
      };
      document.addEventListener('keydown', this._boundKeyHandler);
      window.addEventListener('resize', this._boundResizeHandler);
    },

    _detachGlobalListeners() {
      if (this._boundKeyHandler) {
        document.removeEventListener('keydown', this._boundKeyHandler);
        this._boundKeyHandler = null;
      }
      if (this._boundResizeHandler) {
        window.removeEventListener('resize', this._boundResizeHandler);
        this._boundResizeHandler = null;
      }
    },

    renderStep() {
      if (!this.active || !this.cardEl || !this.spotlightEl) return;
      const step = STEPS[this.index];

      // Ensure dashboard is active for dashboard-specific steps
      if (!step.sidebar) {
        const dashBtn = document.querySelector('.nav-item[data-page="dashboard"]');
        if (dashBtn && !dashBtn.classList.contains('active')) dashBtn.click();
      } else if (window.innerWidth <= 900) {
        document.getElementById('sidebar')?.classList.add('open');
      }

      const target = document.querySelector(step.selector);
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      }

      const pct = Math.round(((this.index + 1) / STEPS.length) * 100);
      this.cardEl.querySelector('#tourStepPill').textContent = `Step ${this.index + 1} of ${STEPS.length}`;
      this.cardEl.querySelector('#tourProgressFill').style.width = `${pct}%`;
      this.cardEl.querySelector('#tourStepTitle').textContent = step.title;
      this.cardEl.querySelector('#tourStepDesc').textContent = step.description;

      const tipEl = this.cardEl.querySelector('#tourStepTip');
      if (step.tip) {
        tipEl.style.display = 'flex';
        tipEl.textContent = `Tip: ${step.tip}`;
      } else {
        tipEl.style.display = 'none';
      }

      const prevBtn = this.cardEl.querySelector('#tourPrevBtn');
      const nextBtn = this.cardEl.querySelector('#tourNextBtn');
      prevBtn.disabled = this.index === 0;
      prevBtn.style.opacity = this.index === 0 ? '0.45' : '1';
      nextBtn.textContent = this.index === STEPS.length - 1 ? 'Finish ✓' : 'Next →';

      this.cardEl.classList.add('entering');
      requestAnimationFrame(() => {
        this._positionElements(step);
        this.cardEl?.classList.remove('entering');
      });
    },

    _positionElements(step) {
      if (!this.spotlightEl || !this.cardEl) return;
      const target = document.querySelector(step.selector);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const cardRect = this.cardEl.getBoundingClientRect();
      const cardW = cardRect.width || 340;
      const cardH = cardRect.height || 230;
      const pad = 6;

      if (!target || target.offsetParent === null) {
        // Fallback centered card if target is hidden on current viewport
        this.spotlightEl.style.opacity = '0';
        this.cardEl.style.left = `${Math.max(12, (vw - cardW) / 2)}px`;
        this.cardEl.style.top = `${Math.max(12, (vh - cardH) / 2)}px`;
        return;
      }

      const rect = target.getBoundingClientRect();
      this.spotlightEl.style.opacity = '1';
      this.spotlightEl.style.top = `${Math.max(4, rect.top - pad)}px`;
      this.spotlightEl.style.left = `${Math.max(4, rect.left - pad)}px`;
      this.spotlightEl.style.width = `${rect.width + pad * 2}px`;
      this.spotlightEl.style.height = `${rect.height + pad * 2}px`;

      // Prefer placing below target; flip above or to the right if needed
      let top = rect.bottom + 14;
      let left = rect.left;

      if (step.sidebar && rect.right + cardW + 24 < vw) {
        left = rect.right + 16;
        top = Math.min(Math.max(12, rect.top - 12), vh - cardH - 12);
      } else {
        if (top + cardH > vh - 12) {
          top = Math.max(12, rect.top - cardH - 14);
        }
        left = Math.min(Math.max(12, left), vw - cardW - 12);
      }

      this.cardEl.style.top = `${Math.round(top)}px`;
      this.cardEl.style.left = `${Math.round(left)}px`;
    }
  };

  window.FlowLedgerTour = Tour;
  document.addEventListener('DOMContentLoaded', () => Tour.init());
})();

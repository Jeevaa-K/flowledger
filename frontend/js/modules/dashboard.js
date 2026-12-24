import { State, getUserDateParts } from './state.js';

export const DashboardModule = {
  _dashReqSeq: 0,
  _burnReqSeq: 0,
  _cfReqSeq: 0,

  async loadDashboard() {
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const reqMonth = State.month;
    const reqYear = State.year;
    const reqSeq = ++this._dashReqSeq;

    const ml = document.getElementById('monthLabel');
    const cl = document.getElementById('currentMonthLabel');
    if (ml) ml.textContent = months[reqMonth - 1];
    if (cl) cl.textContent = `${months[reqMonth - 1]} ${reqYear}`;

    const kpiIds = ['kpiBalance', 'kpiIncome', 'kpiExpense', 'kpiSavings'];
    kpiIds.forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.classList.add('is-loading');
        el.setAttribute('aria-busy', 'true');
      }
    });

    const userNow = getUserDateParts();
    const isCurrentMonth = reqMonth === userNow.month && reqYear === userNow.year;
    const [summaryRes, txnsRes, budgetsRes] = await Promise.allSettled([
      API.get(`/summary?month=${reqMonth}&year=${reqYear}`),
      API.get('/transactions?limit=6&sort=created_desc'),
      isCurrentMonth ? API.get('/budgets') : Promise.resolve([])
    ]);

    if (reqSeq !== this._dashReqSeq || reqMonth !== State.month || reqYear !== State.year) return;

    kpiIds.forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.classList.remove('is-loading');
        el.removeAttribute('aria-busy');
      }
    });

    const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    const summary = summaryRes.status === 'fulfilled' ? summaryRes.value : null;
    const txns = txnsRes.status === 'fulfilled' ? txnsRes.value : null;
    const budgets = budgetsRes.status === 'fulfilled' ? budgetsRes.value : [];

    if (summary) {
      State.summary = summary;
      setText('kpiBalance', fmt(summary.balance));
      const balEl = document.getElementById('kpiBalance');
      if (balEl) balEl.classList.toggle('negative', summary.balance < 0);
      setText('kpiIncome', fmt(summary.income));
      setText('kpiExpense', fmt(summary.expense));
      setText('kpiSavings', summary.savingsRate + '%');

      const sr = parseFloat(summary.savingsRate);
      setText('savingsStatus', sr >= 30 ? 'Excellent!' : sr >= 15 ? 'Good job!' : sr > 0 ? 'Keep improving' : 'No savings yet');

      const badge = document.getElementById('balanceBadge');
      if (badge) { badge.textContent = summary.savingsRate + '% saved'; badge.className = sr >= 0 ? 'kpi-badge' : 'kpi-badge neg'; }

      UI.updateSidebar(summary.income, summary.expense, summary.balance);
      this.updateAIStats(summary);
      Charts.renderDoughnut(summary.byCategory);
      Charts.renderBar(summary.monthlyTrend);

      // Forecast (explicitly hide & clear when forecastExpense <= 0)
      const fb = document.getElementById('forecastBanner');
      const fa = document.getElementById('forecastBannerAmt');
      const fb2 = document.getElementById('forecastBadge');
      const fa2 = document.getElementById('forecastAmt');
      if (summary.forecastExpense > 0) {
        if (fb) fb.style.display = 'flex';
        if (fa) fa.textContent = fmt(summary.forecastExpense);
        if (fb2) fb2.style.display = 'block';
        if (fa2) fa2.textContent = fmt(summary.forecastExpense);
      } else {
        if (fb) fb.style.display = 'none';
        if (fa) fa.textContent = '';
        if (fb2) fb2.style.display = 'none';
        if (fa2) fa2.textContent = '';
      }

      UI.renderTopCats(summary.byCategory || []);

      const inCount = summary.incomeCount !== undefined
        ? summary.incomeCount
        : (txns ? txns.filter(t => t.type === 'income').length : 0);
      const exCount = summary.expenseCount !== undefined
        ? summary.expenseCount
        : (txns ? txns.filter(t => t.type === 'expense').length : 0);
      setText('incomeCount', `${inCount} transaction${inCount !== 1 ? 's' : ''}`);
      setText('expenseCount', `${exCount} transaction${exCount !== 1 ? 's' : ''}`);

      this.updateHealthScore(summary, budgets, State.accounts);
    } else {
      console.error('Dashboard summary error:', summaryRes.reason);
      setText('kpiBalance', '—');
      const balEl = document.getElementById('kpiBalance');
      if (balEl) balEl.classList.remove('negative');
      setText('kpiIncome', '—');
      setText('kpiExpense', '—');
      setText('kpiSavings', '—');
      setText('savingsStatus', 'Unavailable');
      const badge = document.getElementById('balanceBadge');
      if (badge) { badge.textContent = 'Unavailable'; badge.className = 'kpi-badge'; }
      setText('incomeCount', 'Unavailable');
      setText('expenseCount', 'Unavailable');
      const fb = document.getElementById('forecastBanner');
      const fa = document.getElementById('forecastBannerAmt');
      const fb2 = document.getElementById('forecastBadge');
      const fa2 = document.getElementById('forecastAmt');
      if (fb) fb.style.display = 'none';
      if (fa) fa.textContent = '';
      if (fb2) fb2.style.display = 'none';
      if (fa2) fa2.textContent = '';
      UI.toast('Could not load monthly summary', 'error');
    }

    if (txns) {
      State.transactions = txns;
      UI.renderTxnList(txns, 'recentTxns', 6, false);
    } else {
      console.error('Dashboard recent transactions error:', txnsRes.reason);
      const recentEl = document.getElementById('recentTxns');
      if (recentEl) recentEl.innerHTML = '<div class="empty-state">Could not load recent transactions</div>';
    }

    if (budgetsRes.status === 'fulfilled') {
      this.renderBudgetAlert(budgets);
    } else {
      console.warn('Dashboard budgets error:', budgetsRes.reason);
    }

    this.loadBurnRate(reqMonth, reqYear);
    this.loadCashflowForecast();
  },

  updateAIStats(summary) {
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    set('aiStatInc', fmt(summary.income || 0));
    set('aiStatExp', fmt(summary.expense || 0));
    set('aiStatSav', fmt((summary.income || 0) - (summary.expense || 0)));
  },

  renderBudgetAlert(budgets) {
    const period = `${State.year}-${String(State.month).padStart(2, '0')}`;
    const over = (budgets || []).filter(b => b.percent > 100);
    const atLimit = (budgets || []).filter(b => b.percent === 100);
    const nearing = (budgets || []).filter(b => b.percent >= 80 && b.percent < 100);
    const items = [
      ...over.map(b => ({
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>', level: '',
        key: `budget_${b.id || b.category}_${period}_over`,
        title: `Over budget: ${b.category}`,
        sub: `Spent ${fmt(b.spent)} of ${fmt(b.monthly_limit)} limit (${b.percent}%)`
      })),
      ...atLimit.map(b => ({
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>', level: 'warn',
        key: `budget_${b.id || b.category}_${period}_limit`,
        title: `At budget limit: ${b.category}`,
        sub: `Spent ${fmt(b.spent)} of ${fmt(b.monthly_limit)} limit (100%)`
      })),
      ...nearing.map(b => ({
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>', level: 'warn',
        key: `budget_${b.id || b.category}_${period}_warn`,
        title: `Approaching limit: ${b.category}`,
        sub: `Spent ${fmt(b.spent)} of ${fmt(b.monthly_limit)} limit (${b.percent}%)`
      }))
    ];
    if (typeof Notifications !== 'undefined' && Notifications.setBudgetAlerts) {
      Notifications.setBudgetAlerts(items);
    }
  },

  async updateNavCount() {
    try {
      const { total } = await API.getWithCount('/transactions?limit=1&page=1');
      const el = document.getElementById('txn-count');
      if (el) el.textContent = total;
    } catch { }
  },

  async getQuickTip() {
    const btn = document.getElementById('getTipBtn');
    const tip = document.getElementById('aiTip');
    if (!tip || !btn) return;
    btn.textContent = 'Loading...'; btn.disabled = true;
    try {
      const { reply } = await API.post('/ai/chat', { message: 'Give me one quick financial tip based on my current spending. 2 sentences max.' });
      tip.textContent = reply;
    } catch {
      tip.textContent = 'Connect AI to get personalized insights!';
    } finally { btn.textContent = 'Get Insight'; btn.disabled = false; }
  },

  updateHealthScore(summary, budgets, accounts) {
    const card = document.getElementById('healthScoreCard');
    if (!card) return;

    const income = summary.income || 0;
    const expense = summary.expense || 0;
    const savingsRate = income > 0 ? ((income - expense) / income) * 100 : 0;

    let savingsScore = 0;
    if (savingsRate >= 30) savingsScore = 40;
    else if (savingsRate >= 20) savingsScore = 32 + Math.round(((savingsRate - 20) / 10) * 8);
    else if (savingsRate >= 10) savingsScore = 20 + Math.round(((savingsRate - 10) / 10) * 12);
    else if (savingsRate > 0) savingsScore = Math.max(5, Math.round((savingsRate / 10) * 20));

    let budgetScore = 20;
    let budgetRatioText = 'No budgets defined (setup budgets for +10 pts)';
    if (budgets && budgets.length > 0) {
      const underCount = budgets.filter(b => (b.percent || 0) <= 100).length;
      const overCount = budgets.length - underCount;
      const ratio = underCount / budgets.length;
      budgetScore = Math.round(ratio * 30);
      budgetRatioText = overCount > 0
        ? `${underCount}/${budgets.length} budgets on track (${overCount} over limit)`
        : `All ${budgets.length} active category budgets on track!`;
    }

    let totalLiquidity = 0;
    const activeAccounts = (accounts || []).filter(a => !a.archived);
    if (activeAccounts.length > 0) {
      totalLiquidity = activeAccounts.reduce((acc, a) => {
        const bal = a.base_balance !== undefined && a.base_balance !== null ? a.base_balance : a.balance;
        return acc + (parseFloat(bal) || 0);
      }, 0);
    } else {
      totalLiquidity = Math.max(0, summary.balance || 0);
    }

    let cushionScore = 0;
    let cushionMonths = null;
    if (expense > 0) {
      cushionMonths = totalLiquidity / expense;
      if (cushionMonths >= 3) cushionScore = 30;
      else if (cushionMonths >= 1) cushionScore = 15 + Math.round(((cushionMonths - 1) / 2) * 15);
      else if (cushionMonths > 0) cushionScore = Math.max(5, Math.round(cushionMonths * 15));
    } else {
      cushionScore = totalLiquidity > 0 ? 30 : 0;
      cushionMonths = null;
    }

    const totalScore = Math.min(100, Math.max(0, savingsScore + budgetScore + cushionScore));

    let grade = '';
    let badgeClass = '';
    let gaugeColor = '#6366F1';
    let tipText = '';

    if (totalScore >= 85) {
      grade = 'Excellent'; badgeClass = 'status-excellent'; gaugeColor = '#10B981';
      tipText = `Outstanding financial posture! You're saving ${savingsRate.toFixed(0)}% of income with healthy liquid runway. Consider investing surplus funds into your long-term goals.`;
    } else if (totalScore >= 70) {
      grade = 'Healthy'; badgeClass = 'status-healthy'; gaugeColor = '#06B6D4';
      tipText = savingsScore < 25
        ? `Good overall health! Boosting your monthly savings rate closer to 20% would push your score past 85.`
        : `Strong financial discipline! Review categories nearing budget limits to keep expenses balanced.`;
    } else if (totalScore >= 50) {
      grade = 'Fair'; badgeClass = 'status-fair'; gaugeColor = '#F59E0B';
      tipText = budgetScore < 20
        ? `Some category budgets have exceeded limits. Consider setting stricter limits or trimming discretionary spend.`
        : `Your liquid reserves are currently below recommended 2 months of expenses. Focus on building an emergency cushion.`;
    } else {
      grade = 'Needs Attention'; badgeClass = 'status-needs-attention'; gaugeColor = '#EF4444';
      tipText = savingsRate <= 0
        ? `Expenses are currently outpacing your income this month. Check your high-burn categories to halt cash drain.`
        : `Take immediate steps to curb non-essential purchases and build at least 1 month of emergency reserve.`;
    }

    const badgeEl = document.getElementById('healthScoreBadge');
    if (badgeEl) {
      badgeEl.textContent = `${grade} (${totalScore}/100)`;
      badgeEl.className = `health-score-badge ${badgeClass}`;
    }

    const valEl = document.getElementById('healthScoreVal');
    if (valEl) valEl.textContent = totalScore;

    const gradeLabel = document.getElementById('healthGradeLabel');
    if (gradeLabel) gradeLabel.textContent = grade;

    const gaugeBar = document.getElementById('healthGaugeBar');
    if (gaugeBar) {
      const circ = 339.29;
      const offset = circ - (circ * (totalScore / 100));
      gaugeBar.style.strokeDasharray = `${circ}`;
      gaugeBar.style.strokeDashoffset = `${offset}`;
      gaugeBar.style.stroke = gaugeColor;
    }

    const setHtml = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
    const setStyle = (id, prop, val) => { const el = document.getElementById(id); if (el) el.style[prop] = val; };

    setHtml('healthMetricSavings', `${savingsScore} <span style="font-size:11px;color:var(--text-tertiary)">/ 40 pts</span>`);
    setStyle('healthBarSavings', 'width', `${(savingsScore / 40) * 100}%`);
    setHtml('healthDescSavings', `Savings Rate: <strong>${savingsRate.toFixed(1)}%</strong> of income`);

    setHtml('healthMetricBudget', `${budgetScore} <span style="font-size:11px;color:var(--text-tertiary)">/ 30 pts</span>`);
    setStyle('healthBarBudget', 'width', `${(budgetScore / 30) * 100}%`);
    setHtml('healthDescBudget', budgetRatioText);

    setHtml('healthMetricCushion', `${cushionScore} <span style="font-size:11px;color:var(--text-tertiary)">/ 30 pts</span>`);
    setStyle('healthBarCushion', 'width', `${(cushionScore / 30) * 100}%`);
    setHtml('healthDescCushion', cushionMonths !== null
      ? `Emergency Runway: <strong>${cushionMonths.toFixed(1)} months</strong> (${fmt(totalLiquidity)} liquid)`
      : `Emergency Runway: <strong>Unavailable</strong> (no expenses recorded · ${fmt(totalLiquidity)} liquid)`);

    setHtml('healthScoreTip', tipText);
  },

  async loadBurnRate(reqMonth = State.month, reqYear = State.year) {
    const reqSeq = ++this._burnReqSeq;
    try {
      const data = await API.get(`/burnrate?month=${reqMonth}&year=${reqYear}`);
      if (reqSeq !== this._burnReqSeq || reqMonth !== State.month || reqYear !== State.year) return;
      const card = document.getElementById('burnRateCard');
      if (!card) return;
      card.style.display = '';

      const { income, expense, dailyRate, projectedExpense, projectedSavings,
        daysLeft, safeDaily, pace, isCurrentMonth } = data;

      const badge = document.getElementById('burnPaceBadge');
      const gauge = document.getElementById('burnGaugeFill');
      const paceVal = document.getElementById('burnPaceVal');
      const sub = document.getElementById('burnSubtext');
      const proj = document.getElementById('burnProjected');
      const safe = document.getElementById('burnSafePace');
      const daily = document.getElementById('burnDailyRate');
      const days = document.getElementById('burnDaysLeft');

      if (daily) daily.textContent = fmt(dailyRate) + '/day';
      if (days) days.textContent = isCurrentMonth ? `${daysLeft} days left` : 'Past month';
      if (proj) proj.textContent = fmt(projectedExpense);
      if (safe) safe.textContent = income > 0 ? fmt(safeDaily) + '/day' : 'N/A';

      if (pace === 'ok') {
        if (badge) { badge.textContent = 'On Track'; badge.className = 'burn-pace-badge pace-ok'; }
        if (gauge) { gauge.style.width = '35%'; gauge.style.background = 'var(--accent-teal)'; }
        if (paceVal) paceVal.textContent = 'Pace: Safe';
        if (sub) sub.textContent = projectedSavings >= 0
          ? `Projected surplus of ${fmt(projectedSavings)} if current burn rate continues.`
          : 'Spending within bounds.';
        if (typeof Notifications !== 'undefined' && Notifications.setBurnRateAlert) {
          Notifications.setBurnRateAlert([]);
        }
        State.burnAlert = '';
      } else if (pace === 'warning') {
        if (badge) { badge.textContent = 'Accelerating'; badge.className = 'burn-pace-badge pace-warning'; }
        if (gauge) { gauge.style.width = '70%'; gauge.style.background = 'var(--accent-coral)'; }
        if (paceVal) paceVal.textContent = 'Pace: Moderate';
        if (sub) sub.textContent = `Burn rate is high. Safe limit is ${fmt(safeDaily)}/day to keep savings positive.`;
        if (typeof Notifications !== 'undefined' && Notifications.setBurnRateAlert) {
          Notifications.setBurnRateAlert([]);
        }
        State.burnAlert = '';
      } else {
        if (badge) { badge.textContent = 'Over Pace'; badge.className = 'burn-pace-badge pace-danger'; }
        if (gauge) { gauge.style.width = '100%'; gauge.style.background = 'var(--text-danger)'; }
        if (paceVal) paceVal.textContent = 'Pace: Over budget';
        const deficit = Math.abs(projectedSavings);
        const msg = `Burn rate alert: projected to overspend by ${fmt(deficit)} this month at current daily pace of ${fmt(dailyRate)}.`;
        if (sub) sub.textContent = msg;

        const period = `${reqYear}-${String(reqMonth).padStart(2, '0')}`;
        const alertKey = `burn_${period}`;
        const existing = (State.burnAlert || '');
        if (existing !== `${alertKey}:${msg}`) {
          if (typeof Notifications !== 'undefined' && Notifications.setBurnRateAlert) {
            Notifications.setBurnRateAlert([{
              icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>',
              level: 'danger',
              key: alertKey,
              title: 'High Burn Rate',
              sub: msg
            }]);
          }
          State.burnAlert = `${alertKey}:${msg}`;
        }
      }
    } catch (e) {
      console.warn('Could not load burn rate:', e);
    }
  },

  bindCashflowRadar() {
    const toggle = document.getElementById('cashflowDaysToggle');
    if (toggle) {
      toggle.addEventListener('click', (e) => {
        const btn = e.target.closest('.pill-btn');
        if (!btn || !btn.dataset.days) return;
        const days = parseInt(btn.dataset.days);
        if (days === State.cashflowDays) return;
        toggle.querySelectorAll('.pill-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        State.cashflowDays = days;
        const horizon = document.getElementById('cfHorizonLabel');
        if (horizon) horizon.textContent = `${days} Days`;
        this.loadCashflowForecast();
      });
    }

    const accSelect = document.getElementById('cashflowAccountSelect');
    if (accSelect) {
      accSelect.addEventListener('change', (e) => {
        const val = e.target.value;
        State.cashflowAccountId = val ? parseInt(val) : null;
        this.loadCashflowForecast();
      });
    }
  },

  async loadCashflowForecast() {
    const card = document.getElementById('cashflowRadarCard');
    if (!card) return;
    const reqSeq = ++this._cfReqSeq;
    const days = State.cashflowDays || 30;
    const accountId = State.cashflowAccountId || null;
    try {
      const data = await API.getCashflowForecast(days, accountId);
      if (reqSeq !== this._cfReqSeq || days !== (State.cashflowDays || 30) || accountId !== (State.cashflowAccountId || null)) {
        return;
      }
      if (!data) return;
      State.cashflowData = data;

      const accSelect = document.getElementById('cashflowAccountSelect');
      if (accSelect && data.accounts) {
        const options = ['<option value="">All Accounts (Net Liquid)</option>'];
        for (const acc of data.accounts) {
          const selected = String(acc.id) === String(accountId) ? 'selected' : '';
          options.push(`<option value="${acc.id}" ${selected}>${escapeHtml(acc.name)} (${escapeHtml(acc.type)})</option>`);
        }
        accSelect.innerHTML = options.join('');
      }

      const curBal = data.current_balance !== undefined ? data.current_balance : (data.currentBalance || 0);
      const projBal = data.projected_balance !== undefined ? data.projected_balance : (data.timeline && data.timeline.length ? data.timeline[data.timeline.length - 1].balance : 0);
      const netVal = data.net_change !== undefined ? data.net_change : (projBal - curBal);
      const lowestBal = data.lowest_point ? (typeof data.lowest_point === 'object' ? data.lowest_point.balance : data.lowest_point) : curBal;

      const balEl = document.getElementById('cfCurrentBalance');
      const projEl = document.getElementById('cfProjectedBalance');
      const netSub = document.getElementById('cfNetChangeSub');
      const lowValEl = document.getElementById('cfLowestVal');
      const lowDateEl = document.getElementById('cfLowestDate');
      const schedEl = document.getElementById('cfScheduledFlow');
      const burnEl = document.getElementById('cfBurnEstimate');
      const statusBadge = document.getElementById('cashflowStatusBadge');
      const insightBanner = document.getElementById('cashflowInsightBanner');
      const insightText = document.getElementById('cfInsightText');

      if (balEl) balEl.textContent = fmt(curBal);
      if (projEl) {
        projEl.textContent = fmt(projBal);
        projEl.classList.toggle('negative', projBal < 0);
      }
      if (netSub) {
        const sign = netVal >= 0 ? '+' : '';
        netSub.textContent = `${sign}${fmt(netVal)} net change`;
        netSub.style.color = netVal >= 0 ? 'var(--income)' : 'var(--expense)';
      }
      if (lowValEl) {
        lowValEl.textContent = fmt(lowestBal);
        lowValEl.classList.toggle('negative', lowestBal < 0);
      }
      if (lowDateEl) {
        if (data.lowest_point && data.lowest_point.date) {
          lowDateEl.textContent = lowestBal < 0 ? `Overdraft on ${data.lowest_point.date}` : `Lowest on ${data.lowest_point.date}`;
        } else {
          lowDateEl.textContent = 'Safe margin';
        }
      }
      if (schedEl) {
        const inc = data.total_scheduled_income || 0;
        const exp = data.total_scheduled_expense || 0;
        schedEl.textContent = `↑ ${fmt(inc)} / ↓ ${fmt(exp)}`;
      }
      if (burnEl) {
        const burn = data.daily_discretionary_burn || 0;
        burnEl.textContent = `Est. burn ${fmt(burn)}/day`;
      }
      if (statusBadge) {
        const st = data.status || 'safe';
        statusBadge.className = `cashflow-status-badge ${st}`;
        statusBadge.textContent = data.status_title || (st === 'danger' ? 'Overdraft Warning' : st === 'warning' ? 'Tight Margin' : 'Healthy Runway');
      }
      if (insightBanner) {
        insightBanner.className = `cashflow-insight-banner ${data.status === 'danger' ? 'danger' : data.status === 'warning' ? 'warning' : ''}`;
      }
      if (insightText && data.insight) {
        insightText.textContent = data.insight;
      }

      // Scheduled Events Strip
      const eventsContainer = document.getElementById('cashflowEventsContainer');
      const eventsStrip = document.getElementById('cfEventsStrip');
      if (eventsContainer && eventsStrip) {
        if (data.upcoming_events && data.upcoming_events.length > 0) {
          eventsContainer.style.display = 'block';
          eventsStrip.innerHTML = data.upcoming_events.map(ev => {
            const isInc = ev.type === 'income';
            return `<div class="cf-event-chip ${isInc ? 'income' : 'expense'}">` +
              `<span class="chip-dot"></span>` +
              `<span class="chip-name">${escapeHtml(ev.description || ev.category)}</span>` +
              `<span class="chip-amt">${isInc ? '+' : '-'}${fmt(ev.amount)}</span>` +
              `<span class="chip-date">${ev.date}</span>` +
            `</div>`;
          }).join('');
        } else {
          eventsContainer.style.display = 'none';
        }
      }

      // Overdraft Notification Alert
      const isOverdraft = data.status === 'danger' || Boolean(data.first_overdraft_date);
      if (isOverdraft) {
        const notifId = `overdraft-${data.first_overdraft_date || 'risk'}-${Math.round(lowestBal)}`;
        if (State.lastOverdraftAlert !== notifId) {
          if (typeof Notifications !== 'undefined' && Notifications.setCashflowAlert) {
            Notifications.setCashflowAlert([{
              icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
              level: 'danger',
              title: `Overdraft Warning`,
              sub: data.insight || 'Projected cash flow dips into negative balance.'
            }]);
          }
          State.lastOverdraftAlert = notifId;
        }
      } else {
        if (typeof Notifications !== 'undefined' && Notifications.setCashflowAlert) {
          Notifications.setCashflowAlert([]);
        }
      }

      if (typeof Charts !== 'undefined' && Charts.renderCashflowForecast) {
        Charts.renderCashflowForecast(data);
      }
    } catch (e) {
      console.warn('Could not load cashflow forecast:', e);
    }
  }
};

export default DashboardModule;

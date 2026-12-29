(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const CHART_W = 680;
  const CHART_H = 360;
  const PLOT = { left: 56, top: 28, width: 608, height: 290 };

  const state = {
    overview: null,
    dataset: 'moligod',
    periodMode: '30',
    start: null,
    end: null,
    sort: 'net_rate',
    taxEnabled: true,
    taxRate: 13,
    q: '',
    caliber: '',
    grade: '',
    selectedId: null,
    data: null,
    series: null,
    strategy: new Map(),
    activeIndex: null,
    chartPinned: false,
    chartMeta: null,
    loadingSeq: 0,
    seriesSeq: 0,
    overviewLoading: false,
    lastFocus: null,
    openModalId: null,
  };

  let searchTimer = null;
  let isComposing = false;
  let resizeTimer = null;

  // ── 格式化与工具 ─────────────────────────────────────────
  const nfCache = new Map();
  function formatter(decimals) {
    if (!nfCache.has(decimals)) {
      nfCache.set(decimals, new Intl.NumberFormat('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }));
    }
    return nfCache.get(decimals);
  }
  function fmtNum(value, decimals = 2) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return formatter(decimals).format(n);
  }
  function fmtInt(value) { return fmtNum(value, 0); }
  function fmtSigned(value, decimals = 2) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return `${n > 0 ? '+' : ''}${fmtNum(n, decimals)}`;
  }
  function fmtPct(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return `${fmtNum(n, 2)}%`;
  }
  function fmtRawPrice(value) {
    if (value === null || value === undefined) return '—';
    return Number.isInteger(value) ? fmtInt(value) : fmtNum(value, 2);
  }
  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  const escAttr = esc;

  const bjFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  function fmtBeijing(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const parts = {};
    for (const p of bjFormatter.formatToParts(d)) parts[p.type] = p.value;
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  }

  function parseDateUtc(dateStr) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return null;
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return dt;
  }
  function isValidDateStr(s) { return parseDateUtc(s) !== null; }
  function addDays(dateStr, delta) {
    const dt = parseDateUtc(dateStr);
    if (!dt) return dateStr;
    dt.setUTCDate(dt.getUTCDate() + delta);
    return dt.toISOString().slice(0, 10);
  }
  function diffDays(start, end) {
    const a = parseDateUtc(start); const b = parseDateUtc(end);
    if (!a || !b) return NaN;
    return Math.round((b.getTime() - a.getTime()) / 86400000);
  }
  function shortDate(dateStr) { return dateStr ? String(dateStr).slice(5) : '—'; }

  async function api(path, options = {}) {
    let res;
    try {
      res = await fetch(path, options);
    } catch (err) {
      throw new Error('无法连接本地服务，请确认网站进程正在运行');
    }
    const type = res.headers.get('content-type') || '';
    let payload = null;
    if (type.includes('json')) {
      try { payload = await res.json(); } catch { payload = null; }
    }
    if (!res.ok) {
      const err = new Error((payload && payload.error && payload.error.message) || `请求失败（HTTP ${res.status}）`);
      err.status = res.status;
      err.code = payload && payload.error && payload.error.code;
      err.details = payload && payload.error && payload.error.details;
      throw err;
    }
    return payload;
  }

  function showToast(message, type = 'info') {
    const stack = $('#toast-stack');
    if (!stack) return;
    while (stack.children.length >= 4) stack.firstElementChild.remove();
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.classList.add('is-leaving');
      setTimeout(() => el.remove(), 240);
    }, type === 'error' ? 5600 : 3800);
  }

  function datasetByKey(key) {
    return state.overview ? state.overview.datasets.find((d) => d.key === key) : null;
  }

  // ── 状态与加载 ───────────────────────────────────────────
  function setRangeFromPreset(preset) {
    const ds = datasetByKey(state.dataset) || {};
    const end = ds.default_end || state.overview.today_beijing;
    state.periodMode = String(preset);
    state.end = end;
    state.start = addDays(end, -(Number(preset) - 1));
  }

  function buildQueryParams(includeSort = true) {
    const p = new URLSearchParams();
    p.set('dataset', state.dataset);
    if (state.start) p.set('start', state.start);
    if (state.end) p.set('end', state.end);
    if (includeSort) {
      p.set('sort', state.sort);
      p.set('tax', state.taxEnabled ? String(state.taxRate) : '0');
    }
    if (state.q) p.set('q', state.q);
    if (state.caliber) p.set('caliber', state.caliber);
    if (state.grade !== '') p.set('grade', state.grade);
    return p;
  }

  function syncUrl() {
    try {
      const p = new URLSearchParams();
      const def = state.overview ? state.overview.default_dataset : 'moligod';
      if (state.dataset !== def) p.set('dataset', state.dataset);
      if (state.periodMode !== '30') p.set('range', state.periodMode);
      if (state.periodMode === 'custom') { p.set('start', state.start); p.set('end', state.end); }
      const defaultSort = state.taxEnabled ? 'net_rate' : 'rate';
      if (state.sort !== defaultSort) p.set('sort', state.sort);
      if (!state.taxEnabled) p.set('tax', '0');
      else if (state.taxRate !== 13) p.set('tax', String(state.taxRate));
      if (state.q) p.set('q', state.q);
      if (state.caliber) p.set('caliber', state.caliber);
      if (state.grade !== '') p.set('grade', state.grade);
      if (state.selectedId) p.set('item', state.selectedId);
      const strategyParams = new URLSearchParams();
      if (p.has('tax')) strategyParams.set('tax', p.get('tax'));
      if (state.selectedId) strategyParams.set('item', state.selectedId);
      $('#strategy-tab').href = '/strategy' + (strategyParams.size ? '?' + strategyParams : '');
      const qs = p.toString();
      history.replaceState(null, '', qs ? `${location.pathname}?${qs}` : location.pathname);
    } catch {
      // 某些内嵌预览环境可能限制 history，可忽略
    }
  }

  let lastStrategyKey = '';
  async function refreshChartStrategy() {
    const tax = state.taxEnabled ? state.taxRate : 0;
    const key = [tax, datasetByKey('moligod')?.last_updated, state.overview?.market?.revision,
      state.overview?.beijing_time?.slice(0, 16)].join('/');
    if (lastStrategyKey === key) return;
    lastStrategyKey = key;
    try {
      const board = await api('/api/strategy?tax=' + tax);
      if (key !== lastStrategyKey) return;
      const prev = state.strategy.get(state.selectedId);
      state.strategy = new Map(board.items.map(row => [row.id, row]));
      const current = state.strategy.get(state.selectedId);
      if (state.series && state.data?.tax?.percent === tax && (!prev ||
        prev.rank !== current?.rank || prev.flags.join() !== current?.flags.join())) renderChart();
    } catch {
      if (key === lastStrategyKey) lastStrategyKey = '';
    }
  }

  async function loadLeaderboard({ initial = false, keepSelection = true } = {}) {
    refreshChartStrategy();
    const seq = ++state.loadingSeq;
    const workspace = $('#workspace');
    if (!initial) workspace.classList.add('is-loading');
    try {
      const data = await api(`/api/leaderboard?${buildQueryParams().toString()}`);
      if (seq !== state.loadingSeq) return false;

      // 若 URL 带入的筛选值不在当前数据源中，清掉后重新请求一次
      let needRefetch = false;
      if (state.caliber && !data.facets.calibers.includes(state.caliber)) { state.caliber = ''; needRefetch = true; }
      if (state.grade !== '' && !data.facets.grades.includes(Number(state.grade))) { state.grade = ''; needRefetch = true; }
      if (needRefetch) {
        workspace.classList.remove('is-loading');
        return loadLeaderboard({ initial, keepSelection });
      }

      state.data = data;
      $('#table-scroll').hidden = false;
      state.start = data.period.start;
      state.end = data.period.end;

      const exists = (id) => id && (data.items.some((i) => i.id === id) || data.missing.some((i) => i.id === id));
      if (!keepSelection || !exists(state.selectedId)) {
        state.selectedId = (data.items[0] && data.items[0].id) || (data.missing[0] && data.missing[0].id) || null;
      }

      renderAll();
      await loadSeries({ scroll: false });
      syncUrl();
      return true;
    } catch (err) {
      if (seq !== state.loadingSeq) return false;
      showToast(err.message || '加载排行榜失败', 'error');
      if (initial) {
        const empty = $('#table-empty');
        empty.hidden = false;
        $('#table-scroll').hidden = true;
        if (err && err.code === 'DATASET_NOT_AVAILABLE') {
          empty.innerHTML = `<strong>服务端正在自动同步第一批日线</strong><span>${esc(err.message || '')}。首次拉取约需 30~40 秒，同步完成后本页会自动显示榜单，无需点击或导入。</span>`;
        } else {
          empty.innerHTML = `<strong>排行榜加载失败</strong><span>${esc(err.message || '请检查服务是否运行')}</span><a class="btn btn-dark btn-sm" href="/">重新加载</a>`;
        }
      }
      return false;
    } finally {
      if (seq === state.loadingSeq) workspace.classList.remove('is-loading');
    }
  }

  async function loadSeries({ scroll = false } = {}) {
    const seq = ++state.seriesSeq;
    if (!state.selectedId) {
      state.series = null;
      state.chartMeta = null;
      renderChartPlaceholder('选择一款子弹查看详情', '点击排行榜中的任意型号，即可在这里查看适用枪械与每日最高价、最低价曲线。');
      updateSelectionClasses();
      return;
    }
    const card = $('#chart-card');
    if (card) card.style.opacity = '0.55';
    try {
      const p = new URLSearchParams({ dataset: state.dataset, start: state.start, end: state.end });
      const data = await api(`/api/item/${encodeURIComponent(state.selectedId)}/series?${p.toString()}`);
      if (seq !== state.seriesSeq) return;
      state.series = data;
      state.activeIndex = null;
      state.chartPinned = false;
      renderChart();
      updateSelectionClasses();
      if (scroll && window.innerWidth <= 1180) {
        requestAnimationFrame(() => {
          const panel = $('#chart-panel');
          if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      }
    } catch (err) {
      if (seq !== state.seriesSeq) return;
      state.series = null;
      state.chartMeta = null;
      renderChartError(err.message || '曲线加载失败');
    } finally {
      if (seq === state.seriesSeq && card) card.style.opacity = '';
    }
  }

  async function refreshOverview({ silent = true } = {}) {
    if (state.overviewLoading) return;
    state.overviewLoading = true;
    try {
      const ov = await api('/api/overview');
      const prevMoligodDs = datasetByKey('moligod');
      const prevMoligodAvailable = Boolean(prevMoligodDs && prevMoligodDs.available);
      const prevMoligodUpdated = prevMoligodDs ? prevMoligodDs.last_updated : null;
      state.overview = ov;
      refreshChartStrategy();
      const nextMoligodDs = datasetByKey('moligod');

      if (state.openModalId === 'source-modal') {
        renderSourceModal();
      }

      // 日线后台自动同步后（或首批日线首次就绪后），自动刷新榜单与曲线
      if (
        nextMoligodDs &&
        nextMoligodDs.available &&
        (!state.data || !prevMoligodAvailable || prevMoligodUpdated !== nextMoligodDs.last_updated)
      ) {
        if (state.dataset !== 'moligod') state.dataset = 'moligod';
        if (state.periodMode !== 'custom') setRangeFromPreset(state.periodMode || '30');
        const reloaded = await loadLeaderboard({ initial: !state.data, keepSelection: true });
        if (reloaded && prevMoligodAvailable && prevMoligodUpdated !== nextMoligodDs.last_updated) {
          showToast('已检测到新同步的日线数据，榜单已自动更新', 'success');
        }
      }
    } catch (err) {
      lastStrategyKey = '';
      if (!silent) showToast(err.message || '刷新自动更新状态失败', 'error');
    } finally {
      state.overviewLoading = false;
    }
  }

  // ── 渲染：头部、统计概况 ─────────────────────────────────
  function hoursOrMinutesLabel(minutes) {
    const m = Number(minutes) || 360;
    return m % 60 === 0 ? `${m / 60} 小时` : `${m} 分钟`;
  }

  function renderHeaderMode() {
    const pill = $('#header-mode-pill');
    const text = $('#header-mode-text');
    if (!pill || !text || !state.data) return;
    const ds = state.data.dataset;
    const label = ds.nature || `每日日线 · 每 ${hoursOrMinutesLabel(ds.sampling_interval_minutes)}自动同步`;
    pill.dataset.mode = 'moligod';
    text.textContent = label;
  }

  function renderStats() {
    const d = state.data;
    if (!d) return;
    const ds = d.dataset;
    const p = d.period;
    const sum = d.summary;

    const sourceName = 'MOLIGOD 数据站';
    const sourceSub = `每日高低日线 · 每 ${hoursOrMinutesLabel(ds.sampling_interval_minutes)}自动同步`;
    $('#stat-source-name').textContent = sourceName;
    $('#stat-source-name').title = ds.source_name || '';
    $('#stat-source-sub').textContent = sourceSub;

    const periodEl = $('#stat-period');
    periodEl.textContent = `${p.start} → ${p.end}`;
    periodEl.title = `${p.start} 至 ${p.end}`;
    let periodSub = `${p.days} 天 · 工作日 ${p.weekdays} / 周末 ${p.weekend_days}`;
    if (p.includes_incomplete_day) periodSub += ' · 含未完结日';
    $('#stat-period-sub').textContent = periodSub;
    $('#stat-period-sub').title = `${p.days} 个自然日，其中周一至周五 ${p.weekdays} 天、周六周日 ${p.weekend_days} 天`;

    $('#stat-updated').textContent = fmtBeijing(sum.last_updated);
    $('#stat-updated').title = sum.last_updated || '';
    $('#stat-updated-sub').textContent = '最后同步成功时间';

    $('#stat-ranked').textContent = String(sum.ranked_total);
    $('#stat-ranked-sub').textContent = sum.filtered
      ? `筛选显示 ${sum.ranked_count} 款`
      : (sum.partial_total ? `含 ${sum.partial_total} 款不足窗口天数` : '满窗口数据入榜');

    $('#stat-missing').textContent = String(sum.missing_total);
    $('#stat-missing-sub').textContent = sum.filtered ? `筛选显示 ${sum.missing_count} 款 ↓` : '未纳入排名 ↓';
  }

  // ── 渲染：控件 ───────────────────────────────────────────
  function updatePeriodButtons() {
    $$('#period-seg button').forEach((btn) => {
      const active = btn.dataset.preset === state.periodMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  function fmtTaxNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? String(Number(n.toFixed(2))) : '13';
  }
  function updateSortButtons() {
    const seg = $('#sort-seg');
    if (seg) {
      const opts = state.taxEnabled
        ? [['net_rate', '净价差率'], ['net_diff', '每发净价差']]
        : [['rate', '价差率'], ['diff', '每发均价差']];
      seg.innerHTML = opts.map(([key, label]) => {
        const active = state.sort === key;
        return `<button type="button" data-sort="${key}" class="${active ? 'active' : ''}" aria-pressed="${active}">${label} <span class="sort-arrow">↓</span></button>`;
      }).join('');
    }
    const taxCb = $('#tax-enabled');
    if (taxCb) taxCb.checked = state.taxEnabled;
    const taxInput = $('#tax-rate-input');
    if (taxInput) {
      taxInput.disabled = !state.taxEnabled;
      if (document.activeElement !== taxInput) taxInput.value = fmtTaxNumber(state.taxRate);
    }
  }
  function defaultRangeHint() {
    const ds = state.data ? state.data.dataset : datasetByKey(state.dataset);
    if (!ds) return '';
    const end = ds.default_end || '—';
    return `默认截止日 ${end}（MOLIGOD 最新完整自然日）· 最长可选 366 天`;
  }
  function updateRangeHint(message, isError = false) {
    const el = $('#range-hint');
    if (!el) return;
    el.textContent = message || defaultRangeHint();
    el.classList.toggle('is-error', Boolean(isError));
  }

  function renderControls() {
    const d = state.data;
    if (!d) return;
    const ds = d.dataset;
    const facets = d.facets;

    updatePeriodButtons();
    updateSortButtons();

    const custom = $('#custom-range');
    custom.hidden = state.periodMode !== 'custom';
    if (state.periodMode === 'custom') {
      $('#start-date').value = state.start || '';
      $('#end-date').value = state.end || '';
      updateRangeHint();
    }

    const calSel = $('#caliber-filter');
    const gradeSel = $('#grade-filter');
    const hasCal = facets.calibers.length > 0;
    const hasGrade = facets.grades.length > 0;
    calSel.disabled = !hasCal;
    gradeSel.disabled = !hasGrade;
    calSel.innerHTML = `<option value="">全部口径</option>` + facets.calibers.map((c) =>
      `<option value="${escAttr(c)}"${state.caliber === c ? ' selected' : ''}>${esc(c)}</option>`
    ).join('');
    gradeSel.innerHTML = `<option value="">全部等级</option>` + facets.grades.map((g) =>
      `<option value="${g}"${String(state.grade) === String(g) ? ' selected' : ''}>${g} 级</option>`
    ).join('');
    if (!hasCal) calSel.value = '';
    if (!hasGrade) gradeSel.value = '';

    let note = '口径按型号前缀归类';
    if (ds.mode === 'moligod') {
      note = hasCal
        ? '口径按型号前缀归类；MOLIGOD 未提供等级字段'
        : 'MOLIGOD 未提供口径/等级字段';
    }
    $('#filter-note').textContent = note;

    const noticeP = $('#notice-text');
    if (noticeP) {
      if (d.tax && d.tax.enabled) {
        const lossCount = Math.max(0, d.summary.ranked_total - d.summary.profitable_total);
        noticeP.innerHTML = `已按 <strong>${esc(fmtTaxNumber(d.tax.percent))}% 综合扣交易税</strong>估算卖方到手（税后到手 A′ = A × ${esc(String(d.tax.retention))}，约 3% 上架保证金 + 10% 成交手续费，假设一次挂单售出）：当前 ${d.summary.ranked_total} 款入榜中 <strong>${d.summary.profitable_total} 款每发净价差 &gt; 0</strong>${lossCount ? `、<strong>${lossCount} 款税后倒亏</strong>` : '、无倒亏型号'}。未计入流拍重挂的保证金损耗、偏离参考价惩罚费率与实际成交价回落，也未逐周配对买卖日期。`;
      } else {
        noticeP.innerHTML = '按星期几分组，每个自然日只取一个价格；周一至周五一律按星期判断，不考虑节假日调休。<strong>当前为未扣交易税的毛价差口径：价差率未扣手续费/保证金，也未逐周配对买卖日期，不代表可实现收益。</strong>';
      }
    }

    const lp = buildQueryParams(true);
    $('#export-leaderboard').href = `/api/export/leaderboard.csv?${lp.toString()}`;
    const dp = buildQueryParams(false);
    $('#export-daily').href = `/api/export/daily.csv?${dp.toString()}`;
    $('#source-nature-badge').textContent = ds.nature || '';
  }

  // ── 渲染：排行榜 ─────────────────────────────────────────
  function tableEmptyHtml() {
    const sum = state.data.summary;
    if (sum.filtered) {
      return `<strong>没有匹配的型号</strong><span>试试更换关键词，或清空搜索与口径 / 等级筛选。</span><button class="btn btn-dark btn-sm" id="btn-clear-filters" type="button">清空搜索与筛选</button>`;
    }
    const ds = state.data.dataset;
    const ovDs = datasetByKey(state.dataset);
    const p = state.data.period;
    if (ds.mode !== 'snapshot' && ovDs && ovDs.stats && ovDs.stats.min_date && ovDs.stats.max_date) {
      const span = diffDays(ovDs.stats.min_date, ovDs.stats.max_date) + 1;
      if (span < p.days) {
        return `<strong>所选区间没有可排名的型号</strong><span>当前数据仅覆盖 ${esc(ovDs.stats.min_date)} ~ ${esc(ovDs.stats.max_date)}（${span} 天），少于所选区间的 ${p.days} 天；这些型号均无法同时凑齐有效的周末高价与工作日低价。</span><button class="btn btn-dark btn-sm" id="btn-use-data-range" data-start="${escAttr(ovDs.stats.min_date)}" data-end="${escAttr(ovDs.stats.max_date)}" type="button">使用数据实际区间（${span} 天）</button>`;
      }
    }
    return `<strong>所选区间没有可排名的型号</strong><span>已排名 0 款。请检查统计区间是否覆盖数据日期，具体原因见下方「未纳入排名」。</span><button class="btn btn-outline btn-sm" id="btn-reset-range" type="button">恢复近 30 天</button>`;
  }

  function partialBadgeHtml(item) {
    if (!item || !item.partial) return '';
    const used = item.data_days !== undefined && item.data_days !== null
      ? item.data_days
      : (Number(item.weekend_days_used) || 0) + (Number(item.weekday_days_used) || 0);
    const total = item.total_days || state.data?.period?.days || 0;
    const tip = `不足 ${total} 天窗口：实际 ${used} 天参与计算（有效周末高价 ${item.weekend_days_used}/${item.weekend_days} 天、有效工作日低价 ${item.weekday_days_used}/${item.weekdays} 天），A、B 按各自有效天数取均值，缺失日不补 0`;
    return `<span class="partial-badge" title="${escAttr(tip)}">仅 ${used}/${total} 天数据</span>`;
  }

  function meanHeaderLabel(label) {
    const text = String(label || '');
    if (text.startsWith('周一至周五')) return `周一至周五<br>${esc(text.slice(5))}`;
    if (text.startsWith('周末')) return `周末<br>${esc(text.slice(2))}`;
    return esc(text);
  }

  function renderTable() {
    const d = state.data;
    if (!d) return;
    const labels = d.labels;
    const taxOn = Boolean(d.tax && d.tax.enabled);
    const taxPctStr = taxOn ? fmtTaxNumber(d.tax.percent) : '0';
    const retentionStr = taxOn ? fmtTaxNumber(d.tax.retention) : '1';
    const highHeader = taxOn
      ? (labels.sampled ? '周末<br>税后采样均值' : '周末<br>税后到手均值')
      : meanHeaderLabel(labels.high_mean);
    const thead = $('#rank-thead');
    thead.innerHTML = `<tr>
      <th class="col-rank" scope="col">排名</th>
      <th class="col-name" scope="col">子弹型号</th>
      <th class="col-low" scope="col"><span class="th-main">${meanHeaderLabel(labels.low_mean)}</span><span class="th-sub">${taxOn ? 'B · 买入成本' : 'B · 工作日'}</span></th>
      <th class="col-high" scope="col"><span class="th-main">${highHeader}</span><span class="th-sub">${taxOn ? `A×${retentionStr} · 扣${taxPctStr}%` : 'A · 周末'}</span></th>
      <th class="col-diff" scope="col"><span class="th-main">${taxOn ? '每发净价差' : '每发均价差'}</span><span class="th-sub">${taxOn ? 'A′ − B' : 'A − B'}</span></th>
      <th class="col-rate" scope="col"><span class="th-main">${taxOn ? '净价差率' : '价差率'}</span><span class="th-sub">${d.sort === (taxOn ? 'net_rate' : 'rate') ? '按此排序 ↓' : '按均价差排'}</span></th>
    </tr>`;

    const items = d.items;
    const tbody = $('#rank-tbody');
    const tableScroll = $('#table-scroll');
    const empty = $('#table-empty');

    if (items.length === 0) {
      tbody.innerHTML = '';
      tableScroll.hidden = true;
      empty.hidden = false;
      empty.innerHTML = tableEmptyHtml();
    } else {
      tableScroll.hidden = false;
      empty.hidden = true;
      empty.innerHTML = '';
      const rateOf = (i) => (taxOn ? i.net_rate : i.rate);
      const maxRate = Math.max(1, ...items.map((i) => Math.max(0, rateOf(i))));
      tbody.innerHTML = items.map((item) => {
        const active = item.id === state.selectedId;
        const rankCls = item.rank <= 3 ? `rank-badge rank-${item.rank}` : 'rank-plain';
        const rateVal = rateOf(item);
        const diffVal = taxOn ? item.net_diff : item.diff;
        const highVal = taxOn ? item.net_high_mean : item.high_mean;
        const rateCls = rateVal < 0 ? 'down' : 'up';
        const diffCls = diffVal < 0 ? 'down' : 'up';
        const barW = rateVal > 0 ? Math.max(4, Math.min(100, (rateVal / maxRate) * 100)) : 0;
        const metaBits = [`ID ${esc(item.id)}`];
        if (item.ammo_grade !== null && item.ammo_grade !== undefined) metaBits.push(`${item.ammo_grade} 级`);
        if (item.caliber) metaBits.push(esc(item.caliber));
        const rateSub = taxOn
          ? (item.net_profitable ? `<small class="cell-sub">毛 ${fmtPct(item.rate)}</small>` : `<small class="cell-sub loss">倒亏 · 毛${fmtPct(item.rate)}</small>`)
          : '';
        const rowTip = taxOn
          ? `${item.name}｜已扣 ${taxPctStr}% 交易税；原周末高价 A=${fmtNum(item.high_mean)}、原毛价差率=${fmtPct(item.rate)}`
          : `${item.name}｜未扣交易税（毛价差口径）`;
        return `<tr data-id="${escAttr(item.id)}" tabindex="0" role="button" aria-selected="${active}" class="${active ? 'active' : ''}" title="${escAttr(rowTip)}">
          <td class="col-rank"><span class="${rankCls}">${item.rank}</span></td>
          <td class="col-name"><div class="name-cell" title="${escAttr(item.name)}"><strong>${esc(item.name)}</strong><small>${metaBits.join(' · ')}</small>${item.partial ? `<div class="name-badges">${partialBadgeHtml(item)}</div>` : ''}</div></td>
          <td><span class="num num-low">${fmtNum(item.low_mean)}</span></td>
          <td><span class="num num-high">${fmtNum(highVal)}</span>${taxOn ? `<small class="cell-sub">原A ${fmtNum(item.high_mean)}</small>` : ''}</td>
          <td><span class="num num-diff ${diffCls}">${fmtSigned(diffVal)}</span></td>
          <td><div class="rate-wrap"><span class="rate-value ${rateCls}">${fmtPct(rateVal)}</span>${rateSub}<span class="rate-bar" aria-hidden="true"><i style="width:${barW.toFixed(1)}%"></i></span></div></td>
        </tr>`;
      }).join('');
    }

    const sum = d.summary;
    const sortDesc = taxOn
      ? (d.sort === 'net_diff' ? '按每发净价差降序' : '按净价差率降序')
      : (d.sort === 'rate' ? '按价差率降序' : '按每发均价差降序');
    const taxTag = taxOn ? `（扣税 ${taxPctStr}%）` : '（未扣税）';
    $('#leaderboard-meta').innerHTML = `${sum.filtered ? `筛选显示 <strong>${sum.ranked_count}</strong> / ${sum.ranked_total} 款` : `共 <strong>${sum.ranked_total}</strong> 款入榜`}${sum.partial_total ? `（含 ${sum.partial_total} 款不足窗口）` : ''} · ${sortDesc}${taxTag} · 单位：哈夫币/发`;
    const notice = $('#partial-notice');
    if (notice) {
      notice.hidden = !(sum.partial_total > 0);
      notice.innerHTML = `<strong>已收录不足 ${d.period.days} 天的型号（共 ${sum.partial_total} 款${sum.filtered && sum.partial_count !== sum.partial_total ? `，当前筛选显示 ${sum.partial_count} 款` : ''}）</strong>：以橙色标签标明实际参与天数；A、B 分母分别取实际有效周末高价天数与工作日低价天数，缺失日期不补 0，仍正常参与排名与价差率排序。`;
    }
    $('#table-footnote').innerHTML = `<span>显示 ${sum.ranked_count} / ${sum.ranked_total} 款入榜${sum.filtered ? '（已筛选）' : ''}${taxOn ? ` · 其中每发净价差 &gt; 0 的 <strong>${sum.profitable_count}</strong> 款` : ''}${sum.partial_total ? ` · ${sum.partial_total} 款不足窗口已标注` : ''} · 点击查看适用枪械与曲线</span><span class="foot-right">原始精度计算 · 页面保留两位小数</span>`;
  }

  function renderMobileList() {
    const d = state.data;
    if (!d) return;
    const list = $('#mobile-list');
    if (d.items.length === 0) {
      list.innerHTML = `<div class="empty-state small">${tableEmptyHtml()}</div>`;
      return;
    }
    const labels = d.labels;
    const taxOn = Boolean(d.tax && d.tax.enabled);
    list.innerHTML = d.items.map((item) => {
      const active = item.id === state.selectedId;
      const rankCls = item.rank <= 3 ? `rank-badge rank-${item.rank}` : 'rank-plain';
      const rateVal = taxOn ? item.net_rate : item.rate;
      const diffVal = taxOn ? item.net_diff : item.diff;
      const highVal = taxOn ? item.net_high_mean : item.high_mean;
      const rateCls = rateVal < 0 ? 'down' : 'up';
      const diffCls = diffVal < 0 ? 'down' : 'up';
      const metaBits = [`ID ${esc(item.id)}`];
      if (item.ammo_grade !== null && item.ammo_grade !== undefined) metaBits.push(`${item.ammo_grade} 级`);
      if (item.caliber) metaBits.push(esc(item.caliber));
      return `<button type="button" class="m-card${active ? ' active' : ''}" data-id="${escAttr(item.id)}" aria-pressed="${active}">
        <span class="m-rank"><span class="${rankCls}">${item.rank}</span></span>
        <span class="m-main"><span class="m-name">${esc(item.name)}</span><span class="m-id">${metaBits.join(' · ')}</span>${item.partial ? `<span class="m-badges">${partialBadgeHtml(item)}</span>` : ''}</span>
        <span class="m-rate ${rateCls}">${fmtPct(rateVal)}</span>
        <span class="m-metrics">
          <span class="m-metric low"><span>${taxOn ? '成本 B' : esc(labels.low_mean_short)}</span><strong>${fmtNum(item.low_mean)}</strong></span>
          <span class="m-metric high"><span>${taxOn ? '税后 A′' : esc(labels.high_mean_short)}</span><strong>${fmtNum(highVal)}</strong></span>
          <span class="m-metric diff"><span>${taxOn ? '每发净价差' : '每发价差'}</span><strong class="${diffCls}">${fmtSigned(diffVal)}</strong></span>
        </span>
      </button>`;
    }).join('');
  }

  function renderMissing() {
    const d = state.data;
    if (!d) return;
    const missing = d.missing;
    const sum = d.summary;
    $('#missing-count-badge').textContent = String(sum.missing_total);
    $('#missing-meta').textContent = sum.filtered
      ? `筛选显示 ${sum.missing_count} / ${sum.missing_total} 款未纳入排名`
      : `共 ${sum.missing_total} 款未纳入排名 · 完全无记录、缺整组无法计算 A/B 或 B = 0`;
    const grid = $('#missing-grid');
    const empty = $('#missing-empty');
    if (missing.length === 0) {
      grid.innerHTML = '';
      empty.hidden = false;
      empty.innerHTML = sum.filtered
        ? '<strong>当前筛选下没有未纳入型号</strong><span>清空搜索或口径 / 等级筛选可查看全部未纳入记录。</span>'
        : '<strong>没有未纳入排名的型号</strong><span>不足窗口天数但周末与工作日均有有效价格的型号已全部入榜并标注天数；仅完全无记录或无法计算 A/B 的型号才列在此处。</span>';
      return;
    }
    empty.hidden = true;
    grid.innerHTML = missing.map((m) => {
      const active = m.id === state.selectedId;
      return `<button type="button" class="missing-item${active ? ' active' : ''}" data-id="${escAttr(m.id)}" aria-pressed="${active}">
        <span class="missing-top"><span class="missing-name">${esc(m.name)}</span><span class="missing-id">ID ${esc(m.id)}</span></span>
        <span class="missing-reason">${esc(m.reason)}</span>
      </button>`;
    }).join('');
  }

  function updateSelectionClasses() {
    const id = state.selectedId;
    $$('#rank-tbody tr[data-id]').forEach((tr) => {
      const on = tr.dataset.id === id;
      tr.classList.toggle('active', on);
      tr.setAttribute('aria-selected', String(on));
    });
    $$('#mobile-list .m-card[data-id]').forEach((card) => {
      const on = card.dataset.id === id;
      card.classList.toggle('active', on);
      card.setAttribute('aria-pressed', String(on));
    });
    $$('#missing-grid .missing-item[data-id]').forEach((item) => {
      const on = item.dataset.id === id;
      item.classList.toggle('active', on);
      item.setAttribute('aria-pressed', String(on));
    });
  }

  function renderAll() {
    renderHeaderMode();
    renderStats();
    renderControls();
    renderTable();
    renderMobileList();
    renderMissing();
  }

  // ── 图表 ─────────────────────────────────────────────────
  function renderChartPlaceholder(title, desc) {
    state.chartMeta = null;
    state.activeIndex = null;
    const el = $('#chart-content');
    if (!el) return;
    el.innerHTML = `<div class="chart-empty">
      <div class="chart-empty-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none"><path d="M4 18.5h16M5.5 15.5l4.3-5 3.6 2.7 4.8-6.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="5.5" cy="15.5" r="1.5" fill="currentColor"/><circle cx="9.8" cy="10.5" r="1.5" fill="currentColor"/><circle cx="13.4" cy="13.2" r="1.5" fill="currentColor"/><circle cx="18.2" cy="7" r="1.5" fill="currentColor"/></svg>
      </div>
      <strong>${esc(title)}</strong><p>${esc(desc)}</p>
    </div>`;
  }

  function renderChartError(message) {
    renderChartPlaceholder('曲线加载失败', message || '请稍后重试，或重新选择型号。');
  }

  function niceScale(min, max, target = 6) {
    let lo = min;
    let hi = max;
    if (lo === hi) {
      const pad = Math.max(Math.abs(lo) * 0.05, 1);
      lo -= pad;
      hi += pad;
    }
    const rough = (hi - lo) / target;
    const mag = Math.pow(10, Math.floor(Math.log10(Math.max(rough, 1e-9))));
    const norm = rough / mag;
    let step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
    step *= mag;
    let nlo = Math.floor(lo / step) * step;
    let nhi = Math.ceil(hi / step) * step;
    let ticks = [];
    for (let v = nlo; v <= nhi + step * 0.5; v += step) {
      ticks.push(Number(v.toFixed(10)));
      if (ticks.length > 14) break;
    }
    if (ticks.length > 8) {
      step *= 2;
      nlo = Math.floor(lo / step) * step;
      nhi = Math.ceil(hi / step) * step;
      ticks = [];
      for (let v = nlo; v <= nhi + step * 0.5; v += step) ticks.push(Number(v.toFixed(10)));
    }
    return { min: nlo, max: nhi, step, ticks };
  }

  function buildLinePath(ys, xs) {
    let d = '';
    let pen = false;
    for (let i = 0; i < ys.length; i += 1) {
      const y = ys[i];
      if (y === null || y === undefined) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${xs[i].toFixed(2)} ${y.toFixed(2)} `;
      pen = true;
    }
    return d.trim();
  }

  function buildChartSvg(points, labels, item, period) {
    const n = points.length;
    const slotW = PLOT.width / n;
    const xs = points.map((_, i) => PLOT.left + (i + 0.5) * slotW);

    const values = [];
    for (const p of points) {
      if (p.high !== null) values.push(p.high);
      if (p.low !== null) values.push(p.low);
    }
    const dataMin = Math.min(...values);
    const dataMax = Math.max(...values);
    const scale = niceScale(dataMin, dataMax, 6);
    const yOf = (v) => PLOT.top + ((scale.max - v) / (scale.max - scale.min)) * PLOT.height;

    const flags = state.strategy.get(item.id)?.flags || [];
    const enriched = points.map((p, i) => ({
      ...p,
      unusual: flags.includes(p.date),
      x: xs[i],
      yHigh: p.high !== null ? yOf(p.high) : null,
      yLow: p.low !== null ? yOf(p.low) : null,
    }));

    const parts = [];
    parts.push(`<svg class="chart-svg" id="chart-svg" viewBox="0 0 ${CHART_W} ${CHART_H}" tabindex="0" role="img" aria-label="${escAttr(`${item.name} 的${labels.high}与${labels.low}曲线，${period.start} 至 ${period.end}。可用左右方向键查看每日数据。`)}">`);

    // 周末浅色背景
    parts.push('<g class="weekend-bands" aria-hidden="true">');
    for (let i = 0; i < n; i += 1) {
      if (!points[i].is_weekend) continue;
      parts.push(`<rect class="weekend-band" x="${(PLOT.left + i * slotW).toFixed(2)}" y="${PLOT.top}" width="${slotW.toFixed(2)}" height="${PLOT.height}"/>`);
    }
    // 周末标签（仅在连续周末块足够宽时显示）
    let i = 0;
    while (i < n) {
      if (!points[i].is_weekend) { i += 1; continue; }
      let j = i;
      while (j + 1 < n && points[j + 1].is_weekend) j += 1;
      const w = (j - i + 1) * slotW;
      if (w >= 32) {
        parts.push(`<text class="weekend-text" x="${(PLOT.left + (i + j + 1) * 0.5 * slotW).toFixed(2)}" y="${PLOT.top + 14}" text-anchor="middle">周末</text>`);
      }
      i = j + 1;
    }
    parts.push('</g>');

    // 坐标轴与网格
    const decimals = scale.step >= 1 ? 0 : scale.step >= 0.1 ? 1 : 2;
    parts.push('<g class="grid" aria-hidden="true">');
    parts.push(`<text class="axis-unit" x="${PLOT.left}" y="14">哈夫币 / 发</text>`);
    for (const tick of scale.ticks) {
      const y = yOf(tick);
      parts.push(`<line class="grid-line" x1="${PLOT.left}" y1="${y.toFixed(2)}" x2="${PLOT.left + PLOT.width}" y2="${y.toFixed(2)}"/>`);
      parts.push(`<text class="axis-text" x="${PLOT.left - 8}" y="${(y + 4).toFixed(2)}" text-anchor="end">${fmtNum(tick, decimals)}</text>`);
    }
    const stepIdx = Math.max(1, Math.ceil(n / 6));
    const labelIdx = [];
    for (let k = 0; k < n; k += stepIdx) labelIdx.push(k);
    if (labelIdx[labelIdx.length - 1] !== n - 1) {
      if (n - 1 - labelIdx[labelIdx.length - 1] < stepIdx * 0.55 && labelIdx.length > 1) labelIdx.pop();
      labelIdx.push(n - 1);
    }
    for (const idx of labelIdx) {
      parts.push(`<text class="axis-text" x="${xs[idx].toFixed(2)}" y="${PLOT.top + PLOT.height + 22}" text-anchor="middle">${esc(points[idx].date.slice(5))}</text>`);
    }
    parts.push('</g>');

    // 曲线与圆点
    const highPath = buildLinePath(enriched.map((p) => p.yHigh), xs);
    const lowPath = buildLinePath(enriched.map((p) => p.yLow), xs);
    const rSolid = slotW >= 16 ? 4.3 : slotW >= 10 ? 3.5 : 2.7;
    const rHollow = Math.max(1.8, rSolid - 1.3);
    const hollow = [];
    const solid = [];
    for (const p of enriched) {
      if (p.unusual) {
        parts.push(`<line class="unusual-day" x1="${p.x}" x2="${p.x}" y1="${PLOT.top}" y2="${PLOT.top + PLOT.height}" stroke="#94519b" stroke-width="1.8" stroke-dasharray="5 4"/>`);
      }
      if (p.yHigh !== null) {
        const isSolid = p.is_weekend;
        const target = isSolid ? solid : hollow;
        target.push(`<circle class="dot-${isSolid ? 'solid' : 'hollow'} high" cx="${p.x.toFixed(2)}" cy="${p.yHigh.toFixed(2)}" r="${(isSolid ? rSolid : rHollow).toFixed(2)}"/>`);
      }
      if (p.yLow !== null) {
        const isSolid = !p.is_weekend;
        const target = isSolid ? solid : hollow;
        target.push(`<circle class="dot-${isSolid ? 'solid' : 'hollow'} low" cx="${p.x.toFixed(2)}" cy="${p.yLow.toFixed(2)}" r="${(isSolid ? rSolid : rHollow).toFixed(2)}"/>`);
      }
    }
    parts.push('<g class="series" aria-hidden="true">');
    if (highPath) parts.push(`<path class="series-line high" d="${highPath}"/>`);
    if (lowPath) parts.push(`<path class="series-line low" d="${lowPath}"/>`);
    parts.push(hollow.join(''));
    parts.push(solid.join(''));
    parts.push('</g>');
    parts.push('<g id="chart-active-layer" aria-hidden="true"></g>');
    parts.push('</svg>');

    return { svg: parts.join(''), meta: { points: enriched, xs, slotW, labels, n } };
  }

  function buildTooltipHtml(p, labels) {
    const weekend = p.is_weekend;
    const highUse = weekend && p.high !== null;
    const lowUse = !weekend && p.low !== null;
    const highName = labels.high === '每日最高价' ? '当日最高价' : `当日${labels.high}`;
    const lowName = labels.low === '每日最低价' ? '当日最低价' : `当日${labels.low}`;
    const head = `<div class="tt-head"><span class="tt-date">${esc(p.date)}</span><span class="tt-weekday">${esc(p.weekday)} · ${weekend ? '周末' : '工作日'}${p.is_incomplete_day ? '<span class="tt-warn">未完结</span>' : ''}</span></div>`;
    if (p.high === null && p.low === null) {
      return `${head}<div class="tt-foot">当日无有效记录（缺失日期不补 0）</div>`;
    }
    const highTag = p.high === null ? '<span class="tt-tag">缺失</span>' : highUse ? '<span class="tt-tag use-high">计入 A</span>' : '<span class="tt-tag">不参与</span>';
    const lowTag = p.low === null ? '<span class="tt-tag">缺失</span>' : lowUse ? '<span class="tt-tag use-low">计入 B</span>' : '<span class="tt-tag">不参与</span>';
    const highDotCls = highUse ? 'solid' : 'hollow';
    const lowDotCls = lowUse ? 'solid' : 'hollow';
    const foot = weekend
      ? `周末取${highName}计入 A${labels.sampled ? '（采样口径）' : ''}`
      : `工作日取${lowName}计入 B${labels.sampled ? '（采样口径）' : ''}`;
    return `${head}
      <div class="tt-row"><span class="tt-label"><i class="tt-dot ${highDotCls} high"></i>${esc(highName)}</span><span class="tt-val">${fmtRawPrice(p.high)}</span>${highTag}</div>
      <div class="tt-row"><span class="tt-label"><i class="tt-dot ${lowDotCls} low"></i>${esc(lowName)}</span><span class="tt-val">${fmtRawPrice(p.low)}</span>${lowTag}</div>
      <div class="tt-foot">${p.unusual ? '异常波动日 · ' : ''}${esc(foot)}</div>`;
  }

  function positionTooltip(tip, index) {
    const meta = state.chartMeta;
    const svg = $('#chart-svg');
    const wrap = $('#chart-wrap');
    if (!meta || !svg || !wrap || !tip) return;
    const p = meta.points[index];
    const wrapRect = wrap.getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    if (svgRect.width <= 0) return;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const px = (p.x / CHART_W) * svgRect.width + (svgRect.left - wrapRect.left);
    const ys = [p.yHigh, p.yLow].filter((v) => v !== null && v !== undefined);
    const topValue = ys.length ? Math.min(...ys) : PLOT.top;
    const py = (topValue / CHART_H) * svgRect.height + (svgRect.top - wrapRect.top);
    let left = px - tw / 2;
    left = Math.max(6, Math.min(wrapRect.width - tw - 6, left));
    let top = py - th - 12;
    if (top < 4) top = Math.min(wrapRect.height - th - 6, py + 18);
    if (top < 4) top = 4;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function showChartPoint(index) {
    const meta = state.chartMeta;
    if (!meta) return;
    const idx = Math.max(0, Math.min(meta.n - 1, index));
    state.activeIndex = idx;
    const p = meta.points[idx];
    const layer = $('#chart-active-layer');
    if (layer) {
      let g = `<line class="active-guide" x1="${p.x.toFixed(2)}" y1="${PLOT.top}" x2="${p.x.toFixed(2)}" y2="${PLOT.top + PLOT.height}"/>`;
      if (p.yHigh !== null) g += `<circle class="active-ring high" cx="${p.x.toFixed(2)}" cy="${p.yHigh.toFixed(2)}" r="8.5"/>`;
      if (p.yLow !== null) g += `<circle class="active-ring low" cx="${p.x.toFixed(2)}" cy="${p.yLow.toFixed(2)}" r="8.5"/>`;
      layer.innerHTML = g;
    }
    const tip = $('#chart-tooltip');
    if (!tip) return;
    tip.innerHTML = buildTooltipHtml(p, meta.labels);
    tip.hidden = false;
    positionTooltip(tip, idx);
  }

  function hideChartTooltip() {
    const layer = $('#chart-active-layer');
    if (layer) layer.innerHTML = '';
    const tip = $('#chart-tooltip');
    if (tip) tip.hidden = true;
    state.activeIndex = null;
    state.chartPinned = false;
  }

  function handleChartPointer(event) {
    const svg = $('#chart-svg');
    const meta = state.chartMeta;
    if (!svg || !meta) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const vbX = ((event.clientX - rect.left) / rect.width) * CHART_W;
    if (vbX < PLOT.left - 4 || vbX > PLOT.left + PLOT.width + 4) return;
    const idx = Math.floor((vbX - PLOT.left) / meta.slotW);
    showChartPoint(idx);
  }

  function moveChartActive(delta) {
    const meta = state.chartMeta;
    if (!meta) return;
    let idx;
    if (state.activeIndex === null) idx = delta > 0 ? 0 : meta.n - 1;
    else idx = Math.max(0, Math.min(meta.n - 1, state.activeIndex + delta));
    showChartPoint(idx);
  }

  function renderChart() {
    const s = state.series;
    if (!s) {
      renderChartPlaceholder('选择一款子弹查看详情', '点击排行榜中的任意型号，即可在这里查看适用枪械与每日最高价、最低价曲线。');
      return;
    }
    const { item, labels, series: points, period } = s;
    const ranked = state.data ? state.data.items.find((i) => i.id === item.id) : null;
    const missing = state.data ? state.data.missing.find((i) => i.id === item.id) : null;
    const sampled = Boolean(labels.sampled);

    const taxInfo = state.data ? state.data.tax : null;
    const taxOn = Boolean(taxInfo && taxInfo.enabled);
    const taxPctStr = taxOn ? fmtTaxNumber(taxInfo.percent) : '0';

    const tags = [];
    if (item.caliber) tags.push(`<span class="tag">口径 ${esc(item.caliber)}</span>`);
    if (item.ammo_grade !== null && item.ammo_grade !== undefined) tags.push(`<span class="tag">${item.ammo_grade} 级弹药</span>`);
    tags.push(`<span class="tag">ID ${esc(item.id)}</span>`);
    if (sampled) tags.push(`<span class="tag tag-live">采样口径 · 每 ${esc(s.dataset.sampling_interval_minutes || '?')} 分钟</span>`);
    if (taxOn) tags.push(`<span class="tag tag-tax">扣税 ${taxPctStr}% · 卖方到手 ${fmtTaxNumber(taxInfo.retention * 100)}%</span>`);
    if (ranked && ranked.partial) tags.push(`<span class="tag tag-partial">仅 ${ranked.data_days}/${ranked.total_days} 天数据</span>`);

    const head = `<div class="chart-head">
      <div class="chart-title-wrap">
        <div class="chart-title-row">
          ${ranked ? `<span class="chart-rank-chip">#${ranked.rank}</span>` : '<span class="chart-rank-chip unranked">未入榜</span>'}
          <h2 id="chart-title">${esc(item.name)}</h2>
        </div>
        <div class="chart-tags">${tags.join('')}</div>
      </div>
      <button type="button" class="mobile-back-btn" id="btn-back-to-list">↑ 排行榜</button>
    </div>`;

    const kpis = ranked
      ? (taxOn
        ? `<div class="chart-kpis">
            <div class="kpi primary"><span class="kpi-label">净价差率</span><span class="kpi-value ${ranked.net_rate < 0 ? 'down' : 'up'}">${fmtPct(ranked.net_rate)}</span><span class="kpi-sub">毛 ${fmtPct(ranked.rate)} · 扣税${taxPctStr}%</span></div>
            <div class="kpi"><span class="kpi-label">每发净价差</span><span class="kpi-value ${ranked.net_diff < 0 ? 'down' : 'up'}">${fmtSigned(ranked.net_diff)}</span><span class="kpi-sub">税后 A′ − B · 哈夫币/发</span></div>
            <div class="kpi"><span class="kpi-label">税后到手 A′</span><span class="kpi-value">${fmtNum(ranked.net_high_mean)}</span><span class="kpi-sub">原${esc(labels.high_mean_short)} ${fmtNum(ranked.high_mean)}</span></div>
            <div class="kpi"><span class="kpi-label" title="${escAttr(labels.low_mean)}">买入成本 B</span><span class="kpi-value">${fmtNum(ranked.low_mean)}</span><span class="kpi-sub">工作日 ${ranked.partial ? `${ranked.weekday_days_used}/${ranked.weekdays}` : ranked.weekdays} 天均值</span></div>
          </div>`
        : `<div class="chart-kpis">
            <div class="kpi primary"><span class="kpi-label">价差率</span><span class="kpi-value ${ranked.rate < 0 ? 'down' : 'up'}">${fmtPct(ranked.rate)}</span><span class="kpi-sub">默认排序指标（未扣税）</span></div>
            <div class="kpi"><span class="kpi-label">每发均价差</span><span class="kpi-value ${ranked.diff < 0 ? 'down' : 'up'}">${fmtSigned(ranked.diff)}</span><span class="kpi-sub">A − B · 哈夫币/发</span></div>
            <div class="kpi"><span class="kpi-label" title="${escAttr(labels.high_mean)}">${esc(labels.high_mean_short)} A</span><span class="kpi-value">${fmtNum(ranked.high_mean)}</span><span class="kpi-sub">周末 ${ranked.partial ? `${ranked.weekend_days_used}/${ranked.weekend_days}` : ranked.weekend_days} 天均值</span></div>
            <div class="kpi"><span class="kpi-label" title="${escAttr(labels.low_mean)}">${esc(labels.low_mean_short)} B</span><span class="kpi-value">${fmtNum(ranked.low_mean)}</span><span class="kpi-sub">工作日 ${ranked.partial ? `${ranked.weekday_days_used}/${ranked.weekdays}` : ranked.weekdays} 天均值</span></div>
          </div>`)
      : `<div class="chart-kpis">
          <div class="kpi primary"><span class="kpi-label">价差率</span><span class="kpi-value muted">—</span><span class="kpi-sub">未纳入排名</span></div>
          <div class="kpi"><span class="kpi-label">每发均价差</span><span class="kpi-value muted">—</span><span class="kpi-sub">未纳入排名</span></div>
          <div class="kpi"><span class="kpi-label" title="${escAttr(labels.high_mean)}">${esc(labels.high_mean_short)} A</span><span class="kpi-value muted">—</span><span class="kpi-sub">周末 ${period.weekend_days} 天</span></div>
          <div class="kpi"><span class="kpi-label" title="${escAttr(labels.low_mean)}">${esc(labels.low_mean_short)} B</span><span class="kpi-value muted">—</span><span class="kpi-sub">工作日 ${period.weekdays} 天</span></div>
        </div>`;

    const reason = missing ? missing.reason : '该型号在当前筛选结果中未显示排名。';
    const warning = !ranked
      ? `<div class="chart-warning"><strong>未纳入排名</strong><span>${esc(reason)}${s.summary.has_data ? ' 下方曲线仅展示已有记录，缺失日期不补 0。' : ''}</span></div>`
      : (taxOn && ranked.net_diff <= 0
        ? `<div class="chart-warning"><strong>扣税后倒亏</strong><span>虽然原毛价差率为 ${fmtPct(ranked.rate)}，但按 ${taxPctStr}% 综合扣税估算后每发净价差为 ${fmtSigned(ranked.net_diff)}，每发净价差率 ${fmtPct(ranked.net_rate)}，按周末均价卖出不够本。</span></div>`
        : '');

    const hasData = points.some((p) => p.high !== null || p.low !== null);
    let chartBlock;
    if (!hasData) {
      state.chartMeta = null;
      chartBlock = `<div class="chart-empty">
        <div class="chart-empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none"><path d="M4 18.5h16M5.5 15.5l4.3-5 3.6 2.7 4.8-6.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" opacity=".45"/><path d="M5 6l14 14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </div>
        <strong>所选区间暂无行情记录</strong>
        <p>该型号在 ${esc(period.start)} 至 ${esc(period.end)} 没有可用的最高价或最低价，无法绘制曲线；缺失日期不会用 0 填充。</p>
      </div>`;
    } else {
      const built = buildChartSvg(points, labels, item, period);
      state.chartMeta = built.meta;
      state.activeIndex = null;
      chartBlock = `<div class="chart-legend">
          <span class="legend-item"><i class="legend-line high"></i>${esc(labels.high)}</span>
          <span class="legend-item"><i class="legend-line low"></i>${esc(labels.low)}</span>
          <span class="legend-item"><i class="legend-dot solid"></i>实心点：参与计算</span>
          <span class="legend-item"><i class="legend-dot hollow"></i>空心点：不参与</span>
          <span class="legend-item"><i class="legend-band"></i>周末</span>
          ${built.meta.points.some(p => p.unusual) ? '<span class="legend-item" style="color:#853c8c">紫虚线 · 近 14 天异常波动</span>' : ''}
        </div>
        <div class="chart-wrap" id="chart-wrap">
          ${built.svg}
          <div class="chart-tooltip" id="chart-tooltip" hidden></div>
        </div>
        <p class="chart-hint">悬停或轻触 / 点按曲线，查看日期、星期、当日高低价与参与计算的价格</p>`;
    }

    const w = s.weapons && Array.isArray(s.weapons.groups) ? s.weapons : null;
    let weaponsBlock;
    if (w && w.count > 0) {
      const groupRows = w.groups.map((g) => `<div class="w-group">
          <span class="w-cat">${esc(g.category)}</span>
          <div class="w-pills">${g.names.map((n) => `<span class="w-pill">${esc(n)}</span>`).join('')}</div>
        </div>`).join('');
      weaponsBlock = `<div class="weapons-box" id="weapons-box">
        <div class="weapons-head">
          <div class="weapons-title">适用枪械 <span class="weapons-count">${w.count} 把</span></div>
          ${w.caliber ? `<span class="weapons-cal">口径 ${esc(w.caliber)}</span>` : ''}
        </div>
        ${groupRows}
        ${w.note ? `<div class="w-note">${esc(w.note)}</div>` : ''}
        <div class="w-foot">按当前赛季公开武器资料整理（核对日期 ${esc(w.updated_at || '—')}），版本更新或限时套件可能改变适配，以游戏内弹药详情「适用武器」为准。</div>
      </div>`;
    } else {
      weaponsBlock = `<div class="weapons-box" id="weapons-box">
        <div class="weapons-head"><div class="weapons-title">适用枪械</div></div>
        <div class="w-empty">暂未收录该型号的适配枪械资料。</div>
      </div>`;
    }

    let calcBlock;
    if (ranked) {
      const sumHighLabel = sampled ? '周末采样高价合计' : '周末高价合计';
      const sumLowLabel = sampled ? '工作日采样低价合计' : '工作日低价合计';
      const incompleteNote = period.includes_incomplete_day
        ? `当前区间包含未完结的当日数据（${period.incomplete_dates.join('、')}），结果仅供参考。`
        : '';
      const partialNote = ranked.partial
        ? `<div class="calc-partial-note"><strong>仅 ${ranked.data_days}/${ranked.total_days} 天数据参与计算</strong>：窗口共 ${ranked.weekend_days} 个周末日、${ranked.weekdays} 个工作日，本型号仅 ${ranked.weekend_days_used} 个周末日有有效高价、${ranked.weekday_days_used} 个工作日有有效低价；分母按实际有效天数计算，缺失日不补 0。</div>`
        : '';
      if (taxOn) {
        calcBlock = `<div class="calc-box">
          <div class="calc-title">本型号扣税后计算过程 <span>原始精度参与排序</span></div>
          ${partialNote}
          <div class="calc-row"><b>A</b><span>${sumHighLabel} ${fmtNum(ranked.weekend_high_sum)} ÷ ${ranked.weekend_days_used} 个有效周末日 = <strong>${fmtNum(ranked.high_mean)}</strong></span></div>
          <div class="calc-row"><b>税</b><span>每发扣税约 ${fmtNum(ranked.high_mean * taxInfo.rate)}（A × ${taxPctStr}%），税后到手 A′ = A × ${fmtTaxNumber(taxInfo.retention)} = <strong>${fmtNum(ranked.net_high_mean)}</strong></span></div>
          <div class="calc-row"><b>B</b><span>买入成本：${sumLowLabel} ${fmtNum(ranked.weekday_low_sum)} ÷ ${ranked.weekday_days_used} 个有效工作日 = <strong>${fmtNum(ranked.low_mean)}</strong></span></div>
          <div class="calc-row"><b>Δ</b><span>每发净价差：A′ − B = <strong>${fmtSigned(ranked.net_diff)}</strong> 哈夫币/发（原毛价差 ${fmtSigned(ranked.diff)}）</span></div>
          <div class="calc-row"><b>%</b><span>净价差率：(A′ − B) ÷ B × 100% = <strong>${fmtPct(ranked.net_rate)}</strong>（原毛价差率 ${fmtPct(ranked.rate)}）</span></div>
          <p class="calc-foot">按 ${taxPctStr}% 估算一次挂单售出（约 3% 保证金 + 10% 手续费，未含流拍重挂、超参考价惩罚费率与成交价回落），未逐周配对买卖日期。${sampled ? '自动采集为定时采样，非全天逐笔成交极值。' : ''}${incompleteNote}</p>
        </div>`;
      } else {
        calcBlock = `<div class="calc-box">
          <div class="calc-title">本型号计算过程（未扣税） <span>原始精度参与排序</span></div>
          ${partialNote}
          <div class="calc-row"><b>A</b><span>${sumHighLabel} ${fmtNum(ranked.weekend_high_sum)} ÷ ${ranked.weekend_days_used} 个有效周末日 = <strong>${fmtNum(ranked.high_mean)}</strong></span></div>
          <div class="calc-row"><b>B</b><span>${sumLowLabel} ${fmtNum(ranked.weekday_low_sum)} ÷ ${ranked.weekday_days_used} 个有效工作日 = <strong>${fmtNum(ranked.low_mean)}</strong></span></div>
          <div class="calc-row"><b>%</b><span>(A − B) ÷ B × 100% = <strong>${fmtPct(ranked.rate)}</strong></span></div>
          <p class="calc-foot">页面显示两位小数，排序与计算使用未舍入原始精度。当前未扣交易手续费与保证金，也未逐周配对买卖日期。${sampled ? '自动采集为定时采样，非全天逐笔成交极值。' : ''}${incompleteNote}</p>
        </div>`;
      }
    } else {
      calcBlock = `<div class="calc-box">
        <div class="calc-title">未纳入排名</div>
        <div class="calc-row"><span>${esc(reason)}</span></div>
        <p class="calc-foot">缺失日期不补 0；曲线只绘制已有记录。只有完全无记录、缺整组无法算出 A/B（周末无有效高价或工作日无有效低价）或 B = 0 时才不进入排行榜；不足窗口天数的型号已入榜并标注天数。</p>
      </div>`;
    }

    const strategy = state.strategy.get(item.id);
    const verdict = strategy ? '总榜第 ' + strategy.rank + ' 名 · ' +
      (strategy.live.qualified ? '推荐' : '观望') : '周末预测';
    const analysis = `<a class="strategy-link" href="/strategy?tax=${taxPctStr}&amp;item=${encodeURIComponent(item.id)}">${esc(verdict)}　查看预测与逐周盈亏 →</a>`;
    const intraday = state.dataset === 'moligod'
      ? `<price-timeline item="${escAttr(item.id)}"></price-timeline>` : '';
    $('#chart-content').innerHTML = `${head}${analysis}${intraday}${kpis}${warning}${weaponsBlock}${chartBlock}${calcBlock}`;
  }

  // ── 自动更新与口径弹窗 ───────────────────────────────────
  function renderSourceModal() {
    const area = $('#source-status-area');
    if (!area || !state.overview) return;
    const ov = state.overview;
    const m = ov.moligod || {};
    const ds = datasetByKey('moligod') || { stats: {}, available: false };

    let chip;
    if (m.running) chip = '<span class="chip chip-warn">后台同步中…</span>';
    else if (ds.available && m.enabled !== false) chip = '<span class="chip chip-ok">自动更新运行中</span>';
    else if (ds.available) chip = '<span class="chip chip-muted">有本地日线 · 定时同步已关闭</span>';
    else chip = `<span class="chip ${m.enabled === false ? 'chip-muted' : 'chip-warn'}">${m.enabled === false ? '自动同步已关闭' : '等待首次自动同步'}</span>`;

    const intervalText = `每 ${hoursOrMinutesLabel(m.poll_minutes || ds.sampling_interval_minutes || 360)}`;
    const nextRunText = m.enabled === false
      ? '已关闭自动同步'
      : m.next_run_at
        ? fmtBeijing(m.next_run_at)
        : m.running
          ? '正在执行本轮同步'
          : '待调度';

    const messages = [];
    if (m.last_run) {
      const last = m.last_run;
      messages.push(
        `<div class="live-message${last.status === 'error' ? ' is-error' : ''}">最近一轮：${fmtBeijing(last.finished_at || last.started_at)} · ${last.status === 'success' ? '成功' : '失败'} · ${esc(last.message || '—')}</div>`
      );
    } else {
      messages.push('<div class="live-message">尚未产生同步记录：服务启动后会在几秒内自动执行第一轮同步，全程后台完成，无需任何手动操作。</div>');
    }
    messages.push(
      `<div class="live-message">口径说明：直接采用上游按天聚合接口的每日最高价 / 最低价（不是定时采样极值），只入库已结束的完整自然日，默认取最近 30 个完整自然日（当前最新完整日为 ${esc(ds.max_date || '—')}）。${esc(ds.sampling_note || '')}</div>`
    );

    area.innerHTML = `<div class="live-panel">
      <div class="live-panel-head"><h3>每日最高 / 最低日线 · 服务端自动更新</h3>${chip}</div>
      <div class="live-status-grid">
        <div class="live-status-item"><span>更新方式</span><strong>后台定时自动同步（免手动）</strong></div>
        <div class="live-status-item"><span>同步间隔</span><strong>${intervalText}</strong></div>
        <div class="live-status-item"><span>下次自动同步</span><strong>${esc(nextRunText)}</strong></div>
        <div class="live-status-item"><span>最后同步成功</span><strong>${ds.last_updated ? fmtBeijing(ds.last_updated) : '—'}</strong></div>
        <div class="live-status-item"><span>本地完整日线</span><strong>${fmtInt(ds.stats?.daily_rows || 0)} 条</strong></div>
        <div class="live-status-item"><span>已收录型号</span><strong>${ds.stats?.items || 0} 款（口径可按前缀筛选）</strong></div>
      </div>
      <div class="live-message">日线数据区间：<strong>${esc(ds.min_date || '—')} ~ ${esc(ds.max_date || '—')}</strong>。跨天后上游生成新的完整日线，下一轮自动同步入库后，本页会在 30 秒内自动刷新榜单与曲线。</div>
      ${messages.join('')}
    </div>`;
  }

  // ── 弹窗基础 ─────────────────────────────────────────────
  const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
  function openModal(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    state.lastFocus = document.activeElement;
    state.openModalId = id;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    const focusTarget = modal.querySelector('.modal-close') || modal.querySelector(FOCUSABLE);
    setTimeout(() => { if (focusTarget) focusTarget.focus(); }, 30);
  }
  function closeModal(id = state.openModalId) {
    if (!id) return;
    const modal = document.getElementById(id);
    if (!modal) return;
    modal.hidden = true;
    state.openModalId = null;
    if (!document.querySelector('.modal-backdrop:not([hidden])')) document.body.classList.remove('modal-open');
    if (state.lastFocus && typeof state.lastFocus.focus === 'function') {
      try { state.lastFocus.focus(); } catch { /* ignore */ }
    }
  }

  function openSourceModal() {
    renderSourceModal();
    openModal('source-modal');
  }

  // ── 交互动作 ─────────────────────────────────────────────
  function selectItem(id, { scroll = false } = {}) {
    if (!id) return;
    state.selectedId = id;
    updateSelectionClasses();
    syncUrl();
    loadSeries({ scroll });
  }

  function clearFiltersAndReload() {
    state.q = '';
    state.caliber = '';
    state.grade = '';
    $('#search-input').value = '';
    $('#search-clear').hidden = true;
    loadLeaderboard({ keepSelection: true });
  }

  function onSearchInput() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      const value = $('#search-input').value.trim();
      if (value === state.q) return;
      state.q = value;
      loadLeaderboard({ keepSelection: true });
    }, 220);
  }

  async function applyCustomRange() {
    const s = $('#start-date').value;
    const e = $('#end-date').value;
    if (!isValidDateStr(s) || !isValidDateStr(e)) {
      updateRangeHint('请选择完整的开始日期和结束日期', true);
      return;
    }
    if (s > e) {
      updateRangeHint('开始日期不能晚于结束日期', true);
      return;
    }
    const span = diffDays(s, e) + 1;
    if (span > 366) {
      updateRangeHint(`自定义区间最长 366 天（当前 ${span} 天）`, true);
      return;
    }
    if (state.dataset === 'live' && e > state.overview.today_beijing) {
      updateRangeHint('自动采集模式的结束日期不能晚于今天（北京时间）', true);
      return;
    }
    const prev = { start: state.start, end: state.end, periodMode: state.periodMode };
    state.start = s;
    state.end = e;
    state.periodMode = 'custom';
    updatePeriodButtons();
    updateRangeHint();
    const ok = await loadLeaderboard({ keepSelection: true });
    if (!ok) {
      state.start = prev.start;
      state.end = prev.end;
      state.periodMode = prev.periodMode;
      $('#start-date').value = prev.start;
      $('#end-date').value = prev.end;
      updatePeriodButtons();
      updateRangeHint('区间应用失败，请检查日期或稍后重试', true);
    }
  }

  // ── 事件绑定 ─────────────────────────────────────────────
  function bindEvents() {
    // 搜索
    const searchInput = $('#search-input');
    searchInput.addEventListener('compositionstart', () => { isComposing = true; });
    searchInput.addEventListener('compositionend', () => { isComposing = false; onSearchInput(); });
    searchInput.addEventListener('input', () => {
      $('#search-clear').hidden = searchInput.value.length === 0;
      if (isComposing) return;
      onSearchInput();
    });
    $('#search-clear').addEventListener('click', () => {
      searchInput.value = '';
      $('#search-clear').hidden = true;
      clearTimeout(searchTimer);
      if (state.q) {
        state.q = '';
        loadLeaderboard({ keepSelection: true });
      }
      searchInput.focus();
    });

    // 时间区间
    $('#period-seg').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-preset]');
      if (!btn) return;
      const preset = btn.dataset.preset;
      if (preset === 'custom') {
        state.periodMode = 'custom';
        $('#custom-range').hidden = false;
        $('#start-date').value = state.start || '';
        $('#end-date').value = state.end || '';
        updatePeriodButtons();
        updateRangeHint();
        syncUrl();
        return;
      }
      setRangeFromPreset(preset);
      loadLeaderboard({ keepSelection: true });
    });
    $('#btn-apply-range').addEventListener('click', applyCustomRange);
    $('#start-date').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyCustomRange(); });
    $('#end-date').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyCustomRange(); });

    // 排序
    $('#sort-seg').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-sort]');
      if (!btn || btn.dataset.sort === state.sort) return;
      state.sort = btn.dataset.sort;
      updateSortButtons();
      loadLeaderboard({ keepSelection: true });
    });

    // 交易税开关与税率
    $('#tax-enabled').addEventListener('change', (e) => {
      state.taxEnabled = Boolean(e.target.checked);
      if (state.taxEnabled) {
        if (state.sort === 'rate') state.sort = 'net_rate';
        else if (state.sort === 'diff') state.sort = 'net_diff';
      } else {
        if (state.sort === 'net_rate') state.sort = 'rate';
        else if (state.sort === 'net_diff') state.sort = 'diff';
      }
      updateSortButtons();
      loadLeaderboard({ keepSelection: true });
    });
    $('#tax-rate-input').addEventListener('change', (e) => {
      const raw = String(e.target.value).trim();
      const val = Number(raw);
      if (raw === '' || !Number.isFinite(val) || val < 0 || val > 80) {
        showToast('扣税率请输入 0 ~ 80 之间的数字', 'error');
        e.target.value = fmtTaxNumber(state.taxRate);
        return;
      }
      state.taxRate = Math.round(val * 100) / 100;
      if (state.taxRate > 0 && !state.taxEnabled) {
        state.taxEnabled = true;
        if (state.sort === 'rate') state.sort = 'net_rate';
        else if (state.sort === 'diff') state.sort = 'net_diff';
      }
      updateSortButtons();
      loadLeaderboard({ keepSelection: true });
    });

    // 口径 / 等级筛选
    $('#caliber-filter').addEventListener('change', (e) => {
      state.caliber = e.target.value;
      loadLeaderboard({ keepSelection: true });
    });
    $('#grade-filter').addEventListener('change', (e) => {
      state.grade = e.target.value;
      loadLeaderboard({ keepSelection: true });
    });

    // 排行榜点击 / 键盘
    const onRankActivate = (e) => {
      const target = e.target.closest('[data-id]');
      if (!target) return;
      if (e.type === 'keydown') {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
      }
      selectItem(target.dataset.id, { scroll: window.innerWidth <= 1180 });
    };
    $('#rank-tbody').addEventListener('click', onRankActivate);
    $('#rank-tbody').addEventListener('keydown', onRankActivate);
    $('#mobile-list').addEventListener('click', onRankActivate);
    $('#missing-grid').addEventListener('click', onRankActivate);

    // 图表交互（事件委托，图表会随型号重绘）
    const chartContent = $('#chart-content');
    chartContent.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse') return;
      if (e.target.closest && e.target.closest('#chart-svg')) handleChartPointer(e);
    });
    chartContent.addEventListener('pointerdown', (e) => {
      const svg = e.target.closest && e.target.closest('#chart-svg');
      if (!svg) return;
      state.chartPinned = e.pointerType !== 'mouse';
      handleChartPointer(e);
    });
    chartContent.addEventListener('pointerout', (e) => {
      if (e.pointerType !== 'mouse' || state.chartPinned) return;
      const to = e.relatedTarget;
      if (!to || !to.closest || !to.closest('#chart-svg')) hideChartTooltip();
    });
    chartContent.addEventListener('click', (e) => {
      if (e.target.closest('#btn-back-to-list')) {
        $('#leaderboard').scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
    chartContent.addEventListener('keydown', (e) => {
      if (!e.target.closest || !e.target.closest('#chart-wrap')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); moveChartActive(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); moveChartActive(1); }
      else if (e.key === 'Escape') { hideChartTooltip(); }
    });
    document.addEventListener('pointerdown', (e) => {
      if (state.chartPinned && !(e.target.closest && e.target.closest('#chart-svg'))) hideChartTooltip();
    }, true);
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const tip = $('#chart-tooltip');
        if (state.activeIndex !== null && tip && !tip.hidden) positionTooltip(tip, state.activeIndex);
      }, 120);
    });

    // 弹窗：打开、关闭、ESC、焦点循环
    $('#btn-open-source').addEventListener('click', openSourceModal);
    document.addEventListener('click', (e) => {
      const closer = e.target.closest('[data-close-modal]');
      if (closer) {
        closeModal(closer.closest('.modal-backdrop').id);
        return;
      }
      if (e.target.classList && e.target.classList.contains('modal-backdrop')) {
        closeModal(e.target.id);
        return;
      }
      const clearBtn = e.target.closest('#btn-clear-filters');
      if (clearBtn) { clearFiltersAndReload(); return; }
      const resetBtn = e.target.closest('#btn-reset-range');
      if (resetBtn) { setRangeFromPreset('30'); loadLeaderboard({ keepSelection: true }); return; }
      const useRangeBtn = e.target.closest('#btn-use-data-range');
      if (useRangeBtn) {
        state.start = useRangeBtn.dataset.start;
        state.end = useRangeBtn.dataset.end;
        state.periodMode = 'custom';
        updatePeriodButtons();
        updateRangeHint();
        loadLeaderboard({ keepSelection: true });
        return;
      }
    });
    document.addEventListener('keydown', (e) => {
      if (!state.openModalId) return;
      if (e.key === 'Escape') { e.preventDefault(); closeModal(); return; }
      if (e.key === 'Tab') {
        const modal = document.getElementById(state.openModalId);
        if (!modal) return;
        const items = $$(FOCUSABLE, modal).filter((el) => !el.disabled && el.offsetParent !== null);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
  }

  // ── 启动 ─────────────────────────────────────────────────
  async function init() {
    bindEvents();
    try {
      state.overview = await api('/api/overview');
    } catch (err) {
      renderChartPlaceholder('无法加载网站数据', err.message || '请确认本地服务已启动。');
      const empty = $('#table-empty');
      empty.hidden = false;
      $('#table-scroll').hidden = true;
      empty.innerHTML = `<strong>无法连接服务</strong><span>${esc(err.message || '请确认本地服务已启动')}</span><a class="btn btn-dark btn-sm" href="/">重新加载</a>`;
      showToast(err.message || '加载失败', 'error');
      return;
    }

    const sp = new URLSearchParams(location.search);
    // 单一日线数据源：旧链接里的 ?dataset=snapshot / csv / live 一律忽略
    state.dataset = state.overview.default_dataset || 'moligod';
    const taxParam = sp.get('tax');
    if (taxParam !== null && taxParam.trim() !== '' && Number.isFinite(Number(taxParam)) && Number(taxParam) >= 0 && Number(taxParam) <= 80) {
      state.taxRate = Math.round(Number(taxParam) * 100) / 100;
      state.taxEnabled = state.taxRate > 0;
    } else {
      state.taxEnabled = true;
      state.taxRate = 13;
    }
    const sortParam = sp.get('sort');
    if (state.taxEnabled) state.sort = (sortParam === 'diff' || sortParam === 'net_diff') ? 'net_diff' : 'net_rate';
    else state.sort = (sortParam === 'diff' || sortParam === 'net_diff') ? 'diff' : 'rate';
    state.q = (sp.get('q') || '').slice(0, 80);
    state.caliber = (sp.get('caliber') || '').slice(0, 40);
    const gp = sp.get('grade');
    state.grade = /^\d+$/.test(gp || '') && Number(gp) >= 0 && Number(gp) <= 6 ? gp : '';
    state.selectedId = sp.get('item') || null;
    $('#search-input').value = state.q;
    $('#search-clear').hidden = state.q.length === 0;

    const rangeParam = sp.get('range');
    const qs = sp.get('start');
    const qe = sp.get('end');
    if (rangeParam === 'custom' && isValidDateStr(qs) && isValidDateStr(qe) && qs <= qe && diffDays(qs, qe) + 1 <= 366) {
      state.periodMode = 'custom';
      state.start = qs;
      state.end = qe;
    } else if (['7', '14', '30'].includes(rangeParam)) {
      setRangeFromPreset(rangeParam);
    } else {
      setRangeFromPreset('30');
    }

    await loadLeaderboard({ initial: true, keepSelection: true });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshOverview();
    });

    // 定时检查后台自动同步状态；发现新日线入库时自动刷新榜单与曲线
    setInterval(() => {
      if (document.hidden) return;
      refreshOverview({ silent: true });
    }, 30000);

    // 弹窗打开且 MOLIGOD 正在同步时加快轮询，完成后立即反馈结果
    setInterval(() => {
      if (document.hidden || state.openModalId !== 'source-modal') return;
      if (state.overview && state.overview.moligod && state.overview.moligod.running) {
        refreshOverview({ silent: true });
      }
    }, 3000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

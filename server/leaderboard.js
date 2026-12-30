'use strict';

const {
  isValidDate,
  addDays,
  diffDays,
  eachDate,
  weekdayName,
  isWeekend,
  countPeriod,
} = require('./dates');
const { beijingDate, beijingIso } = require('./time');
const { completedWindows, referencePrice } = require('./trading-days');
const { typicalSpreads, computeRanking, buildSeries, isValidPrice, compareId, compareRanked } = require('./ranking');
const { HttpError } = require('./errors');

const DATASET_KEYS = ['snapshot', 'csv', 'live', 'moligod'];
const DEFAULT_RANGE_DAYS = 30;
const MAX_RANGE_DAYS = 366;

function parseMeta(json) {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function getDatasetRow(db, key) {
  if (!DATASET_KEYS.includes(key)) {
    throw new HttpError(400, 'INVALID_DATASET', `不支持的数据源：${key}`);
  }
  const row = db.prepare('SELECT * FROM datasets WHERE key = ?').get(key);
  if (!row) {
    if (key === 'csv') {
      throw new HttpError(404, 'DATASET_NOT_AVAILABLE', 'CSV 数据尚未导入，请先导入每日行情 CSV');
    }
    if (key === 'live') {
      throw new HttpError(404, 'DATASET_NOT_AVAILABLE', '自动采集尚未产生数据，请先配置 ORZICE_API_TOKEN 并完成采集');
    }
    if (key === 'moligod') {
      throw new HttpError(404, 'DATASET_NOT_AVAILABLE', 'MOLIGOD 日线尚未同步完成：服务端正在自动同步，请稍候刷新');
    }
    throw new HttpError(404, 'DATASET_NOT_AVAILABLE', '历史快照尚未载入');
  }
  return row;
}

function labelsFor(dataset) {
  const sampled = dataset.price_basis === 'sampled_extreme';
  if (sampled) {
    return {
      sampled: true,
      low_mean: '周一至周五采样低价均值',
      high_mean: '周末采样最高价均值',
      low_mean_short: '工作采样低价均值',
      high_mean_short: '周末采样高价均值',
      high: '采样最高价',
      low: '采样最低价',
      high_short: '采样最高',
      low_short: '采样最低',
      basis_note: '定时采样最高价/最低价，非全天逐笔成交极值',
    };
  }
  if (dataset.mode === 'moligod') {
    return {
      sampled: false,
      low_mean: '周一至周五买价中位数',
      high_mean: '周末卖价中位数',
      low_mean_short: '买价中位数',
      high_mean_short: '卖价中位数',
      high: '每日最高价',
      low: '每日最低价',
      high_short: '最高价',
      low_short: '最低价',
      basis_note: 'MOLIGOD 聚合日线（非本站采样）',
    };
  }
  return {
    sampled: false,
    low_mean: '周一至周五最低价均值',
    high_mean: '周末最高价均值',
    low_mean_short: '工作日低价均值',
    high_mean_short: '周末高价均值',
    high: '每日最高价',
    low: '每日最低价',
    high_short: '最高价',
    low_short: '最低价',
    basis_note: '每日最高价/最低价',
  };
}

function formatSyncInterval(minutes) {
  const m = Number(minutes) || 360;
  return m % 60 === 0 ? `${m / 60} 小时` : `${m} 分钟`;
}

function natureLabel(dataset) {
  if (dataset.mode === 'snapshot') return '历史快照 · 非实时';
  if (dataset.mode === 'csv') return 'CSV 导入 · 历史日线';
  if (dataset.mode === 'moligod') return `MOLIGOD 日线 · 每 ${formatSyncInterval(dataset.sampling_interval_minutes)}同步`;
  return `自动采集 · 每 ${dataset.sampling_interval_minutes || '?'} 分钟采样`;
}

function samplingNote(dataset) {
  if (dataset.mode === 'moligod') {
    return `来自 MOLIGOD（moligod.com）按天聚合接口的每日最高/最低价（非本站采样极值），服务端每 ${formatSyncInterval(dataset.sampling_interval_minutes)}自动同步一次；只保留已完结自然日，默认取最近 30 个完整自然日。该接口未提供公开授权，仅限本地个人参考，请勿用于公网展示。`;
  }
  if (dataset.mode !== 'live') return null;
  const minutes = dataset.sampling_interval_minutes || '?';
  return `服务端每 ${minutes} 分钟请求一次 item_price_all（当前最低在售价），按北京时间聚合为“采样最高价 / 采样最低价”；不是全天逐笔成交极值。当日数据未完结，默认统计最近 30 个完整自然日（截止北京时间昨日）。`;
}

function publicDataset(dataset) {
  return {
    key: dataset.key,
    label: dataset.label,
    mode: dataset.mode,
    source_name: dataset.source_name,
    source_url: dataset.source_url || null,
    description: dataset.description || '',
    price_basis: dataset.price_basis,
    sampling_interval_minutes: dataset.sampling_interval_minutes ?? null,
    cutoff_date: dataset.cutoff_date || null,
    last_updated: dataset.updated_at || null,
    nature: natureLabel(dataset),
    sampling_note: samplingNote(dataset),
  };
}

function resolvePeriod(dataset, { start, end } = {}, { now = new Date() } = {}) {
  const today = beijingDate(now);
  const isLive = dataset.mode === 'live';
  const defaultEnd = isLive ? addDays(today, -1) : (dataset.cutoff_date || today);
  const maxDate = isLive ? today : (dataset.cutoff_date || today);

  let s;
  let e;
  let isDefault = false;

  if (!start && !end) {
    e = defaultEnd;
    s = addDays(e, -(DEFAULT_RANGE_DAYS - 1));
    isDefault = true;
  } else {
    if (!start || !end) {
      throw new HttpError(400, 'MISSING_DATE', '自定义日期范围必须同时提供开始日期和结束日期');
    }
    if (!isValidDate(start)) {
      throw new HttpError(400, 'INVALID_DATE', `开始日期无效：${start}（应为 YYYY-MM-DD）`);
    }
    if (!isValidDate(end)) {
      throw new HttpError(400, 'INVALID_DATE', `结束日期无效：${end}（应为 YYYY-MM-DD）`);
    }
    if (start > end) {
      throw new HttpError(400, 'INVALID_RANGE', '开始日期不能晚于结束日期');
    }
    const span = diffDays(start, end) + 1;
    if (span > MAX_RANGE_DAYS) {
      throw new HttpError(400, 'RANGE_TOO_LONG', `自定义区间最长 ${MAX_RANGE_DAYS} 天（当前 ${span} 天）`);
    }
    if (isLive && end > today) {
      throw new HttpError(400, 'FUTURE_DATE', '自动采集模式的结束日期不能晚于今天（北京时间）');
    }
    s = start;
    e = end;
  }

  const counts = countPeriod(s, e);
  const defaultStart = addDays(defaultEnd, -(DEFAULT_RANGE_DAYS - 1));
  const includesIncompleteDay = isLive && today >= s && today <= e;

  return {
    start: s,
    end: e,
    days: counts.days,
    weekdays: counts.weekdays,
    weekend_days: counts.weekend_days,
    default_end: defaultEnd,
    default_start: defaultStart,
    default_range: { start: defaultStart, end: defaultEnd },
    cutoff_date: dataset.cutoff_date || null,
    max_date: maxDate,
    is_default: isDefault,
    includes_incomplete_day: includesIncompleteDay,
    incomplete_dates: includesIncompleteDay ? [today] : [],
    today_beijing: today,
  };
}

function normalizeFilters({ q, caliber, grade } = {}) {
  let query = q === undefined || q === null ? '' : String(q).trim();
  if (query.length > 80) {
    throw new HttpError(400, 'QUERY_TOO_LONG', '搜索关键词最长 80 个字符');
  }
  let caliberValue = caliber === undefined || caliber === null ? '' : String(caliber).trim();
  if (caliberValue.length > 40) {
    throw new HttpError(400, 'INVALID_FILTER', '口径筛选值过长');
  }
  let gradeValue = null;
  if (grade !== undefined && grade !== null && String(grade).trim() !== '') {
    const g = String(grade).trim();
    if (!/^\d+$/.test(g) || Number(g) < 0 || Number(g) > 6) {
      throw new HttpError(400, 'INVALID_FILTER', '弹药等级筛选值必须为 0~6 的整数');
    }
    gradeValue = Number(g);
  }
  return { q: query, caliber: caliberValue, grade: gradeValue };
}

function matchesFilters(item, filters) {
  if (filters.q) {
    const needle = filters.q.toLowerCase();
    const name = String(item.name || '').toLowerCase();
    const id = String(item.id || '').toLowerCase();
    if (!name.includes(needle) && !id.includes(needle)) return false;
  }
  if (filters.caliber && item.caliber !== filters.caliber) return false;
  if (filters.grade !== null) {
    if (item.ammo_grade === null || item.ammo_grade === undefined) return false;
    if (Number(item.ammo_grade) !== filters.grade) return false;
  }
  return true;
}

function loadItems(db, datasetKey) {
  const rows = db
    .prepare(
      `SELECT item_id, name, caliber, ammo_grade, source_url
       FROM items WHERE dataset_key = ? AND in_source = 1`
    )
    .all(datasetKey);
  return rows.map((r) => ({
    id: String(r.item_id),
    name: r.name,
    caliber: r.caliber ?? null,
    ammo_grade: r.ammo_grade === null || r.ammo_grade === undefined ? null : Number(r.ammo_grade),
    source_url: r.source_url ?? null,
  }));
}

function addPrice(prices, itemId, date, high, low) {
  const id = String(itemId);
  let byDate = prices.get(id);
  if (!byDate) {
    byDate = new Map();
    prices.set(id, byDate);
  }
  byDate.set(date, { high, low });
}

function loadPrices(db, dataset, start, end) {
  const prices = new Map();
  if (dataset.mode === 'live') {
    const rows = db
      .prepare(
        `SELECT item_id, date, high, low FROM live_daily
         WHERE date >= ? AND date <= ?`
      )
      .all(start, end);
    for (const r of rows) addPrice(prices, r.item_id, r.date, r.high, r.low);
  } else {
    const rows = db
      .prepare(
        `SELECT item_id, date, high, low FROM daily_prices
         WHERE dataset_key = ? AND date >= ? AND date <= ?`
      )
      .all(dataset.key, start, end);
    for (const r of rows) addPrice(prices, r.item_id, r.date, r.high, r.low);
  }
  return prices;
}

function loadItemPrices(db, dataset, itemId, start, end) {
  const prices = new Map();
  let rows;
  if (dataset.mode === 'live') {
    rows = db
      .prepare(
        `SELECT item_id, date, high, low FROM live_daily
         WHERE item_id = ? AND date >= ? AND date <= ?`
      )
      .all(itemId, start, end);
  } else {
    rows = db
      .prepare(
        `SELECT item_id, date, high, low FROM daily_prices
         WHERE dataset_key = ? AND item_id = ? AND date >= ? AND date <= ?`
      )
      .all(dataset.key, itemId, start, end);
  }
  for (const r of rows) addPrice(prices, r.item_id, r.date, r.high, r.low);
  return prices;
}

function normalizeSort(sort, taxPercent = 0) {
  if (sort === undefined || sort === null || sort === '') return taxPercent > 0 ? 'net_rate' : 'rate';
  if (sort === 'rate' || sort === 'diff' || sort === 'net_rate' || sort === 'net_diff') return sort;
  throw new HttpError(400, 'INVALID_SORT', '排序方式仅支持 rate（价差率）、diff（每发均价差）、net_rate（净价差率）或 net_diff（每发净价差）');
}

function normalizeTax(tax) {
  if (tax === undefined || tax === null || String(tax).trim() === '') return 0;
  const str = String(tax).trim();
  if (!/^(\d+(\.\d+)?|\.\d+)$/.test(str)) {
    throw new HttpError(400, 'INVALID_TAX', '交易扣税率必须是 0~80 之间的数字（单位 %，例如 13 表示扣 13%）');
  }
  const pct = Number(str);
  if (!Number.isFinite(pct) || pct < 0 || pct > 80) {
    throw new HttpError(400, 'INVALID_TAX', '交易扣税率必须在 0~80% 之间');
  }
  return pct;
}

function buildFacets(items) {
  const calibers = [...new Set(items.map((i) => i.caliber).filter((v) => v !== null && v !== ''))].sort(
    (a, b) => a.localeCompare(b, 'zh-CN')
  );
  const grades = [
    ...new Set(
      items
        .map((i) => i.ammo_grade)
        .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)))
        .map(Number)
    ),
  ].sort((a, b) => a - b);
  return {
    calibers,
    grades,
    has_metadata: calibers.length > 0 || grades.length > 0,
  };
}

function buildLeaderboard(db, params = {}, { now = new Date(), windows } = {}) {
  const datasetKey = params.dataset || 'snapshot';
  const dataset = getDatasetRow(db, datasetKey);
  const period = resolvePeriod(dataset, params, { now });
  const taxPercent = normalizeTax(params.tax);
  const sort = normalizeSort(params.sort, taxPercent);
  const filters = normalizeFilters(params);

  const items = loadItems(db, dataset.key);
  const prices = loadPrices(db, dataset, period.start, period.end);
  const input = { items, prices, start: period.start, end: period.end };
  const result = dataset.mode === 'moligod'
    ? typicalSpreads({ ...input, windows: windows ?? completedWindows(db, beijingDate(now)) })
    : computeRanking(input);

  // 卖方交易税估算：税后到手 A_net = A × (1 - t)，买方成本 B 不变
  // 原始 high_mean / low_mean / diff / rate 始终保留原毛价差口径
  const taxRate = taxPercent / 100;
  const retention = 1 - taxRate;
  for (const row of result.ranked) {
    const netHigh = row.high_mean * retention;
    const netDiff = netHigh - row.low_mean;
    row.net_high_mean = netHigh;
    row.net_diff = netDiff;
    row.net_rate = (netDiff / row.low_mean) * 100;
    row.net_profitable = netDiff > 0;
  }
  result.ranked.sort(compareRanked(sort));
  result.ranked.forEach((row, index) => {
    row.rank = index + 1;
  });

  // 让“没有任何记录”的原因更具体：初始快照的 32 款只有型号/编号；自动采集可能尚未采到该型号
  if (dataset.mode === 'snapshot' || dataset.mode === 'live') {
    const hasAnyStmt = dataset.mode === 'snapshot'
      ? db.prepare(`SELECT 1 AS x FROM daily_prices WHERE dataset_key = 'snapshot' AND item_id = ? LIMIT 1`)
      : db.prepare(`SELECT 1 AS x FROM live_daily WHERE item_id = ? LIMIT 1`);
    for (const item of result.missing) {
      if (item.reason_code !== 'NO_RECORDS') continue;
      const hasAny = hasAnyStmt.get(item.id);
      if (!hasAny) {
        item.reason = dataset.mode === 'snapshot'
          ? '统计期内没有任何行情记录（原快照仅登记型号与编号，未提供价格）'
          : '统计期内没有任何采样记录（该型号尚未被采集到）';
      }
    }
  }

  const facets = buildFacets(items);
  const filteredRanked = result.ranked.filter((item) => matchesFilters(item, filters));
  const filteredMissing = result.missing.filter((item) => matchesFilters(item, filters));
  const isFiltered = Boolean(filters.q || filters.caliber || filters.grade !== null);

  return {
    dataset: publicDataset(dataset),
    labels: labelsFor(dataset),
    period,
    filters,
    sort,
    tax: {
      enabled: taxPercent > 0,
      percent: taxPercent,
      rate: taxRate,
      retention,
      break_even_gross_percent: taxRate < 1 ? (taxRate / (1 - taxRate)) * 100 : null,
      note: taxPercent > 0
        ? `按综合扣税率 ${taxPercent}% 估算卖方税后到手（约 3% 上架保证金 + 10% 交易手续费，假设挂单一次售出且未触发偏离参考价的惩罚费率）；未计入流拍重挂损耗与实际成交价回落，也未逐周配对买卖日期。`
        : '未扣交易税（毛价差口径）',
    },
    facets,
    items: filteredRanked,
    missing: filteredMissing,
    summary: {
      ranked_count: filteredRanked.length,
      ranked_total: result.ranked.length,
      partial_count: filteredRanked.filter((i) => i.partial).length,
      partial_total: result.ranked.filter((i) => i.partial).length,
      profitable_count: filteredRanked.filter((i) => i.net_profitable).length,
      profitable_total: result.ranked.filter((i) => i.net_profitable).length,
      missing_count: filteredMissing.length,
      missing_total: result.missing.length,
      total_count: items.length,
      filtered: isFiltered,
      last_updated: dataset.updated_at,
      last_updated_kind:
        dataset.mode === 'live'
          ? 'last_collect'
          : dataset.mode === 'csv'
            ? 'last_import'
            : dataset.mode === 'moligod'
              ? 'last_sync'
              : 'snapshot_loaded',
    },
  };
}

function getItemSeries(db, params = {}, { now = new Date() } = {}) {
  const datasetKey = params.dataset || 'snapshot';
  const dataset = getDatasetRow(db, datasetKey);
  const period = resolvePeriod(dataset, params, { now });
  const itemId = String(params.itemId ?? '').trim();
  if (!itemId) throw new HttpError(400, 'MISSING_ITEM', '缺少物品编号');

  const itemRow = db
    .prepare(
      `SELECT item_id, name, caliber, ammo_grade, source_url
       FROM items WHERE dataset_key = ? AND item_id = ? AND in_source = 1`
    )
    .get(dataset.key, itemId);
  if (!itemRow) {
    throw new HttpError(404, 'ITEM_NOT_FOUND', `数据源中不存在物品编号 ${itemId}`);
  }

  const prices = loadItemPrices(db, dataset, itemId, period.start, period.end);
  const built = buildSeries({ itemId, prices, start: period.start, end: period.end });
  const today = beijingDate(now);
  const typical = dataset.mode === 'moligod';
  const samples = typical ? completedWindows(db, today).get(itemId) : null;
  const series = built.series.map((point) => ({
    ...point,
    ...(typical ? spreadFields(point.date, point.high, point.low, samples?.get(point.date)) : {}),
    is_incomplete_day: dataset.mode === 'live' && point.date === today,
  }));

  return {
    dataset: publicDataset(dataset),
    labels: labelsFor(dataset),
    item: {
      id: itemId,
      name: itemRow.name,
      caliber: itemRow.caliber ?? null,
      ammo_grade: itemRow.ammo_grade === null || itemRow.ammo_grade === undefined ? null : Number(itemRow.ammo_grade),
      source_url: itemRow.source_url ?? null,
    },
    period,
    series,
    summary: {
      total_days: period.days,
      complete_days: built.complete_days,
      days_with_any: built.days_with_any,
      missing_days: period.days - built.complete_days,
      has_data: built.days_with_any > 0,
    },
  };
}

function spreadFields(date, high, low, sample) {
  const price = referencePrice(date, high, low, sample);
  return { ...price, windowLow: sample?.low, windowStep: sample?.step, participates: price.reference === null ? null : price.side };
}

function getDailyExport(db, params = {}, { now = new Date() } = {}) {
  const datasetKey = params.dataset || 'snapshot';
  const dataset = getDatasetRow(db, datasetKey);
  const period = resolvePeriod(dataset, params, { now });
  const filters = normalizeFilters(params);
  const allItems = loadItems(db, dataset.key);
  const items = allItems.filter((item) => matchesFilters(item, filters)).sort((a, b) => {
    const byName = String(a.name).localeCompare(String(b.name), 'zh-CN');
    return byName || compareId(a.id, b.id);
  });
  const prices = loadPrices(db, dataset, period.start, period.end);
  const dates = eachDate(period.start, period.end);
  const windows = dataset.mode === 'moligod' ? completedWindows(db, beijingDate(now)) : null;
  const rows = [];

  for (const date of dates) {
    const weekend = isWeekend(date);
    const weekday = weekdayName(date);
    for (const item of items) {
      const rec = prices.get(item.id)?.get(date);
      const sample = windows?.get(item.id)?.get(date);
      const high = isValidPrice(rec?.high) ? rec.high : null;
      const low = isValidPrice(rec?.low) ? rec.low : null;
      if (high === null && low === null && !sample) continue;
      rows.push({
        date,
        weekday,
        item_id: item.id,
        name: item.name,
        high,
        low,
        is_weekend: weekend,
        ...(windows ? spreadFields(date, high, low, sample) : {
          participates: weekend ? (high !== null ? 'high' : null) : (low !== null ? 'low' : null),
        }),
        caliber: item.caliber,
        ammo_grade: item.ammo_grade,
      });
    }
  }

  return {
    dataset: publicDataset(dataset),
    labels: labelsFor(dataset),
    period,
    filters,
    rows,
    summary: {
      row_count: rows.length,
      item_count: items.length,
      date_count: dates.length,
    },
  };
}

function datasetStats(db, key, mode) {
  if (mode === 'live') {
    const itemCount = Number(
      db.prepare(`SELECT COUNT(*) AS n FROM items WHERE dataset_key = 'live' AND in_source = 1`).get().n
    );
    const daily = db
      .prepare(
        `SELECT COUNT(*) AS rows_count, MIN(date) AS min_date, MAX(date) AS max_date
         FROM live_daily`
      )
      .get();
    const ticks = Number(db.prepare(`SELECT COUNT(*) AS n FROM live_ticks`).get().n);
    return {
      items: itemCount,
      daily_rows: Number(daily.rows_count),
      min_date: daily.min_date || null,
      max_date: daily.max_date || null,
      ticks,
    };
  }
  const itemCount = Number(
    db.prepare(`SELECT COUNT(*) AS n FROM items WHERE dataset_key = ? AND in_source = 1`).get(key).n
  );
  const daily = db
    .prepare(
      `SELECT COUNT(*) AS rows_count, MIN(date) AS min_date, MAX(date) AS max_date
       FROM daily_prices WHERE dataset_key = ?`
    )
    .get(key);
  return {
    items: itemCount,
    daily_rows: Number(daily.rows_count),
    min_date: daily.min_date || null,
    max_date: daily.max_date || null,
  };
}

function publicRun(run) {
  if (!run) return null;
  return {
    id: Number(run.id),
    started_at: run.started_at,
    finished_at: run.finished_at || null,
    status: run.status,
    message: run.message || '',
    fetched_count: Number(run.fetched_count || 0),
    inserted_ticks: Number(run.inserted_ticks || 0),
    skipped_invalid: Number(run.skipped_invalid || 0),
    skipped_stale: Number(run.skipped_stale || 0),
    trigger_type: run.trigger_type || 'scheduled',
  };
}

function getLatestRun(db) {
  return publicRun(db.prepare('SELECT * FROM collection_runs ORDER BY id DESC LIMIT 1').get());
}

function getLastSuccessRun(db) {
  return publicRun(
    db.prepare(`SELECT * FROM collection_runs WHERE status = 'success' ORDER BY id DESC LIMIT 1`).get()
  );
}

function buildLiveStatus(db, liveConfig, scheduler, today) {
  const baseStatus = scheduler ? scheduler.getStatus() : null;
  const pollMinutes = liveConfig.pollMinutes;
  const todaySamples = Number(
    db.prepare(`SELECT COALESCE(SUM(samples), 0) AS n FROM live_daily WHERE date = ?`).get(today).n
  );
  const itemCount = Number(
    db.prepare(`SELECT COUNT(*) AS n FROM items WHERE dataset_key = 'live' AND in_source = 1`).get().n
  );
  const tickCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM live_ticks`).get().n);
  const dailyRows = Number(db.prepare(`SELECT COUNT(*) AS n FROM live_daily`).get().n);

  const base = {
    configured: Boolean(liveConfig.configured),
    enabled: Boolean(liveConfig.enabled && liveConfig.configured),
    token_env: 'ORZICE_API_TOKEN',
    config_error: liveConfig.configError || null,
    poll_minutes: pollMinutes,
    sampling_interval_minutes: pollMinutes,
    manual_cooldown_seconds: liveConfig.manualCooldownSeconds,
    running: false,
    next_run_at: null,
    last_run: getLatestRun(db),
    last_success_at: getLastSuccessRun(db)?.finished_at || null,
    meta_synced_at: null,
    today_beijing: today,
    today_samples: todaySamples,
    today_incomplete: true,
    total_ticks: tickCount,
    daily_rows: dailyRows,
    item_count: itemCount,
    price_field_note:
      'item_price_all.price 为当前价格（最低在售价）；本系统定时采样后聚合为“采样最高价 / 采样最低价”，不代表全天逐笔成交极值。',
    sampling_note: `每 ${pollMinutes} 分钟采样一次（北京时间按自然日聚合）；当天数据未完结，默认统计最近 30 个完整自然日（截止北京时间昨日）。`,
  };
  if (baseStatus) Object.assign(base, baseStatus, { sampling_interval_minutes: pollMinutes, sampling_note: base.sampling_note, price_field_note: base.price_field_note });
  const metaRow = db.prepare(`SELECT value FROM meta WHERE key = 'live_meta_synced_at'`).get();
  base.meta_synced_at = metaRow ? metaRow.value : base.meta_synced_at;
  return base;
}

function getOverview(db, { scheduler = null, moligodScheduler = null, config = null, now = new Date() } = {}) {
  const today = beijingDate(now);
  const yesterday = addDays(today, -1);
  const liveConfig = config?.live || {
    configured: false,
    enabled: false,
    configError: null,
    pollMinutes: 10,
    manualCooldownSeconds: 30,
  };

  const datasets = [];

  // 1) 历史快照
  const snapshotRow = db.prepare(`SELECT * FROM datasets WHERE key = 'snapshot'`).get();
  if (snapshotRow) {
    const stats = datasetStats(db, 'snapshot', 'snapshot');
    const cutoff = snapshotRow.cutoff_date || stats.max_date || today;
    datasets.push({
      ...publicDataset(snapshotRow),
      available: true,
      cutoff_date: cutoff,
      default_end: cutoff,
      max_date: cutoff,
      min_date: stats.min_date,
      stats,
      meta: parseMeta(snapshotRow.meta_json),
    });
  } else {
    datasets.push({
      key: 'snapshot',
      label: '历史快照',
      mode: 'snapshot',
      available: false,
      source_name: '小涛查 / 三角洲数据帝（用户提供的历史快照）',
      source_url: 'https://orzice.com/v/ammo',
      description: '尚未载入历史快照',
      price_basis: 'daily_extreme',
      sampling_interval_minutes: null,
      cutoff_date: null,
      default_end: null,
      max_date: null,
      min_date: null,
      last_updated: null,
      nature: '历史快照 · 非实时',
      sampling_note: null,
      stats: { items: 0, daily_rows: 0, min_date: null, max_date: null },
      meta: {},
    });
  }

  // 2) CSV 导入
  const csvRow = db.prepare(`SELECT * FROM datasets WHERE key = 'csv'`).get();
  if (csvRow) {
    const stats = datasetStats(db, 'csv', 'csv');
    const available = stats.daily_rows > 0;
    datasets.push({
      ...publicDataset(csvRow),
      available,
      cutoff_date: available ? csvRow.cutoff_date || stats.max_date : null,
      default_end: available ? csvRow.cutoff_date || stats.max_date : null,
      max_date: available ? csvRow.cutoff_date || stats.max_date : null,
      min_date: stats.min_date,
      stats,
      meta: parseMeta(csvRow.meta_json),
    });
  } else {
    datasets.push({
      key: 'csv',
      label: 'CSV 导入',
      mode: 'csv',
      available: false,
      source_name: '用户导入的 CSV 历史日线',
      source_url: null,
      description: '通过 CSV 导入每日最高价/最低价（历史数据），可选口径与弹药等级列。',
      price_basis: 'daily_extreme',
      sampling_interval_minutes: null,
      cutoff_date: null,
      default_end: null,
      max_date: null,
      min_date: null,
      last_updated: null,
      nature: 'CSV 导入 · 历史日线',
      sampling_note: null,
      stats: { items: 0, daily_rows: 0, min_date: null, max_date: null },
      meta: {},
    });
  }

  // 3) 自动采集（实时采样）
  const liveRow = db.prepare(`SELECT * FROM datasets WHERE key = 'live'`).get();
  const liveStats = datasetStats(db, 'live', 'live');
  const liveAvailable = liveStats.daily_rows > 0;
  const completeCutoffRow = db
    .prepare(`SELECT MAX(date) AS d FROM live_daily WHERE date < ?`)
    .get(today);
  const completeCutoff = completeCutoffRow?.d || null;
  const liveStatus = buildLiveStatus(db, liveConfig, scheduler, today);
  const liveDataset = {
    key: 'live',
    label: '自动采集',
    mode: 'live',
    available: liveAvailable,
    source_name: liveRow?.source_name || 'Orzice 开放平台 · item_price_all（定时采样）',
    source_url: liveRow?.source_url || 'https://orzice.com/v/ammo',
    description:
      liveRow?.description ||
      `服务端每 ${liveConfig.pollMinutes} 分钟采样 item_price_all 的当前最低在售价，按北京时间聚合为采样最高价/采样最低价。`,
    price_basis: 'sampled_extreme',
    sampling_interval_minutes: liveConfig.pollMinutes,
    cutoff_date: completeCutoff,
    default_end: yesterday,
    max_date: today,
    min_date: liveStats.min_date,
    last_updated: liveStatus.last_success_at || liveRow?.updated_at || null,
    nature: `自动采集 · 每 ${liveConfig.pollMinutes} 分钟采样`,
    sampling_note: liveStatus.sampling_note,
    stats: {
      items: liveStats.items,
      daily_rows: liveStats.daily_rows,
      min_date: liveStats.min_date,
      max_date: liveStats.max_date,
      ticks: liveStats.ticks,
    },
    meta: liveRow ? parseMeta(liveRow.meta_json) : {},
  };
  datasets.push(liveDataset);

  // 4) MOLIGOD 聚合日线（本地个人参考，独立于历史快照）
  const moligodConfig = config?.moligod || { enabled: true, pollMinutes: 360 };
  const moligodRow = db.prepare(`SELECT * FROM datasets WHERE key = 'moligod'`).get();
  const moligodStats = datasetStats(db, 'moligod', 'moligod');
  const moligodAvailable = moligodStats.daily_rows > 0;
  const moligodStatus = moligodScheduler
    ? moligodScheduler.getStatus()
    : {
        enabled: Boolean(moligodConfig.enabled),
        poll_minutes: moligodConfig.pollMinutes || 360,
        manual_cooldown_seconds: 60,
        running: false,
        scheduler_started: false,
        next_run_at: null,
        last_run: null,
        last_success_at: null,
      };
  const moligodMeta = moligodRow ? parseMeta(moligodRow.meta_json) : {};
  datasets.push({
    key: 'moligod',
    label: moligodRow?.label || 'MOLIGOD 日线',
    mode: 'moligod',
    available: moligodAvailable,
    source_name: moligodRow?.source_name || 'MOLIGOD 攻略数据站（moligod.com）',
    source_url: moligodRow?.source_url || 'https://moligod.com/',
    description:
      moligodRow?.description ||
      `MOLIGOD 聚合日线，每 ${formatSyncInterval(moligodConfig.pollMinutes)}同步一次，仅限本地个人参考。`,
    price_basis: 'provider_daily',
    sampling_interval_minutes: moligodConfig.pollMinutes || 360,
    cutoff_date: moligodAvailable ? moligodStats.max_date : null,
    default_end: moligodAvailable ? moligodStats.max_date : yesterday,
    max_date: moligodAvailable ? moligodStats.max_date : null,
    min_date: moligodAvailable ? moligodStats.min_date : null,
    last_updated: moligodAvailable ? moligodRow?.updated_at || moligodStatus.last_success_at : null,
    nature: moligodAvailable
      ? natureLabel({
          mode: 'moligod',
          sampling_interval_minutes: moligodConfig.pollMinutes || 360,
        })
      : 'MOLIGOD 日线 · 待同步',
    sampling_note:
      `数据来自 MOLIGOD 按天聚合的每日最高/最低，服务端每 ${formatSyncInterval(moligodConfig.pollMinutes)}自动同步一次；非授权接口、未提供等级字段，仅限本地个人参考。`,
    stats: moligodStats,
    meta: moligodMeta,
  });

  const allowedDatasets = Array.isArray(config?.site?.enabledDatasets) ? config.site.enabledDatasets : null;
  const visibleDatasets = allowedDatasets ? datasets.filter((d) => allowedDatasets.includes(d.key)) : datasets;

  const findAvailable = (key) => visibleDatasets.find((d) => d.key === key)?.available;
  let defaultDataset;
  if (allowedDatasets) {
    const preferred = config?.site?.defaultDataset;
    if (preferred && visibleDatasets.some((d) => d.key === preferred)) {
      defaultDataset = preferred;
    } else {
      defaultDataset = (visibleDatasets.find((d) => d.available) || visibleDatasets[0] || {}).key || 'moligod';
    }
  } else {
    defaultDataset = findAvailable('snapshot')
      ? 'snapshot'
      : findAvailable('csv')
        ? 'csv'
        : findAvailable('live')
          ? 'live'
          : findAvailable('moligod')
            ? 'moligod'
            : 'snapshot';
  }

  const orziceEnabled = !config?.site || config.site.enableOrziceCollect !== false;

  return {
    server_time: now.toISOString(),
    beijing_time: beijingIso(now),
    today_beijing: today,
    default_dataset: defaultDataset,
    datasets: visibleDatasets,
    live: orziceEnabled ? liveStatus : { ...liveStatus, enabled: false, running: false },
    moligod: moligodStatus,
  };
}

module.exports = {
  DATASET_KEYS,
  DEFAULT_RANGE_DAYS,
  MAX_RANGE_DAYS,
  parseMeta,
  labelsFor,
  publicDataset,
  resolvePeriod,
  normalizeFilters,
  normalizeSort,
  normalizeTax,
  getDatasetRow,
  loadItems,
  loadPrices,
  matchesFilters,
  buildLeaderboard,
  getItemSeries,
  getDailyExport,
  getOverview,
  datasetStats,
  publicRun,
};

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  OrziceClient,
  collectOnce,
  createLiveScheduler,
  parseCaliber,
  extractAmmoItems,
  recoverStaleRuns,
} = require('../server/live');
const { getOverview, buildLeaderboard, getItemSeries, getDailyExport } = require('../server/leaderboard');
const { buildDailyCsv, buildLeaderboardCsv } = require('../server/csv');
const { countPeriod } = require('../server/dates');
const { makeTempDb, silentLogger, waitFor } = require('./helpers');

const TOKEN = 'a'.repeat(32);
const BASE_INFO = [
  { id: 614, oid: 614, objectName: '.50 AE FMJ', primaryClass: 'ammo', grade: 5, is_get: 1 },
  { id: 624, oid: 624, objectName: '12 Gauge独头 RIP', primaryClass: 'ammo', grade: 4, is_get: 1 },
  { id: 625, oid: 625, objectName: '12.7x55mm PS12A', primaryClass: 'ammo', grade: 5, is_get: 1 },
  { id: 1, oid: 1, objectName: '老式钢盔', primaryClass: 'protect', grade: 2, is_get: 1 },
  { id: 2, oid: 0, objectName: '不可交易子弹', primaryClass: 'ammo', grade: 5, is_get: 1 },
];

function ts(iso) { return Math.floor(Date.parse(iso) / 1000); }
function row(oid, price, sourceTs) { return { id: oid, tid: oid, price, is_get_time: sourceTs }; }

async function createMockOrzice() {
  const state = { infoRows: BASE_INFO, priceRows: [], failInfo: null, failPrice: null, calls: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    state.calls.push({ path: url.pathname, token: url.searchParams.get('token') });
    if (url.searchParams.get('token') !== TOKEN) {
      res.writeHead(404);
      res.end();
      return;
    }
    const json = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === '/workApi/v1/sjz_api/item_info_all') {
      if (state.failInfo === '500') { res.writeHead(500); res.end('upstream error'); return; }
      json({ code: 0, msg: '成功', count: state.infoRows.length, data: state.infoRows });
      return;
    }
    if (url.pathname === '/workApi/v1/sjz_api/item_price_all') {
      if (state.failPrice === '500') { res.writeHead(500); res.end('upstream error'); return; }
      if (state.failPrice === 'biz') { json({ code: 400, msg: '模拟业务异常', data: [] }); return; }
      if (state.failPrice === 'empty') { json({ code: 0, msg: '成功', count: 0, data: [] }); return; }
      json({ code: 0, msg: '成功', count: state.priceRows.length, data: state.priceRows });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/workApi`,
    state,
    async close() { await new Promise((resolve) => server.close(resolve)); },
  };
}

function liveConfig(baseUrl, overrides = {}) {
  return {
    token: TOKEN,
    configured: true,
    configError: null,
    enabled: true,
    pollMinutes: 10,
    metaRefreshHours: 168,
    manualCooldownSeconds: 0,
    apiBase: baseUrl,
    timeoutMs: 5000,
    ...overrides,
  };
}

function counts(db) {
  return {
    ticks: Number(db.prepare('SELECT COUNT(*) AS n FROM live_ticks').get().n),
    daily: Number(db.prepare('SELECT COUNT(*) AS n FROM live_daily').get().n),
    samples: Number(db.prepare('SELECT COALESCE(SUM(samples), 0) AS n FROM live_daily').get().n),
  };
}

test('基础解析：口径归类与 item_info_all 子弹过滤', () => {
  assert.equal(parseCaliber('.50 AE FMJ'), '.50 AE');
  assert.equal(parseCaliber('12 Gauge独头 RIP'), '12 Gauge');
  assert.equal(parseCaliber('玻纤柳叶箭矢'), '箭矢');
  assert.equal(parseCaliber('45-70 Govt FMJ'), '45-70 Govt');
  assert.equal(parseCaliber('未知型号'), null);
  const ammo = extractAmmoItems(BASE_INFO);
  assert.deepEqual(ammo.map((a) => a.item_id), ['614', '624', '625']);
  assert.equal(ammo[0].caliber, '.50 AE');
  assert.equal(ammo[0].ammo_grade, 5);
});

test('采集：首次写入、重复采集幂等、同日聚合 MAX/MIN、无效价格不覆盖有效历史', async () => {
  const mock = await createMockOrzice();
  const temp = makeTempDb('ammo-live-');
  try {
    const { db } = temp;
    const client = new OrziceClient({ token: TOKEN, baseUrl: mock.baseUrl, timeoutMs: 5000 });
    const config = liveConfig(mock.baseUrl);
    const t1 = ts('2026-12-28T04:00:00Z'); // 北京时间 12-28 12:00
    const t2 = t1 + 600;
    const t3 = t2 + 600;
    let now = new Date('2026-12-28T04:05:00Z');

    mock.state.priceRows = [
      row(614, 1000, t1),
      row(624, 100, t1),
      row(1, 500, t1), // 非子弹，应忽略
      row(614, 0, t1 + 1), // 无效价格，应跳过
    ];
    const first = await collectOnce({ db, client, config, now: () => now, logger: silentLogger });
    assert.equal(first.ok, true);
    assert.equal(first.fetched_count, 4);
    assert.equal(first.matched_count, 3);
    assert.equal(first.inserted_ticks, 2);
    assert.equal(first.skipped_invalid, 1);
    assert.deepEqual(counts(db), { ticks: 2, daily: 2, samples: 2 });
    const daily1 = db.prepare(`SELECT * FROM live_daily WHERE item_id = '614'`).get();
    assert.equal(daily1.date, '2026-12-28');
    assert.equal(daily1.high, 1000);
    assert.equal(daily1.low, 1000);
    assert.equal(daily1.samples, 1);
    const liveItems = db.prepare(`SELECT item_id, name, caliber, ammo_grade FROM items WHERE dataset_key = 'live' AND in_source = 1 ORDER BY CAST(item_id AS INTEGER)`).all();
    assert.deepEqual(liveItems.map((i) => [i.item_id, i.caliber, i.ammo_grade]), [['614', '.50 AE', 5], ['624', '12 Gauge', 4], ['625', '12.7x55mm', 5]]);
    assert.equal(mock.state.calls.filter((c) => c.path.endsWith('/item_info_all')).length, 1);
    assert.equal(mock.state.calls.filter((c) => c.path.endsWith('/item_price_all')).length, 1);

    // 重复采集（相同 item_id + source_ts + price）：不新增、不重复计数
    const second = await collectOnce({ db, client, config, now: () => now, logger: silentLogger });
    assert.equal(second.ok, true);
    assert.equal(second.inserted_ticks, 0);
    assert.equal(second.duplicate_ticks, 2);
    assert.deepEqual(counts(db), { ticks: 2, daily: 2, samples: 2 });
    assert.equal(mock.state.calls.filter((c) => c.path.endsWith('/item_info_all')).length, 1); // 基础库未过期，不重复请求

    // 新采样：614 涨到 1200，624 跌到 80；旧 tick 重复出现只忽略
    mock.state.priceRows = [row(614, 1000, t1), row(614, 1200, t2), row(624, 80, t2)];
    const third = await collectOnce({ db, client, config, now: () => now, logger: silentLogger });
    assert.equal(third.ok, true);
    assert.equal(third.inserted_ticks, 2);
    assert.equal(third.duplicate_ticks, 1);
    const d614 = db.prepare(`SELECT * FROM live_daily WHERE item_id = '614' AND date = '2026-12-28'`).get();
    const d624 = db.prepare(`SELECT * FROM live_daily WHERE item_id = '624' AND date = '2026-12-28'`).get();
    assert.equal(d614.high, 1200);
    assert.equal(d614.low, 1000);
    assert.equal(d614.samples, 2);
    assert.equal(d624.high, 100);
    assert.equal(d624.low, 80);
    assert.equal(d624.samples, 2);

    // 无效 0 价：只跳过该条，不用 0 覆盖 614 的已有高低价
    mock.state.priceRows = [row(614, 0, t3), row(624, 90, t3)];
    const fourth = await collectOnce({ db, client, config, now: () => now, logger: silentLogger });
    assert.equal(fourth.ok, true);
    assert.equal(fourth.inserted_ticks, 1);
    assert.equal(fourth.skipped_invalid, 1);
    const d614After = db.prepare(`SELECT * FROM live_daily WHERE item_id = '614' AND date = '2026-12-28'`).get();
    const d624After = db.prepare(`SELECT * FROM live_daily WHERE item_id = '624' AND date = '2026-12-28'`).get();
    assert.equal(d614After.high, 1200);
    assert.equal(d614After.low, 1000);
    assert.equal(d614After.samples, 2);
    assert.equal(d624After.high, 100);
    assert.equal(d624After.low, 80);
    assert.equal(d624After.samples, 3);
  } finally {
    await mock.close();
    temp.cleanup();
  }
});

test('采集失败（HTTP 500 / 业务错误 / 空数据 / 无效 Token）不写入、不覆盖有效历史', async () => {
  const mock = await createMockOrzice();
  const temp = makeTempDb('ammo-live-fail-');
  try {
    const { db } = temp;
    const client = new OrziceClient({ token: TOKEN, baseUrl: mock.baseUrl, timeoutMs: 5000 });
    const config = liveConfig(mock.baseUrl);
    const now = new Date('2026-12-28T04:05:00Z');
    const t1 = ts('2026-12-28T04:00:00Z');
    mock.state.priceRows = [row(614, 1000, t1), row(624, 100, t1)];
    const ok = await collectOnce({ db, client, config, now: () => now, logger: silentLogger });
    assert.equal(ok.ok, true);
    const beforeCounts = counts(db);
    const beforeDaily = db.prepare(`SELECT item_id, date, high, low, samples FROM live_daily ORDER BY item_id`).all();
    const beforeDatasetUpdatedAt = db.prepare(`SELECT updated_at FROM datasets WHERE key = 'live'`).get().updated_at;

    for (const [failMode, expectedCode] of [['500', 'UPSTREAM_HTTP'], ['biz', 'UPSTREAM_BUSINESS'], ['empty', 'EMPTY_PRICES']]) {
      mock.state.failPrice = failMode;
      const result = await collectOnce({ db, client, config, now: () => now, logger: silentLogger });
      assert.equal(result.ok, false, failMode);
      assert.equal(result.code, expectedCode);
      assert.deepEqual(counts(db), beforeCounts);
      assert.deepEqual(db.prepare(`SELECT item_id, date, high, low, samples FROM live_daily ORDER BY item_id`).all(), beforeDaily);
      assert.equal(db.prepare(`SELECT updated_at FROM datasets WHERE key = 'live'`).get().updated_at, beforeDatasetUpdatedAt);
      const run = db.prepare('SELECT * FROM collection_runs WHERE id = ?').get(result.runId);
      assert.equal(run.status, 'error');
      assert.equal(run.inserted_ticks, 0);
    }
    mock.state.failPrice = null;

    // 无效 Token -> HTTP 404；新库不会产生任何行情
    const temp2 = makeTempDb('ammo-live-badtoken-');
    try {
      const badClient = new OrziceClient({ token: 'b'.repeat(32), baseUrl: mock.baseUrl, timeoutMs: 5000 });
      const bad = await collectOnce({ db: temp2.db, client: badClient, config, now: () => now, logger: silentLogger });
      assert.equal(bad.ok, false);
      assert.equal(bad.code, 'UPSTREAM_404');
      assert.deepEqual(counts(temp2.db), { ticks: 0, daily: 0, samples: 0 });
      const overview = getOverview(temp2.db, { config: { live: config }, now });
      assert.equal(overview.datasets.find((d) => d.key === 'live').available, false);
    } finally {
      temp2.cleanup();
    }
  } finally {
    await mock.close();
    temp.cleanup();
  }
});

test('按北京时间划分自然日：23:59 与次日 00:01 分属两天', async () => {
  const mock = await createMockOrzice();
  const temp = makeTempDb('ammo-live-tz-');
  try {
    const { db } = temp;
    const client = new OrziceClient({ token: TOKEN, baseUrl: mock.baseUrl, timeoutMs: 5000 });
    const config = liveConfig(mock.baseUrl);
    const tsA = ts('2026-12-29T15:59:00Z'); // 北京 2026-12-29 23:59
    const tsB = ts('2026-12-29T16:01:00Z'); // 北京 2026-12-30 00:01

    mock.state.priceRows = [row(614, 1000, tsA)];
    const a = await collectOnce({ db, client, config, now: () => new Date('2026-12-29T16:00:00Z'), logger: silentLogger });
    assert.equal(a.ok, true);
    mock.state.priceRows = [row(614, 1100, tsB)];
    const b = await collectOnce({ db, client, config, now: () => new Date('2026-12-29T16:02:00Z'), logger: silentLogger });
    assert.equal(b.ok, true);
    const rows = db.prepare(`SELECT date, high, low, samples FROM live_daily WHERE item_id = '614' ORDER BY date`).all();
    assert.deepEqual(rows.map((r) => [r.date, r.high, r.low, r.samples]), [
      ['2026-12-29', 1000, 1000, 1],
      ['2026-12-30', 1100, 1100, 1],
    ]);
  } finally {
    await mock.close();
    temp.cleanup();
  }
});

test('调度器：启动自动采集、手动冷却、重启后重复数据不重复入账', async () => {
  const mock = await createMockOrzice();
  const temp = makeTempDb('ammo-live-sched-');
  try {
    const { db } = temp;
    const client = new OrziceClient({ token: TOKEN, baseUrl: mock.baseUrl, timeoutMs: 5000 });
    const t1 = ts('2026-12-28T04:00:00Z');
    mock.state.priceRows = [row(614, 1000, t1), row(624, 100, t1)];
    let now = new Date('2026-12-28T04:05:00Z');
    const config = { live: liveConfig(mock.baseUrl, { manualCooldownSeconds: 30 }) };

    const sched1 = createLiveScheduler({ db, config, client, logger: silentLogger, now: () => now, initialDelayMs: 20 });
    assert.equal(sched1.start(), true);
    await waitFor(() => counts(db).daily === 2, { timeout: 3000 });
    assert.deepEqual(counts(db), { ticks: 2, daily: 2, samples: 2 });
    assert.equal(sched1.getStatus().last_run.status, 'success');
    assert.equal(sched1.getStatus().enabled, true);

    const cooldown = await sched1.trigger({ manual: true });
    assert.equal(cooldown.ok, false);
    assert.equal(cooldown.code, 'COOLDOWN');
    sched1.stop();

    // 模拟服务重启：时间推进到下一轮，重新启动调度器，重复拉取相同采样 -> 不新增
    now = new Date('2026-12-28T04:20:00Z');
    const sched2 = createLiveScheduler({ db, config, client, logger: silentLogger, now: () => now, initialDelayMs: 20 });
    const runsBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM collection_runs').get().n);
    assert.equal(sched2.start(), true);
    await waitFor(() => Number(db.prepare('SELECT COUNT(*) AS n FROM collection_runs').get().n) > runsBefore, { timeout: 3000 });
    await waitFor(() => sched2.getStatus().last_run && sched2.getStatus().last_run.status === 'success', { timeout: 3000 });
    assert.deepEqual(counts(db), { ticks: 2, daily: 2, samples: 2 });
    const last = sched2.getStatus().last_run;
    assert.equal(last.inserted_ticks, 0);
    assert.ok(last.trigger_type === 'scheduled');
    sched2.stop();
  } finally {
    await mock.close();
    temp.cleanup();
  }
});

test('服务重启恢复：遗留 running 记录标记失败，不产生行情', () => {
  const temp = makeTempDb('ammo-live-recover-');
  try {
    const { db } = temp;
    db.prepare(`INSERT INTO collection_runs (started_at, status, trigger_type) VALUES ('2026-12-28T04:00:00.000Z', 'running', 'scheduled')`).run();
    const changed = recoverStaleRuns(db, new Date('2026-12-28T04:05:00.000Z'));
    assert.equal(changed, 1);
    const run = db.prepare('SELECT * FROM collection_runs').get();
    assert.equal(run.status, 'error');
    assert.match(run.message, /服务重启/);
    assert.deepEqual(counts(db), { ticks: 0, daily: 0, samples: 0 });
  } finally {
    temp.cleanup();
  }
});

test('自动采集模式 API 口径：采样最高/最低价、当日未完结、默认最近 30 个完整自然日', async () => {
  const mock = await createMockOrzice();
  const temp = makeTempDb('ammo-live-api-');
  try {
    const { db } = temp;
    const client = new OrziceClient({ token: TOKEN, baseUrl: mock.baseUrl, timeoutMs: 5000 });
    const config = { live: liveConfig(mock.baseUrl), adminToken: '' };
    const polls = [
      ['2026-12-26T04:00:00Z', '2026-12-26T04:05:00Z', 1100, 150], // 周六
      ['2026-12-27T04:00:00Z', '2026-12-27T04:05:00Z', 1300, 170], // 周日
      ['2026-12-28T04:00:00Z', '2026-12-28T04:05:00Z', 900, 100], // 周一
      ['2026-12-29T02:00:00Z', '2026-12-29T02:05:00Z', 950, 110], // 周二（今天，未完结）
    ];
    for (const [sourceIso, nowIso, p614, p624] of polls) {
      mock.state.priceRows = [row(614, p614, ts(sourceIso)), row(624, p624, ts(sourceIso))];
      const r = await collectOnce({ db, client, config: config.live, now: () => new Date(nowIso), logger: silentLogger });
      assert.equal(r.ok, true);
    }
    assert.deepEqual(counts(db), { ticks: 8, daily: 8, samples: 8 });

    const now = new Date('2026-12-29T02:30:00Z'); // 北京 2026-12-29 10:30
    const scheduler = createLiveScheduler({ db, config, client, logger: silentLogger, now: () => now });
    const overview = getOverview(db, { scheduler, config, now });
    const liveDs = overview.datasets.find((d) => d.key === 'live');
    assert.equal(overview.default_dataset, 'live'); // 该测试库未载入历史快照，仅自动采集可用
    assert.equal(liveDs.available, true);
    assert.equal(liveDs.price_basis, 'sampled_extreme');
    assert.equal(liveDs.sampling_interval_minutes, 10);
    assert.equal(liveDs.cutoff_date, '2026-12-28');
    assert.equal(liveDs.default_end, '2026-12-28');
    assert.equal(liveDs.max_date, '2026-12-29');
    assert.equal(liveDs.stats.items, 3);
    assert.equal(liveDs.stats.daily_rows, 8);
    assert.equal(liveDs.stats.ticks, 8);
    assert.equal(overview.live.configured, true);
    assert.equal(overview.live.enabled, true);
    assert.equal(overview.live.today_beijing, '2026-12-29');
    assert.equal(overview.live.today_samples, 2);
    assert.equal(overview.live.today_incomplete, true);
    assert.equal(overview.live.last_success_at, '2026-12-29T02:05:00.000Z');
    assert.equal(overview.live.total_ticks, 8);
    assert.match(overview.live.price_field_note, /最低在售价/);
    assert.match(overview.live.sampling_note, /每 10 分钟采样/);

    // 默认区间：最近 30 个完整自然日，截止昨日（12-28），不含今天
    const def = buildLeaderboard(db, { dataset: 'live' }, { now });
    assert.equal(def.period.end, '2026-12-28');
    assert.equal(def.period.start, '2026-11-29');
    assert.deepEqual(
      [def.period.days, def.period.weekdays, def.period.weekend_days],
      [30, countPeriod('2026-11-29', '2026-12-28').weekdays, countPeriod('2026-11-29', '2026-12-28').weekend_days]
    );
    assert.equal(def.period.includes_incomplete_day, false);
    assert.equal(def.labels.sampled, true);
    assert.equal(def.labels.high, '采样最高价');
    assert.equal(def.labels.low, '采样最低价');
    assert.equal(def.labels.low_mean, '周一至周五采样低价均值');
    assert.equal(def.labels.high_mean, '周末采样最高价均值');
    assert.equal(def.dataset.price_basis, 'sampled_extreme');
    // 只有 3 天历史的 614、624 仍入榜并标 partial（分母取实际 2 个周末 / 1 个工作日），625 完全无记录仍列缺失
    assert.equal(def.summary.ranked_total, 2);
    assert.equal(def.summary.partial_total, 2);
    assert.equal(def.summary.missing_total, 1);
    assert.equal(def.missing.filter((m) => m.reason_code === 'INCOMPLETE_RECORD').length, 0);
    assert.equal(def.missing.filter((m) => m.reason_code === 'NO_RECORDS').length, 1);
    assert.deepEqual(def.items.map((i) => i.id), ['624', '614']);
    for (const item of def.items) {
      assert.equal(item.partial, true);
      assert.equal(item.data_days, 3);
      assert.equal(item.total_days, 30);
      assert.equal(item.weekend_days_used, 2);
      assert.equal(item.weekday_days_used, 1);
    }
    assert.equal(def.items[0].high_mean, 160);
    assert.equal(def.items[0].low_mean, 100);
    assert.equal(def.items[1].high_mean, 1200);
    assert.equal(def.items[1].low_mean, 900);

    // 自定义包含今天（未完结）：标记含未完结日，并给出采样口径数值
    const custom = buildLeaderboard(db, { dataset: 'live', start: '2026-12-26', end: '2026-12-29' }, { now });
    assert.deepEqual(
      [custom.period.days, custom.period.weekdays, custom.period.weekend_days, custom.period.includes_incomplete_day],
      [4, 2, 2, true]
    );
    assert.deepEqual(custom.period.incomplete_dates, ['2026-12-29']);
    assert.equal(custom.summary.ranked_total, 2);
    assert.equal(custom.summary.missing_total, 1);
    assert.equal(custom.missing[0].id, '625');
    assert.equal(custom.missing[0].reason_code, 'NO_RECORDS');
    assert.match(custom.missing[0].reason, /尚未被采集到/);
    const [top, second] = custom.items;
    assert.equal(top.id, '624');
    assert.ok(Math.abs(top.high_mean - 160) < 1e-12);
    assert.ok(Math.abs(top.low_mean - 105) < 1e-12);
    assert.ok(Math.abs(top.diff - 55) < 1e-12);
    assert.ok(Math.abs(top.rate - (55 / 105) * 100) < 1e-10);
    assert.equal(second.id, '614');
    assert.equal(second.high_mean, 1200);
    assert.equal(second.low_mean, 925);
    assert.equal(second.diff, 275);
    assert.ok(Math.abs(second.rate - (275 / 925) * 100) < 1e-10);

    // 只选完整日 12-26 ~ 12-28：不含未完结日，B 只除 1 个工作日
    const completeOnly = buildLeaderboard(db, { dataset: 'live', start: '2026-12-26', end: '2026-12-28' }, { now });
    assert.equal(completeOnly.period.includes_incomplete_day, false);
    const c614 = completeOnly.items.find((i) => i.id === '614');
    assert.equal(c614.high_mean, 1200);
    assert.equal(c614.low_mean, 900);
    assert.equal(c614.weekend_days, 2);
    assert.equal(c614.weekdays, 1);

    // 序列：今日点标记未完结；标签为采样价
    const series = getItemSeries(db, { dataset: 'live', itemId: '614', start: '2026-12-26', end: '2026-12-29' }, { now });
    assert.equal(series.labels.high, '采样最高价');
    assert.equal(series.series.length, 4);
    assert.equal(series.series[3].date, '2026-12-29');
    assert.equal(series.series[3].is_incomplete_day, true);
    assert.equal(series.series[2].is_incomplete_day, false);
    assert.equal(series.series[0].participates, 'high');
    assert.equal(series.series[2].participates, 'low');
    const emptySeries = getItemSeries(db, { dataset: 'live', itemId: '625', start: '2026-12-26', end: '2026-12-29' }, { now });
    assert.equal(emptySeries.summary.has_data, false);

    // 导出：自动采集榜单与日线都使用“采样”表头
    const boardCsv = buildLeaderboardCsv(custom);
    assert.match(boardCsv, /周一至周五采样最低价均值\(B\),周末采样最高价均值\(A\)/);
    assert.match(boardCsv, /自动采集（定时采样，间隔 10 分钟；采样最高\/最低价）/);
    const dailyExport = getDailyExport(db, { dataset: 'live', start: '2026-12-26', end: '2026-12-29' }, { now });
    assert.equal(dailyExport.rows.length, 8);
    const dailyCsv = buildDailyCsv(dailyExport.rows, dailyExport.labels.sampled);
    assert.match(dailyCsv, /日期,星期,物品编号,子弹型号,采样最高价,采样最低价,是否周末,参与计算价格/);
    assert.match(dailyCsv, /2026-12-26,周六,614,\.50 AE FMJ,1100,1100,是,最高价/);
    // 采样日线 CSV 可被导入器识别（采样最高价/采样最低价作为 high/low 别名）
    const { parseDailyCsv } = require('../server/csv');
    assert.equal(parseDailyCsv(dailyCsv).records.length, 8);
  } finally {
    await mock.close();
    temp.cleanup();
  }
});

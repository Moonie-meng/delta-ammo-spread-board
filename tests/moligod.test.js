'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const {
  MoligodClient,
  decryptPricesPayload,
  parseCurrentList,
  parseDailyHistory,
  collectMoligodOnce,
  createMoligodScheduler,
} = require('../server/moligod');
const { loadConfig } = require('../server/config');
const { buildLeaderboard, getItemSeries, getDailyExport } = require('../server/leaderboard');
const { buildDailyCsv } = require('../server/csv');
const { SNAPSHOT_PATH, makeTempDb, silentLogger, withServer, getJson } = require('./helpers');

const KEY_HEADER = 'test-key-header-v1';
const FIXED_NOW = new Date('2026-12-29T08:00:00.000Z'); // 北京时间 2026-12-29 16:00
const fixedNow = () => new Date(FIXED_NOW.getTime());

function encryptPricesPayload(obj, keyText = KEY_HEADER) {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'));
  const key = crypto.createHash('sha256').update(keyText).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('ammo-choice-prices-v1', 'utf8'));
  const ct = Buffer.concat([cipher.update(gz), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([0x01]), iv, ct, tag]);
}

function makeDailyRows({ days = 45, end = '2026-12-28', base = 500, highGap = 120 } = {}) {
  const rows = [];
  const endMs = Date.parse(end + 'T00:00:00Z');
  for (let i = days - 1; i >= 0; i -= 1) {
    const ds = new Date(endMs - i * 86400000).toISOString().slice(0, 10);
    const wd = new Date(Date.parse(ds + 'T00:00:00Z')).getUTCDay();
    const weekend = wd === 0 || wd === 6;
    const low = base + (i % 7) * 5;
    const high = weekend ? low + highGap : low + 20;
    rows.push({ time: ds, avg: Math.round((low + high) / 2), min: low, max: high, last: low + 10 });
  }
  return rows;
}

function makeList(n = 55) {
  const items = [
    { object_id: '61400001', name: '.50 AE FMJ' },
    { object_id: '61400002', name: '12 Gauge独头 RIP' },
    { object_id: '61400003', name: '玻纤柳叶箭矢' },
  ];
  for (let i = items.length; i < n; i += 1) {
    items.push({ object_id: `900000${String(i).padStart(4, '0')}`, name: `9x19mm 测试弹${i}` });
  }
  return { status: 'ok', items: items.map((it) => ({ ...it, price: 600, updated_at: FIXED_NOW.toISOString() })) };
}

async function createMockMoligod() {
  const state = {
    listPayload: makeList(55),
    failList: 0,
    historyMap: new Map(),
    failHistoryNames: new Map(), // name -> status code（每次请求都失败）
    onceStatus: new Map(), // name -> status（只失败一次用于测重试）
    calls: [],
    active: 0,
    maxActive: 0,
  };

  for (const it of state.listPayload.items) {
    state.historyMap.set(it.name, makeDailyRows({ base: 500 + Number(it.object_id.slice(-3)) % 200 }));
  }

  const server = http.createServer(async (req, res) => {
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    const url = new URL(req.url, 'http://localhost');
    state.calls.push({ path: url.pathname, name: url.searchParams.get('name') });

    const done = (status, body, headers = {}) => {
      res.writeHead(status, headers);
      res.end(body);
      state.active -= 1;
    };

    if (url.pathname === '/api/market/ammo-choice-prices') {
      if (state.failList) {
        done(state.failList, 'list unavailable');
        return;
      }
      done(200, encryptPricesPayload(state.listPayload), {
        'content-type': 'application/octet-stream',
        'x-ammo-choice-key': KEY_HEADER,
      });
      return;
    }

    if (url.pathname === '/api/market/history') {
      const name = url.searchParams.get('name') || '';
      // 模拟一点点延迟验证不会并发打爆上游
      await new Promise((r) => setTimeout(r, 5));

      if (state.onceStatus.has(name)) {
        const code = state.onceStatus.get(name);
        state.onceStatus.delete(name);
        done(code, code === 429 ? 'slow down' : 'err', code === 429 ? { 'retry-after': '0' } : {});
        return;
      }
      if (state.failHistoryNames.has(name)) {
        done(state.failHistoryNames.get(name), 'upstream broken');
        return;
      }
      if (!state.historyMap.has(name)) {
        done(200, JSON.stringify({ status: 'ok', data: [] }), { 'content-type': 'application/json' });
        return;
      }
      done(200, JSON.stringify({ status: 'ok', data: state.historyMap.get(name) }), {
        'content-type': 'application/json',
      });
      return;
    }

    done(404, 'not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    state,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function makeClient(baseUrl) {
  return new MoligodClient({ baseUrl, maxAttempts: 3, sleepImpl: async () => {} });
}

function makeMoligodConfig(overrides = {}) {
  return {
    enabled: true,
    pollMinutes: 360,
    manualCooldownSeconds: 60,
    requestGapMs: 0,
    historyLimit: 45,
    ...overrides,
  };
}

test('MOLIGOD 加解密与日线解析', async (t) => {
  await t.test('AES-256-GCM + gzip 解码正确，错误 key 拒绝', () => {
    const payload = makeList(15);
    const buf = encryptPricesPayload(payload);
    const decoded = decryptPricesPayload(buf, KEY_HEADER);
    assert.equal(decoded.items.length, 15);
    assert.throws(() => decryptPricesPayload(buf, 'wrong-key'), (e) => e.code === 'DECRYPT_FAILED');
    assert.throws(() => decryptPricesPayload(buf, ''), (e) => e.code === 'BAD_WIRE_HEADER');
  });

  await t.test('列表解析去重并过滤空名称/非法编号', () => {
    const items = parseCurrentList({
      items: [
        { object_id: '12345678901', name: ' .50 AE FMJ ' },
        { object_id: '12345678901', name: '重复ID' },
        { object_id: 'abc bad', name: '坏编号' },
        { object_id: '12345678902', name: '' },
      ],
    });
    assert.deepEqual(items, [{ item_id: '12345678901', name: '.50 AE FMJ' }]);
  });

  await t.test('日线解析只保留完整自然日，拒绝 0、负数、high<low 与非法日期', () => {
    const { rows, skippedInvalid } = parseDailyHistory(
      {
        status: 'ok',
        data: [
          { time: '2026-12-27', min: 100, max: 150 },
          { time: '2026-12-28', min: 110, max: 160 },
          { time: '2026-12-28', min: 120, max: 170 }, // 同日去重取最新
          { time: '2026-12-29', min: 50, max: 999 }, // 今天未完结，剔除
          { time: '2026-12-30', min: 50, max: 999 }, // 未来，剔除
          { time: '12-28 14:00', min: 1, max: 2 }, // 小时线格式，剔除
          { time: '2026-02-30', min: 100, max: 200 }, // 非法日历日期
          { time: '2026-12-26', min: 0, max: 200 }, // low=0 拒绝，绝不填 0
          { time: '2026-12-25', min: -5, max: 200 },
          { time: '2026-12-24', min: 300, max: 200 }, // high < low
        ],
      },
      { today: '2026-12-29' }
    );
    assert.deepEqual(rows, [
      { date: '2026-12-27', high: 150, low: 100 },
      { date: '2026-12-28', high: 170, low: 120 },
    ]);
    assert.equal(skippedInvalid, 3); // 3 条价格非法；非完整日/非法日期在日期阶段剔除、同日重复取最新
  });
});

test('MOLIGOD 完整同步：隔离快照、默认 30 完整日、幂等与失败保护', async (t) => {
  const mock = await createMockMoligod();
  const env = makeTempDb('moligod-sync-');
  t.after(async () => {
    env.cleanup();
    await mock.close();
  });

  const { ensureSnapshotSeeded } = require('../server/snapshot');
  ensureSnapshotSeeded(env.db, { sourcePath: SNAPSHOT_PATH, logger: silentLogger });

  const snapBefore = env.db
    .prepare(`SELECT COUNT(*) AS n FROM daily_prices WHERE dataset_key = 'snapshot'`)
    .get().n;
  const snapTopBefore = buildLeaderboard(env.db, { dataset: 'snapshot' }).items.slice(0, 3).map((i) => [i.name, i.rate]);

  const client = makeClient(mock.baseUrl);
  const first = await collectMoligodOnce({
    db: env.db,
    client,
    config: makeMoligodConfig(),
    now: fixedNow,
    logger: silentLogger,
    sleepImpl: async () => {},
  });
  assert.equal(first.ok, true);
  assert.equal(first.succeeded_items, 55);
  assert.equal(first.failed_items, 0);
  assert.equal(first.min_date, '2026-11-14');
  assert.equal(first.max_date, '2026-12-28');
  assert.equal(first.inserted, 55 * 45);

  // 历史快照完全未受影响
  assert.equal(
    env.db.prepare(`SELECT COUNT(*) AS n FROM daily_prices WHERE dataset_key = 'snapshot'`).get().n,
    snapBefore
  );
  const snapTopAfter = buildLeaderboard(env.db, { dataset: 'snapshot' }).items.slice(0, 3).map((i) => [i.name, i.rate]);
  assert.deepEqual(snapTopAfter, snapTopBefore);

  // 排行榜默认区间：2026-11-29 ~ 2026-12-28（21 工作日 + 9 周末日），不含今天
  const lb = buildLeaderboard(env.db, { dataset: 'moligod' }, { now: FIXED_NOW });
  assert.equal(lb.period.start, '2026-11-29');
  assert.equal(lb.period.end, '2026-12-28');
  assert.equal(lb.period.weekdays, 21);
  assert.equal(lb.period.weekend_days, 9);
  assert.equal(lb.period.includes_incomplete_day, false);
  assert.equal(lb.labels.sampled, false);
  assert.equal(lb.labels.high, '每日最高价');
  assert.ok(lb.items.length > 0);
  assert.equal(lb.missing.length, 0);
  assert.ok(lb.facets.calibers.length >= 2);
  assert.equal(lb.facets.grades.length, 0);
  assert.equal(lb.dataset.mode, 'moligod');

  // 序列与 CSV 导出
  const series = getItemSeries(env.db, { dataset: 'moligod', itemId: lb.items[0].id }, { now: FIXED_NOW });
  assert.equal(series.series.length, 30);
  assert.equal(series.series.filter((p) => p.participates === 'sell').length, 9);
  assert.equal(series.series.filter((p) => p.participates === 'buy').length, 21);
  assert.ok(series.series.every((p) => !p.is_incomplete_day));
  assert.ok(series.series.every(p => p.reference === p.low + (p.high - p.low) * (p.is_weekend ? 0.75 : 0.25)));
  const daily = getDailyExport(env.db, { dataset: 'moligod' }, { now: FIXED_NOW });
  const csv = buildDailyCsv(daily.rows, false);
  assert.ok(csv.includes('每日最高价,每日最低价'));
  assert.ok(!csv.includes('采样'));

  // 幂等：重复运行不产生重复记录、数值不变
  const second = await collectMoligodOnce({
    db: env.db,
    client,
    config: makeMoligodConfig(),
    now: fixedNow,
    logger: silentLogger,
    sleepImpl: async () => {},
  });
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, first.inserted);
  assert.equal(second.total_daily_rows, first.total_daily_rows);

  // 修改一款的某日价格 -> 正确更新而非重复
  const targetName = '.50 AE FMJ';
  const targetId = mock.state.listPayload.items.find((i) => i.name === targetName).object_id;
  const tRows = mock.state.historyMap.get(targetName);
  const lastRow = tRows[tRows.length - 1];
  const newHigh = lastRow.max + 37;
  lastRow.max = newHigh;
  const third = await collectMoligodOnce({
    db: env.db,
    client,
    config: makeMoligodConfig(),
    now: fixedNow,
    logger: silentLogger,
    sleepImpl: async () => {},
  });
  assert.equal(third.inserted, 0);
  assert.equal(third.updated, 1);
  assert.equal(
    Number(env.db.prepare(`SELECT high FROM daily_prices WHERE dataset_key = 'moligod' AND item_id = ? AND date = ?`).get(targetId, lastRow.time).high),
    newHigh
  );

  // 单款失败：保留旧数据且 in_source 保持 1，其余款正常同步
  const prevTargetRow = env.db
    .prepare(`SELECT date, high, low FROM daily_prices WHERE dataset_key = 'moligod' AND item_id = ? AND date = ?`)
    .get(targetId, lastRow.time);
  mock.state.failHistoryNames.set(targetName, 500);
  mock.state.historyMap.set(targetName, makeDailyRows({ base: 99999, end: '2026-12-28' }));
  const partial = await collectMoligodOnce({
    db: env.db,
    client,
    config: makeMoligodConfig(),
    now: fixedNow,
    logger: silentLogger,
    sleepImpl: async () => {},
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.failed_items, 1);
  assert.deepEqual(
    env.db
      .prepare(`SELECT date, high, low FROM daily_prices WHERE dataset_key = 'moligod' AND item_id = ? AND date = ?`)
      .get(targetId, lastRow.time),
    prevTargetRow
  );
  assert.equal(
    Number(env.db.prepare(`SELECT in_source FROM items WHERE dataset_key = 'moligod' AND item_id = ?`).get(targetId).in_source),
    1
  );

  // 列表接口整体失败：不动任何历史，也不刷新 datasets.updated_at
  mock.state.failHistoryNames.clear();
  mock.state.failList = 503;
  const beforeFailUpdated = env.db.prepare(`SELECT updated_at FROM datasets WHERE key = 'moligod'`).get().updated_at;
  const failedRun = await collectMoligodOnce({
    db: env.db,
    client,
    config: makeMoligodConfig(),
    now: fixedNow,
    logger: silentLogger,
    sleepImpl: async () => {},
  });
  assert.equal(failedRun.ok, false);
  assert.equal(env.db.prepare(`SELECT updated_at FROM datasets WHERE key = 'moligod'`).get().updated_at, beforeFailUpdated);
  assert.ok(Number(env.db.prepare(`SELECT COUNT(*) AS n FROM daily_prices WHERE dataset_key = 'moligod'`).get().n) > 0);

  // 429 重试机制：第一次 429 后重试成功
  mock.state.failList = 0;
  mock.state.onceStatus.set(targetName, 429);
  const retryRes = await client.fetchDailyHistory(targetName);
  assert.equal(retryRes.status, 'ok');
});

test('MOLIGOD 调度器：6 小时间隔、重启不重复拉取、手动冷却与开关', async (t) => {
  const mock = await createMockMoligod();
  t.after(() => mock.close());

  await t.test('默认配置间隔为 360 分钟，MOLIGOD_POLL_MINUTES 可覆盖', () => {
    assert.equal(loadConfig({}).moligod.pollMinutes, 360);
    assert.equal(loadConfig({ MOLIGOD_POLL_MINUTES: '120' }).moligod.pollMinutes, 120);
    assert.equal(loadConfig({ MOLIGOD_ENABLED: 'false' }).moligod.enabled, false);
  });

  await t.test('无历史成功记录时按 initialDelayMs 首跑，之后每 360 分钟调度', async () => {
    const env = makeTempDb('moligod-sched-1-');
    const timers = [];
    const fakeSet = (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      timers.push(handle);
      return handle;
    };
    const fakeClear = (h) => { h.cleared = true; };
    const sched = createMoligodScheduler({
      db: env.db,
      config: { moligod: makeMoligodConfig() },
      client: makeClient(mock.baseUrl),
      logger: silentLogger,
      now: fixedNow,
      initialDelayMs: 2000,
      setTimer: fakeSet,
      clearTimer: fakeClear,
      sleepImpl: async () => {},
    });
    try {
      assert.equal(sched.start(), true);
      assert.equal(timers.length, 1);
      assert.equal(timers[0].ms, 2000);
      assert.equal(timers[0].cleared, false);

      await timers[0].fn();
      assert.equal(timers.length, 2);
      assert.equal(timers[1].ms, 360 * 60 * 1000);
      assert.equal(sched.getStatus().last_success_at, FIXED_NOW.toISOString());
    } finally {
      sched.stop();
      env.cleanup();
    }
  });

  await t.test('距上次成功不足 6 小时时重启只等剩余时间，避免重启立即重拉', async () => {
    const env = makeTempDb('moligod-sched-2-');
    // 上次成功在 2 小时前（北京时间）
    const lastIso = new Date(FIXED_NOW.getTime() - 2 * 3600 * 1000).toISOString();
    env.db.prepare(`INSERT INTO meta (key, value) VALUES ('moligod_last_success_at', ?)`).run(lastIso);

    const timers = [];
    const sched = createMoligodScheduler({
      db: env.db,
      config: { moligod: makeMoligodConfig() },
      client: makeClient(mock.baseUrl),
      logger: silentLogger,
      now: fixedNow,
      initialDelayMs: 2000,
      setTimer: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
      clearTimer: () => {},
      sleepImpl: async () => {},
    });
    try {
      sched.start();
      assert.equal(timers[0].ms, 4 * 3600 * 1000);
    } finally {
      sched.stop();
      env.cleanup();
    }
  });

  await t.test('手动触发不受自动开关影响，有冷却与并发保护', async () => {
    const env = makeTempDb('moligod-sched-3-');
    let currentTime = FIXED_NOW.getTime();
    const sched = createMoligodScheduler({
      db: env.db,
      config: { moligod: makeMoligodConfig({ enabled: false, manualCooldownSeconds: 60 }) },
      client: makeClient(mock.baseUrl),
      logger: silentLogger,
      now: () => new Date(currentTime),
      sleepImpl: async () => {},
    });
    try {
      assert.equal(sched.start(), false);
      assert.equal(sched.getStatus().enabled, false);

      const p1 = sched.trigger({ manual: true });
      const overlap = await sched.trigger({ manual: true });
      assert.equal(overlap.ok, false);
      assert.equal(overlap.code, 'ALREADY_RUNNING');
      const r1 = await p1;
      assert.equal(r1.ok, true);

      currentTime += 10 * 1000; // 10 秒后仍在 60 秒冷却内
      const cool = await sched.trigger({ manual: true });
      assert.equal(cool.ok, false);
      assert.equal(cool.code, 'COOLDOWN');

      currentTime += 60 * 1000;
      const r2 = await sched.trigger({ manual: true });
      assert.equal(r2.ok, true);
    } finally {
      sched.stop();
      env.cleanup();
    }
  });
});

test('MOLIGOD HTTP 接口与概览集成', async (t) => {
  const mock = await createMockMoligod();
  t.after(() => mock.close());

  await withServer(async ({ baseUrl, runtime }) => {
    // 概览包含 4 个数据源，moligod 初始尚未同步
    const ov0 = await getJson(baseUrl, '/api/overview');
    assert.equal(ov0.status, 200);
    const dsKeys = ov0.body.datasets.map((d) => d.key);
    assert.deepEqual(dsKeys, ['snapshot', 'csv', 'live', 'moligod']);
    assert.equal(ov0.body.datasets.find((d) => d.key === 'moligod').available, false);
    assert.ok(ov0.body.moligod);

    // 未同步时请求 moligod 返回 404 及友好提示
    const notReady = await getJson(baseUrl, '/api/leaderboard?dataset=moligod');
    assert.equal(notReady.status, 404);

    // 通过 POST /api/moligod/collect 验证手动触发：把 client 的 baseUrl 指向本地 Mock（复用闭包内 clientInstance）
    runtime.moligodScheduler.client.baseUrl = mock.baseUrl;
    const collectRes = await fetch(`${baseUrl}/api/moligod/collect`, { method: 'POST' });
    assert.equal(collectRes.status, 200);
    const collectJson = await collectRes.json();
    assert.equal(collectJson.ok, true);
    assert.equal(collectJson.result.succeeded_items, 55);

    const ov1 = await getJson(baseUrl, '/api/overview');
    const molDs = ov1.body.datasets.find((d) => d.key === 'moligod');
    assert.equal(molDs.available, true);
    assert.ok(molDs.cutoff_date < ov1.body.today_beijing);

    const lb = await getJson(baseUrl, '/api/leaderboard?dataset=moligod');
    assert.equal(lb.status, 200);
    assert.ok(lb.body.items.length > 0);
    assert.equal(lb.body.labels.sampled, false);

    // 搜索与排序切换
    const search = await getJson(baseUrl, '/api/leaderboard?dataset=moligod&q=9x19mm');
    assert.equal(search.status, 200);
    assert.ok(search.body.items.every((i) => i.name.includes('9x19mm')));

    const itemId = lb.body.items[0].id;
    const series = await getJson(baseUrl, `/api/item/${itemId}/series?dataset=moligod`);
    assert.equal(series.status, 200);
    assert.equal(series.body.series.length, 30);

    const csvRes = await fetch(`${baseUrl}/api/export/daily.csv?dataset=moligod`);
    assert.equal(csvRes.status, 200);
    const buf = Buffer.from(await csvRes.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

    // 口径筛选
    const cal = lb.body.items[0].caliber || '9x19mm';
    const byCal = await getJson(baseUrl, `/api/leaderboard?dataset=moligod&caliber=${encodeURIComponent(cal)}`);
    assert.equal(byCal.status, 200);
    assert.ok(byCal.body.items.every((i) => i.caliber === cal));

    // 快照依旧正常
    const snap = await getJson(baseUrl, '/api/leaderboard?dataset=snapshot');
    assert.equal(snap.status, 200);
    assert.equal(snap.body.summary.ranked_total, 51);
  }, {
    moligod: { enabled: false, requestGapMs: 0 },
    moligodSchedulerOptions: { sleepImpl: async () => {} },
  });
});

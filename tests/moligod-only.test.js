'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../server/config');
const { startServer } = require('../server/index');
const { silentLogger, getJson, waitFor } = require('./helpers');

function makeHistory({ days = 40, end = '2026-12-28', base = 500, highGap = 150 } = {}) {
  const rows = [];
  const endMs = Date.parse(`${end}T00:00:00Z`);
  for (let i = days - 1; i >= 0; i -= 1) {
    const ds = new Date(endMs - i * 86400000).toISOString().slice(0, 10);
    const wd = new Date(Date.parse(`${ds}T00:00:00Z`)).getUTCDay();
    const weekend = wd === 0 || wd === 6;
    const low = base;
    const high = weekend ? low + highGap : low + 10;
    rows.push({ time: ds, avg: Math.round((low + high) / 2), min: low, max: high, last: low + 5 });
  }
  return rows;
}

test('生产默认配置：只提供 MOLIGOD 日线，自动定时同步，移除快照 / CSV 导入 / Orzice 采集', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ammo-moligod-only-'));
  const dbPath = path.join(dir, 'app.db');
  // 完全使用 loadConfig 的生产默认（不注入 legacy site 开关）
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DB_PATH: dbPath,
    MOLIGOD_POLL_MINUTES: '360',
  });
  config.port = 0; // loadConfig 的 PORT 最小值限制为 1，测试改为让系统分配随机空闲端口
  assert.deepEqual(config.site.enabledDatasets, ['moligod']);
  assert.equal(config.site.defaultDataset, 'moligod');
  assert.equal(config.site.enableCsvImport, false);
  assert.equal(config.site.enableOrziceCollect, false);
  assert.equal(config.site.seedSnapshot, false);

  let historyBase = 500;
  const fakeClient = {
    async fetchCurrentList() {
      return [
        { item_id: '80000001', name: '测试弹 Alpha' },
        { item_id: '80000002', name: '测试弹 Beta' },
      ];
    },
    async fetchDailyHistory(name) {
      return { code: 0, data: makeHistory({ base: name.includes('Alpha') ? historyBase : historyBase - 20 }) };
    },
  };

  const runtime = await startServer({
    config,
    logger: silentLogger,
    moligodSchedulerOptions: {
      client: fakeClient,
      initialDelayMs: 30,
      sleepImpl: async () => {},
    },
  });
  const baseUrl = `http://127.0.0.1:${runtime.port}`;

  try {
    // Orzice 调度器未创建；即使磁盘上有快照 HTML，也不写入 snapshot 数据集
    assert.equal(runtime.scheduler, null);
    const snapshotRow = runtime.db.prepare(`SELECT key FROM datasets WHERE key = 'snapshot'`).get();
    assert.equal(snapshotRow, undefined);

    // 后台自动同步（无任何手动 POST 请求）完成后，/api/leaderboard 不带 dataset 即返回日线榜
    await waitFor(async () => {
      const r = await getJson(baseUrl, '/api/leaderboard');
      return r.status === 200 && r.body.summary && r.body.summary.ranked_total === 2;
    }, { timeout: 8000, interval: 60 });

    const ov = await getJson(baseUrl, '/api/overview');
    assert.equal(ov.status, 200);
    assert.equal(ov.body.datasets.length, 1);
    assert.equal(ov.body.datasets[0].key, 'moligod');
    assert.equal(ov.body.default_dataset, 'moligod');
    assert.equal(ov.body.live.enabled, false);
    assert.equal(ov.body.moligod.enabled, true);
    assert.equal(ov.body.moligod.poll_minutes, 360);
    assert.equal(ov.body.moligod.scheduler_started, true);
    assert.ok(ov.body.moligod.next_run_at, '后台应已排定下一次自动同步时间');

    // 默认 30 天窗口截止最新完整自然日 2026-12-28，曲线接口默认也是 moligod
    const lb = await getJson(baseUrl, '/api/leaderboard?tax=0');
    assert.equal(lb.body.dataset.key, 'moligod');
    assert.equal(lb.body.period.end, '2026-12-28');
    assert.equal(lb.body.period.days, 30);
    assert.equal(lb.body.labels.high, '每日最高价');
    assert.equal(lb.body.labels.sampled, false);
    assert.equal(lb.body.items[0].partial, false);

    const series = await getJson(baseUrl, '/api/item/80000001/series');
    assert.equal(series.status, 200);
    assert.equal(series.body.dataset.key, 'moligod');

    // 旧数据源请求被拒绝，未知 key 仍返回参数错误 400
    for (const ds of ['snapshot', 'csv', 'live']) {
      const r = await getJson(baseUrl, `/api/leaderboard?dataset=${ds}`);
      assert.equal(r.status, 404);
      assert.equal(r.body.error.code, 'DATASET_NOT_AVAILABLE');
    }
    assert.equal((await getJson(baseUrl, '/api/leaderboard?dataset=bogus')).status, 400);
    assert.equal((await getJson(baseUrl, '/api/export/leaderboard.csv?dataset=snapshot')).status, 404);
    assert.equal((await getJson(baseUrl, '/api/item/80000001/series?dataset=live')).status, 404);

    // 导出接口默认可用（每日行情 CSV 标签为非采样）
    const csvRes = await fetch(`${baseUrl}/api/export/leaderboard.csv`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('MOLIGOD'));

    // CSV 导入与 Orzice 采集接口已关闭
    const imp = await fetch(`${baseUrl}/api/import/csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv' },
      body: '日期,物品编号,子弹型号,每日最高价,每日最低价\n2026-12-01,X1,测试,120,100',
    });
    assert.equal(imp.status, 404);
    assert.equal((await imp.json()).error.code, 'FEATURE_DISABLED');

    const liveRes = await fetch(`${baseUrl}/api/live/collect`, { method: 'POST' });
    assert.equal(liveRes.status, 404);
    assert.equal((await liveRes.json()).error.code, 'FEATURE_DISABLED');

    // 首页 HTML 不再含导入弹窗、数据源标签栏或 Orzice 面板按钮
    const html = await (await fetch(`${baseUrl}/`)).text();
    for (const forbidden of ['btn-open-import', 'import-modal', 'csv-dropzone', 'dataset-tabs', 'btn-live-collect', '导入 CSV']) {
      assert.ok(!html.includes(forbidden), `HTML 不应再包含 ${forbidden}`);
    }
    assert.ok(html.includes('服务端后台定时自动同步'));

    // 模拟跨天 / 上游价格变化后服务端再次自动同步：默认榜单数据随之更新（无需用户操作）
    historyBase = 700;
    const trig = await runtime.moligodScheduler.trigger({ manual: false });
    assert.equal(trig.ok, true);
    const lb2 = await getJson(baseUrl, '/api/leaderboard?tax=0&sort=diff');
    const row = lb2.body.items.find((i) => i.id === '80000001');
    assert.ok(row.low_mean >= 700, `重新同步后低成本均值应更新到新基准，实际 ${row.low_mean}`);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

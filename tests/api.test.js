'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { withServer, getJson, SNAPSHOT_PATH } = require('./helpers');
const { parseSnapshotHtml } = require('../server/snapshot');
const { countPeriod, eachDate, isWeekend } = require('../server/dates');

const SNAPSHOT = parseSnapshotHtml(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));

function expectedFromSnapshot(itemId, start, end) {
  const rows = SNAPSHOT.dailyPrices.filter((p) => p.item_id === String(itemId) && p.date >= start && p.date <= end);
  const byDate = new Map(rows.map((r) => [r.date, r]));
  let hi = 0;
  let lo = 0;
  const counts = countPeriod(start, end);
  for (const date of eachDate(start, end)) {
    const rec = byDate.get(date);
    if (!rec) return null;
    if (isWeekend(date)) hi += rec.high;
    else lo += rec.low;
  }
  const A = hi / counts.weekend_days;
  const B = lo / counts.weekdays;
  return { A, B, diff: A - B, rate: ((A - B) / B) * 100 };
}

async function postCsv(baseUrl, csvText, filename = 'import.csv', extraHeaders = {}) {
  const res = await fetch(`${baseUrl}/api/import/csv`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'X-Filename': encodeURIComponent(filename),
      ...extraHeaders,
    },
    body: csvText,
  });
  const body = await res.json();
  return { status: res.status, body };
}

function sampleCsvJan() {
  const days = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09', '2026-01-10', '2026-01-11'];
  const lines = ['日期,物品编号,子弹型号,每日最高价,每日最低价,口径,弹药等级'];
  days.forEach((date, i) => {
    lines.push(`${date},A,示例子弹 A,${i < 5 ? 120 + i * 2 : 140 + (i - 5) * 4},${i < 5 ? 100 + i : 128 + (i - 5)},9x19mm,3`);
    lines.push(`${date},B,示例子弹 B,${i < 5 ? 520 + i * 2 : 590 + (i - 5) * 10},${i < 5 ? 480 + i : 560 + (i - 5)},5.56x45mm,4`);
  });
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

test('静态资源与初始 overview：默认历史快照，CSV/自动采集未启用', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-29T12:00:00+08:00') });
  await withServer(async ({ baseUrl }) => {
    const home = await fetch(`${baseUrl}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
    const html = await home.text();
    assert.match(html, /三角洲行动 · 子弹价差榜/);
    assert.match(html, /历史快照/);
    assert.equal((await fetch(`${baseUrl}/styles.css`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/app.js`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/nope`)).status, 404);

    const { status, body } = await getJson(baseUrl, '/api/overview');
    assert.equal(status, 200);
    assert.equal(body.default_dataset, 'snapshot');
    assert.equal(body.today_beijing, '2026-12-29');
    const snapshot = body.datasets.find((d) => d.key === 'snapshot');
    assert.equal(snapshot.available, true);
    assert.equal(snapshot.cutoff_date, '2026-12-29');
    assert.equal(snapshot.default_end, '2026-12-29');
    assert.equal(snapshot.stats.items, 83);
    assert.equal(snapshot.stats.daily_rows, 1530);
    assert.equal(snapshot.price_basis, 'daily_extreme');
    assert.equal(snapshot.meta.complete_rows, 51);
    assert.equal(snapshot.meta.missing_rows, 32);
    assert.equal(body.datasets.find((d) => d.key === 'csv').available, false);
    const liveDs = body.datasets.find((d) => d.key === 'live');
    assert.equal(liveDs.available, false);
    assert.equal(liveDs.default_end, '2026-12-28');
    assert.equal(liveDs.max_date, '2026-12-29');
    assert.equal(body.live.configured, false);
    assert.equal(body.live.enabled, false);
    assert.equal(body.live.token_env, 'ORZICE_API_TOKEN');
    assert.equal(body.live.poll_minutes, 10);
    assert.equal(body.live.today_incomplete, true);
    assert.equal(JSON.stringify(body).includes('token='), false);
  });
});

test('默认排行榜（最近 30 天，截至快照最新日期）：22 工作日 / 8 周末日，前三名精确匹配', async () => {
  await withServer(async ({ baseUrl }) => {
    const { status, body } = await getJson(baseUrl, '/api/leaderboard');
    assert.equal(status, 200);
    assert.equal(body.dataset.key, 'snapshot');
    assert.equal(body.dataset.mode, 'snapshot');
    assert.equal(body.dataset.price_basis, 'daily_extreme');
    assert.equal(body.labels.low_mean, '周一至周五最低价均值');
    assert.equal(body.labels.high_mean, '周末最高价均值');
    assert.equal(body.labels.sampled, false);
    assert.equal(body.period.start, '2026-11-30');
    assert.equal(body.period.end, '2026-12-29');
    assert.equal(body.period.days, 30);
    assert.equal(body.period.weekdays, 22);
    assert.equal(body.period.weekend_days, 8);
    assert.equal(body.period.is_default, true);
    assert.equal(body.period.includes_incomplete_day, false);
    assert.equal(body.summary.ranked_total, 51);
    assert.equal(body.summary.ranked_count, 51);
    assert.equal(body.summary.missing_total, 32);
    assert.equal(body.summary.missing_count, 32);
    assert.equal(body.summary.total_count, 83);
    assert.equal(body.summary.filtered, false);
    assert.equal(body.summary.last_updated_kind, 'snapshot_loaded');
    assert.equal(body.facets.has_metadata, false);

    const top = body.items.slice(0, 3);
    assert.deepEqual(top.map((i) => i.name), ['.50 AE FMJ', '12 Gauge独头 RIP', '玻纤柳叶箭矢']);
    assert.deepEqual(top.map((i) => i.rank), [1, 2, 3]);
    assert.equal(top[0].high_mean, 1043.75);
    assert.ok(Math.abs(top[0].low_mean - 607.0454545454545) < 1e-12);
    assert.ok(Math.abs(top[0].diff - 436.7045454545455) < 1e-12);
    assert.ok(Math.abs(top[0].rate - 71.9393485585923) < 1e-12);
    assert.equal(top[0].weekend_days, 8);
    assert.equal(top[0].weekdays, 22);
    assert.equal(top[0].weekend_high_sum, 8350);
    assert.equal(top[0].weekday_low_sum, 13355);
    assert.equal(top[1].rate.toFixed(2), '68.33');
    assert.equal(top[2].rate.toFixed(2), '53.26');
    // 不返回旧算法字段
    assert.equal('gap' in top[0], false);
    assert.equal('high' in top[0], false);
    assert.equal('low' in top[0], false);
    // 51 款全部完整，32 款缺失均说明原因
    assert.equal(body.items.every((i) => i.weekend_days_used === 8 && i.weekday_days_used === 22), true);
    assert.equal(body.missing.every((m) => m.reason_code === 'NO_RECORDS' && /原快照仅登记型号与编号/.test(m.reason)), true);
    // 排名按价差率降序
    for (let i = 1; i < body.items.length; i += 1) {
      assert.ok(body.items[i - 1].rate >= body.items[i].rate);
    }
  });
});

test('排序切换、搜索、筛选参数与错误处理', async () => {
  await withServer(async ({ baseUrl }) => {
    const diff = await getJson(baseUrl, '/api/leaderboard?sort=diff');
    assert.equal(diff.status, 200);
    assert.equal(diff.body.sort, 'diff');
    assert.equal(diff.body.items[0].name, '5.7x28mm SS190');
    assert.equal(diff.body.items[0].diff.toFixed(2), '779.26');
    for (let i = 1; i < diff.body.items.length; i += 1) {
      assert.ok(diff.body.items[i - 1].diff >= diff.body.items[i].diff);
    }

    const search = await getJson(baseUrl, '/api/leaderboard?q=' + encodeURIComponent('.50 AE'));
    assert.equal(search.status, 200);
    assert.deepEqual(search.body.items.map((i) => i.name), ['.50 AE FMJ', '.50 AE JHP', '.50 AE HP']);
    assert.deepEqual(search.body.items.map((i) => i.rank), [1, 7, 45]);
    assert.equal(search.body.summary.filtered, true);
    assert.equal(search.body.summary.ranked_count, 3);
    assert.equal(search.body.summary.ranked_total, 51);

    const byId = await getJson(baseUrl, '/api/leaderboard?q=614');
    assert.deepEqual(byId.body.items.map((i) => i.id), ['614']);

    const none = await getJson(baseUrl, '/api/leaderboard?q=zzzz-no-such');
    assert.equal(none.body.items.length, 0);
    assert.equal(none.body.missing.length, 0);
    assert.equal(none.body.summary.ranked_count, 0);
    assert.equal(none.body.summary.ranked_total, 51);

    const badSort = await getJson(baseUrl, '/api/leaderboard?sort=name');
    assert.equal(badSort.status, 400);
    assert.equal(badSort.body.error.code, 'INVALID_SORT');
    const onlyStart = await getJson(baseUrl, '/api/leaderboard?start=2026-12-01');
    assert.equal(onlyStart.status, 400);
    assert.equal(onlyStart.body.error.code, 'MISSING_DATE');
    const badDate = await getJson(baseUrl, '/api/leaderboard?start=2026-02-30&end=2026-03-01');
    assert.equal(badDate.status, 400);
    assert.equal(badDate.body.error.code, 'INVALID_DATE');
    const reversed = await getJson(baseUrl, '/api/leaderboard?start=2026-12-29&end=2026-11-30');
    assert.equal(reversed.status, 400);
    assert.equal(reversed.body.error.code, 'INVALID_RANGE');
    const tooLong = await getJson(baseUrl, '/api/leaderboard?start=2025-01-01&end=2026-12-29');
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.body.error.code, 'RANGE_TOO_LONG');
    const badDataset = await getJson(baseUrl, '/api/leaderboard?dataset=nope');
    assert.equal(badDataset.status, 400);
    assert.equal(badDataset.body.error.code, 'INVALID_DATASET');
    const noCsv = await getJson(baseUrl, '/api/leaderboard?dataset=csv');
    assert.equal(noCsv.status, 404);
    assert.equal(noCsv.body.error.code, 'DATASET_NOT_AVAILABLE');
    const badGrade = await getJson(baseUrl, '/api/leaderboard?grade=9');
    assert.equal(badGrade.status, 400);
    assert.equal(badGrade.body.error.code, 'INVALID_FILTER');
  });
});

test('近 7 天 / 14 天：天数、分母与排名值按所选窗口动态变化', async () => {
  await withServer(async ({ baseUrl }) => {
    const seven = await getJson(baseUrl, '/api/leaderboard?start=2026-12-23&end=2026-12-29');
    assert.equal(seven.status, 200);
    assert.deepEqual(
      [seven.body.period.start, seven.body.period.end, seven.body.period.days, seven.body.period.weekdays, seven.body.period.weekend_days],
      ['2026-12-23', '2026-12-29', 7, 5, 2]
    );
    assert.equal(seven.body.summary.ranked_total, 51);
    const pbp7 = seven.body.items.find((i) => i.id === '661');
    const exp7 = expectedFromSnapshot('661', '2026-12-23', '2026-12-29');
    assert.ok(Math.abs(pbp7.high_mean - exp7.A) < 1e-12);
    assert.ok(Math.abs(pbp7.low_mean - exp7.B) < 1e-12);
    assert.ok(Math.abs(pbp7.rate - exp7.rate) < 1e-10);
    assert.equal(pbp7.weekend_days, 2);
    assert.equal(pbp7.weekdays, 5);

    const fourteen = await getJson(baseUrl, '/api/leaderboard?start=2026-12-16&end=2026-12-29');
    assert.deepEqual(
      [fourteen.body.period.days, fourteen.body.period.weekdays, fourteen.body.period.weekend_days],
      [14, 10, 4]
    );
    const pbp14 = fourteen.body.items.find((i) => i.id === '661');
    const exp14 = expectedFromSnapshot('661', '2026-12-16', '2026-12-29');
    assert.ok(Math.abs(pbp14.rate - exp14.rate) < 1e-10);
    // 30 天 / 14 天 / 7 天窗口的工作日天数不同，工作日低价均值不应全部相同
    const pbp30 = seven.body.items.find((i) => i.id === '661');
    assert.notEqual(pbp7.low_mean, pbp14.low_mean);
    assert.notEqual(pbp30.weekdays, 22); // 确认 7 天窗口分母为 5，而不是固定 22
  });
});

test('跨月 / 跨年自定义区间：日历计数正确，无数据时不编造排名', async () => {
  await withServer(async ({ baseUrl }) => {
    const crossYear = await getJson(baseUrl, '/api/leaderboard?start=2025-12-22&end=2026-01-04');
    assert.equal(crossYear.status, 200);
    assert.deepEqual(
      [crossYear.body.period.start, crossYear.body.period.end, crossYear.body.period.days, crossYear.body.period.weekdays, crossYear.body.period.weekend_days],
      ['2025-12-22', '2026-01-04', 14, 10, 4]
    );
    assert.equal(crossYear.body.summary.ranked_total, 0);
    assert.equal(crossYear.body.summary.missing_total, 83);
    assert.equal(crossYear.body.items.length, 0);
    assert.equal(crossYear.body.missing.length, 83);
    assert.equal(crossYear.body.missing.every((m) => m.reason_code === 'NO_RECORDS'), true);

    const overlapping = await getJson(baseUrl, '/api/leaderboard?start=2026-11-30&end=2027-01-03');
    assert.equal(overlapping.status, 200);
    const expectedCounts = countPeriod('2026-11-30', '2027-01-03');
    assert.equal(overlapping.body.period.days, 35);
    assert.equal(overlapping.body.period.weekdays, expectedCounts.weekdays);
    assert.equal(overlapping.body.period.weekend_days, expectedCounts.weekend_days);
    // 2026-12-30 之后无数据：51 款仅有 30 天有效数据仍入榜并标 partial；原快照就缺失的 32 款仍是无记录
    assert.equal(overlapping.body.summary.ranked_total, 51);
    assert.equal(overlapping.body.summary.partial_total, 51);
    assert.equal(overlapping.body.summary.missing_total, 32);
    assert.equal(overlapping.body.missing.filter((m) => m.reason_code === 'NO_RECORDS').length, 32);
    assert.equal(overlapping.body.missing.some((m) => m.reason_code === 'INCOMPLETE_RECORD'), false);
    const partial614 = overlapping.body.items.find((m) => m.id === '614');
    assert.equal(partial614.partial, true);
    assert.equal(partial614.data_days, 30);
    assert.equal(partial614.total_days, 35);
    assert.equal(partial614.missing_days, 5);
    assert.equal(partial614.weekend_days_used, 8);
    assert.equal(partial614.weekday_days_used, 22);
    assert.ok(Math.abs(partial614.rate - 71.9393485585923) < 1e-12);
  });
});

test('逐日序列接口：周末取最高价、工作日取最低价，缺失日期返回 null', async () => {
  await withServer(async ({ baseUrl }) => {
    const res = await getJson(baseUrl, '/api/item/614/series');
    assert.equal(res.status, 200);
    assert.equal(res.body.item.name, '.50 AE FMJ');
    assert.equal(res.body.series.length, 30);
    assert.equal(res.body.summary.complete_days, 30);
    assert.equal(res.body.series.filter((p) => p.is_weekend).length, 8);
    assert.equal(res.body.series.filter((p) => p.participates === 'high').length, 8);
    assert.equal(res.body.series.filter((p) => p.participates === 'low').length, 22);
    assert.equal(res.body.series.every((p) => p.complete && p.participates !== null), true);
    const dec5 = res.body.series.find((p) => p.date === '2026-12-05');
    assert.equal(dec5.weekday, '周六');
    assert.equal(dec5.high, 740);
    assert.equal(dec5.low, 560);
    assert.equal(dec5.participates, 'high');
    const nov30 = res.body.series.find((p) => p.date === '2026-11-30');
    assert.equal(nov30.participates, 'low');

    const missing = await getJson(baseUrl, '/api/item/625/series');
    assert.equal(missing.status, 200);
    assert.equal(missing.body.summary.has_data, false);
    assert.equal(missing.body.series.length, 30);
    assert.equal(missing.body.series.every((p) => p.high === null && p.low === null && p.participates === null), true);

    const partial = await getJson(baseUrl, '/api/item/614/series?start=2026-12-28&end=2027-01-02');
    assert.equal(partial.status, 200);
    assert.equal(partial.body.series.length, 6);
    assert.equal(partial.body.summary.complete_days, 2);
    assert.equal(partial.body.series[2].high, null);
    assert.equal(partial.body.series[2].low, null);
    assert.equal(partial.body.series[5].date, '2027-01-02');

    const notFound = await getJson(baseUrl, '/api/item/no-such/series');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.error.code, 'ITEM_NOT_FOUND');
  });
});

test('导出 CSV：UTF-8 BOM、中文表头、原始精度、筛选与日期范围生效', async () => {
  await withServer(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/export/leaderboard.csv`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.headers.get('content-disposition'), /filename\*=UTF-8''/);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
    const text = buf.toString('utf8');
    const lines = text.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.match(lines[0], /^排名,物品编号,子弹型号,周一至周五最低价均值\(B\),周末最高价均值\(A\),每发均价差\(A-B\),价差率\(%\),口径,弹药等级,统计开始,统计结束,工作日天数,周末天数,数据性质,有效数据天数,数据备注$/);
    assert.equal(lines.length, 52);
    assert.match(lines[1], /^1,614,\.50 AE FMJ,607\.0454545454545,1043\.75,436\.7045454545455,71\.9393485585923,,,2026-11-30,2026-12-29,22,8,历史快照（非实时）,30,满窗口数据$/);

    const filtered = await fetch(`${baseUrl}/api/export/leaderboard.csv?q=${encodeURIComponent('.50 AE')}&sort=diff`);
    const filteredLines = (await filtered.text()).replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.equal(filteredLines.length, 4);
    assert.match(filteredLines[1], /,614,\.50 AE FMJ,/);
    assert.match(filteredLines[2], /,615,\.50 AE JHP,/);

    const dailyRes = await fetch(`${baseUrl}/api/export/daily.csv`);
    assert.equal(dailyRes.status, 200);
    const dailyBuf = Buffer.from(await dailyRes.arrayBuffer());
    assert.deepEqual([...dailyBuf.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
    const dailyLines = dailyBuf.toString('utf8').replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.match(dailyLines[0], /^日期,星期,物品编号,子弹型号,每日最高价,每日最低价,是否周末,参与计算价格,口径,弹药等级$/);
    assert.equal(dailyLines.length, 1 + 51 * 30);
    assert.ok(dailyLines.includes('2026-12-05,周六,661,9x19mm PBP,1576,1306,是,最高价,,'));
    assert.ok(dailyLines.includes('2026-11-30,周一,661,9x19mm PBP,1516,1366,否,最低价,,'));

    const dailyFiltered = await fetch(`${baseUrl}/api/export/daily.csv?q=614`);
    const dfLines = (await dailyFiltered.text()).replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.equal(dfLines.length, 31);

    const emptyDaily = await fetch(`${baseUrl}/api/export/daily.csv?start=2025-12-22&end=2026-01-04`);
    const edLines = (await emptyDaily.text()).replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.equal(edLines.length, 1); // 只有表头，不补 0
  });
});

test('CSV 导入接口：重复导入幂等、修正更新、筛选生效、导出再导入往返', async () => {
  await withServer(async ({ baseUrl }) => {
    const csv = sampleCsvJan();
    const first = await postCsv(baseUrl, csv, 'sample.csv');
    assert.equal(first.status, 200);
    assert.equal(first.body.accepted_rows, 14);
    assert.equal(first.body.inserted, 14);
    assert.equal(first.body.updated, 0);
    assert.equal(first.body.unchanged, 0);
    assert.equal(first.body.skipped_rows, 0);
    assert.equal(first.body.dataset_items, 2);

    const second = await postCsv(baseUrl, csv, 'sample.csv');
    assert.equal(second.body.inserted, 0);
    assert.equal(second.body.updated, 0);
    assert.equal(second.body.unchanged, 14);
    const countAfterSecond = await getJson(baseUrl, '/api/export/daily.csv?dataset=csv&start=2026-01-05&end=2026-01-11');
    assert.equal(countAfterSecond.text.replace(/^\uFEFF/, '').trimEnd().split('\r\n').length, 15);

    const fixed = csv.replace('2026-01-05,A,示例子弹 A,120,100,9x19mm,3', '2026-01-05,A,示例子弹 A,126,100,9x19mm,3');
    const third = await postCsv(baseUrl, fixed, 'fixed.csv');
    assert.equal(third.body.inserted, 0);
    assert.equal(third.body.updated, 1);
    assert.equal(third.body.unchanged, 13);

    // 缺 3 个工作日的 C：只有 4 天数据，但周末与工作日均有有效价格 → 入榜并标注仅 4/7 天数据
    const partial = '日期,物品编号,子弹型号,每日最高价,每日最低价,口径,弹药等级\n' +
      '2026-01-05,C,缺三天,120,100,9x19mm,3\n2026-01-06,C,缺三天,122,102,9x19mm,3\n' +
      '2026-01-10,C,缺三天,140,128,9x19mm,3\n2026-01-11,C,缺三天,144,130,9x19mm,3\n';
    const p = await postCsv(baseUrl, partial);
    assert.equal(p.status, 200);
    assert.equal(p.body.inserted, 4);

    const overview = await getJson(baseUrl, '/api/overview');
    const csvDs = overview.body.datasets.find((d) => d.key === 'csv');
    assert.equal(csvDs.available, true);
    assert.equal(csvDs.cutoff_date, '2026-01-11');
    assert.equal(csvDs.default_end, '2026-01-11');
    assert.equal(csvDs.stats.items, 3);
    assert.equal(csvDs.stats.daily_rows, 18);

    const board = await getJson(baseUrl, '/api/leaderboard?dataset=csv&start=2026-01-05&end=2026-01-11');
    assert.equal(board.status, 200);
    assert.equal(board.body.dataset.mode, 'csv');
    assert.equal(board.body.period.weekdays, 5);
    assert.equal(board.body.period.weekend_days, 2);
    assert.deepEqual(board.body.items.map((i) => i.id).sort(), ['A', 'B', 'C']);
    assert.equal(board.body.summary.missing_total, 0);
    assert.equal(board.body.summary.partial_total, 1);
    const cItem = board.body.items.find((i) => i.id === 'C');
    assert.equal(cItem.partial, true);
    assert.equal(cItem.data_days, 4);
    assert.equal(cItem.total_days, 7);
    assert.equal(cItem.missing_days, 3);
    assert.equal(cItem.weekend_days_used, 2);
    assert.equal(cItem.weekday_days_used, 2);
    assert.equal(cItem.high_mean, 142); // (140 + 144) / 2
    assert.equal(cItem.low_mean, 101); // (100 + 102) / 2，不除以 5，也不补 0
    assert.ok(Math.abs(cItem.rate - (41 / 101) * 100) < 1e-12);

    // 部分数据型号的排行榜 CSV 导出带有天数与备注列
    const partialCsv = await fetch(`${baseUrl}/api/export/leaderboard.csv?dataset=csv&start=2026-01-05&end=2026-01-11`);
    const partialLines = (await partialCsv.text()).replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.match(partialLines[0], /,有效数据天数,数据备注$/);
    const cCsvLine = partialLines.find((l) => l.includes(',C,'));
    assert.match(cCsvLine, /,4,仅 4\/7 天数据$/);

    assert.equal(board.body.facets.has_metadata, true);
    assert.deepEqual(board.body.facets.calibers, ['5.56x45mm', '9x19mm']);
    assert.deepEqual(board.body.facets.grades, [3, 4]);

    const byCaliber = await getJson(baseUrl, '/api/leaderboard?dataset=csv&start=2026-01-05&end=2026-01-11&caliber=9x19mm');
    assert.deepEqual(byCaliber.body.items.map((i) => i.id).sort(), ['A', 'C']);
    assert.equal(byCaliber.body.summary.ranked_total, 3);
    assert.equal(byCaliber.body.summary.ranked_count, 2);
    const byGrade = await getJson(baseUrl, '/api/leaderboard?dataset=csv&start=2026-01-05&end=2026-01-11&grade=4');
    assert.deepEqual(byGrade.body.items.map((i) => i.id), ['B']);

    // 导出 CSV 数据集（含口径/等级），再原样导入应全部未变化
    const exported = await fetch(`${baseUrl}/api/export/daily.csv?dataset=csv&start=2026-01-05&end=2026-01-11`);
    const exportedText = await exported.text();
    assert.match(exportedText, /2026-01-05,周一,A,示例子弹 A,126,100,否,最低价,9x19mm,3/);
    assert.equal(exportedText.replace(/^\uFEFF/, '').trimEnd().split('\r\n').length, 19);
    const roundtrip = await postCsv(baseUrl, exportedText, 'roundtrip.csv');
    assert.equal(roundtrip.status, 200);
    assert.equal(roundtrip.body.accepted_rows, 18);
    assert.equal(roundtrip.body.inserted, 0);
    assert.equal(roundtrip.body.unchanged, 18);

    // 非法 CSV 不破坏现有数据
    const missingCol = await postCsv(baseUrl, '日期,物品编号,子弹型号,每日最高价\n2026-01-05,A,X,120\n');
    assert.equal(missingCol.status, 400);
    assert.equal(missingCol.body.error.code, 'CSV_MISSING_COLUMNS');
    const zeroRow = await postCsv(baseUrl, '日期,物品编号,子弹型号,每日最高价,每日最低价\n2026-01-05,D,零值,0,100\n');
    assert.equal(zeroRow.status, 422);
    assert.equal(zeroRow.body.error.code, 'CSV_NO_VALID_ROWS');
    assert.equal(zeroRow.body.error.details.errors.length, 1);
    const emptyBody = await fetch(`${baseUrl}/api/import/csv`, { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: '' });
    assert.equal(emptyBody.status, 400);
    const afterBad = await getJson(baseUrl, '/api/leaderboard?dataset=csv&start=2026-01-05&end=2026-01-11');
    assert.equal(afterBad.body.summary.ranked_total, 3);
    assert.equal(afterBad.body.summary.missing_total, 0);
    // 历史快照完全未受影响
    const snapshot = await getJson(baseUrl, '/api/leaderboard');
    assert.equal(snapshot.body.summary.ranked_total, 51);
    assert.equal(snapshot.body.items[0].name, '.50 AE FMJ');
  });
});

test('快照每日行情 CSV 导出后可完整导入为 CSV 数据源，前三名保持一致', async () => {
  let exportedText = '';
  await withServer(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/export/daily.csv`);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
    exportedText = bytes.toString('utf8');
    assert.ok(exportedText.startsWith('\uFEFF'));
  });
  await withServer(async ({ baseUrl }) => {
    const imported = await postCsv(baseUrl, exportedText, 'snapshot-export.csv');
    assert.equal(imported.status, 200);
    assert.equal(imported.body.accepted_rows, 1530);
    assert.equal(imported.body.inserted, 1530);
    assert.equal(imported.body.skipped_rows, 0);
    const board = await getJson(baseUrl, '/api/leaderboard?dataset=csv');
    assert.equal(board.status, 200);
    assert.equal(board.body.dataset.mode, 'csv');
    assert.equal(board.body.dataset.price_basis, 'daily_extreme');
    assert.equal(board.body.period.start, '2026-11-30');
    assert.equal(board.body.period.end, '2026-12-29');
    assert.equal(board.body.period.weekdays, 22);
    assert.equal(board.body.period.weekend_days, 8);
    assert.equal(board.body.summary.ranked_total, 51);
    assert.equal(board.body.summary.missing_total, 0);
    assert.deepEqual(board.body.items.slice(0, 3).map((i) => i.name), ['.50 AE FMJ', '12 Gauge独头 RIP', '玻纤柳叶箭矢']);
    assert.ok(Math.abs(board.body.items[0].rate - 71.9393485585923) < 1e-12);
    assert.equal(board.body.facets.has_metadata, false);
  });
});

test('自动采集接口：未配置 Token 时返回明确错误；管理令牌保护生效', async () => {
  await withServer(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/live/collect`, { method: 'POST' });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.error.code, 'LIVE_NOT_CONFIGURED');
    assert.match(body.error.message, /ORZICE_API_TOKEN/);
  });
  await withServer(async ({ baseUrl }) => {
    const wrong = await fetch(`${baseUrl}/api/live/collect`, { method: 'POST', headers: { 'X-Admin-Token': 'wrong' } });
    assert.equal(wrong.status, 403);
    const ok = await fetch(`${baseUrl}/api/live/collect`, { method: 'POST', headers: { 'X-Admin-Token': 'secret-admin' } });
    const body = await ok.json();
    assert.equal(ok.status, 400);
    assert.equal(body.error.code, 'LIVE_NOT_CONFIGURED');
  }, { env: { adminToken: 'secret-admin' } });
});

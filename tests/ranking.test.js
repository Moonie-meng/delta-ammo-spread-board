'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeRanking, buildSeries } = require('../server/ranking');
const { countPeriod, addDays, eachDate, weekdayOf, isWeekend, weekdayName, isValidDate } = require('../server/dates');
const { parseSnapshotHtml } = require('../server/snapshot');
const { SNAPSHOT_PATH } = require('./helpers');
const fs = require('node:fs');

function completePrices(itemId, start, end, fn) {
  const byDate = {};
  for (const date of eachDate(start, end)) byDate[date] = fn(date);
  return new Map([[String(itemId), byDate]]);
}

function item(id, name = `子弹 ${id}`) {
  return { id: String(id), name };
}

test('日期工具：按星期分组，不依赖本地时区', () => {
  assert.equal(weekdayOf('2026-11-30'), 0); // 周一
  assert.equal(weekdayName('2026-11-30'), '周一');
  assert.equal(weekdayOf('2026-12-05'), 5); // 周六
  assert.equal(weekdayOf('2026-12-06'), 6); // 周日
  assert.equal(isWeekend('2026-12-04'), false);
  assert.equal(isWeekend('2026-12-05'), true);
  assert.equal(isWeekend('2026-12-06'), true);
  assert.equal(isWeekend('2026-12-07'), false);
  assert.equal(isValidDate('2026-02-29'), false);
  assert.equal(isValidDate('2024-02-29'), true);
  assert.equal(isValidDate('2026-02-30'), false);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2027-01-01', -1), '2026-12-31');
  assert.equal(eachDate('2026-12-30', '2027-01-02').join(','), '2026-12-30,2026-12-31,2027-01-01,2027-01-02');
});

test('验收区间 2026-11-30 至 2026-12-29：30 天 = 22 个工作日 + 8 个周末日', () => {
  assert.deepEqual(countPeriod('2026-11-30', '2026-12-29'), { days: 30, weekdays: 22, weekend_days: 8 });
});

test('跨月与跨年：自然日连续，周末天数按真实日历动态计算', () => {
  assert.deepEqual(countPeriod('2025-12-22', '2026-01-04'), { days: 14, weekdays: 10, weekend_days: 4 });
  assert.deepEqual(countPeriod('2026-12-26', '2027-01-01'), { days: 7, weekdays: 5, weekend_days: 2 });
  assert.deepEqual(countPeriod('2026-12-28', '2027-01-03'), { days: 7, weekdays: 5, weekend_days: 2 });
  // 同为 30 天，起止星期不同 -> 周末天数分别为 10、9、8
  assert.deepEqual(countPeriod('2026-01-03', '2026-02-01'), { days: 30, weekdays: 20, weekend_days: 10 });
  assert.deepEqual(countPeriod('2026-02-01', '2026-03-02'), { days: 30, weekdays: 21, weekend_days: 9 });
  assert.deepEqual(countPeriod('2026-02-02', '2026-03-03'), { days: 30, weekdays: 22, weekend_days: 8 });
});

test('30 天窗口周末天数为 10 / 9 / 8 时，分母随之变化且结果与独立计算一致', () => {
  const allStart = '2026-01-01';
  const allEnd = '2026-03-10';
  const prices = completePrices('1', allStart, allEnd, (date) => {
    const dow = weekdayOf(date);
    const day = Number(date.slice(8, 10));
    return dow >= 5 ? { high: 200 + day, low: 100 } : { high: 300, low: 80 + (dow === 0 ? 20 : 0) + (day % 7) };
  });

  for (const [start, end, expected] of [
    ['2026-01-03', '2026-02-01', { days: 30, weekdays: 20, weekend_days: 10 }],
    ['2026-02-01', '2026-03-02', { days: 30, weekdays: 21, weekend_days: 9 }],
    ['2026-02-02', '2026-03-03', { days: 30, weekdays: 22, weekend_days: 8 }],
  ]) {
    let highSum = 0;
    let lowSum = 0;
    for (const date of eachDate(start, end)) {
      const rec = prices.get('1')[date];
      if (isWeekend(date)) highSum += rec.high;
      else lowSum += rec.low;
    }
    const A = highSum / expected.weekend_days;
    const B = lowSum / expected.weekdays;
    const result = computeRanking({ items: [item(1)], prices, start, end });
    assert.deepEqual(result.period, { start, end, ...expected });
    const row = result.ranked[0];
    assert.equal(row.weekend_days, expected.weekend_days);
    assert.equal(row.weekdays, expected.weekdays);
    assert.equal(row.weekend_high_sum, highSum);
    assert.equal(row.weekday_low_sum, lowSum);
    assert.ok(Math.abs(row.high_mean - A) < 1e-12);
    assert.ok(Math.abs(row.low_mean - B) < 1e-12);
    assert.ok(Math.abs(row.rate - ((A - B) / B) * 100) < 1e-10);
  }
});

test('跨年 14 天窗口可以正常计算（2025-12-22 至 2026-01-04）', () => {
  const prices = completePrices('7', '2025-12-22', '2026-01-04', (date) => (
    isWeekend(date) ? { high: 200, low: 180 } : { high: 160, low: 100 }
  ));
  const result = computeRanking({ items: [item(7)], prices, start: '2025-12-22', end: '2026-01-04' });
  assert.equal(result.period.days, 14);
  assert.equal(result.period.weekdays, 10);
  assert.equal(result.period.weekend_days, 4);
  assert.equal(result.ranked.length, 1);
  assert.equal(result.ranked[0].high_mean, 200);
  assert.equal(result.ranked[0].low_mean, 100);
  assert.equal(result.ranked[0].rate, 100);
});

test('严格按星期分组取价，不做“最高 8 天 / 最低 22 天”挑值', () => {
  // 30 天里工作日最低价故意设成比周末还高、周末最高价设成比工作日还低，
  // 如果错误地按价格排序挑 8 高 / 22 低，结果会完全不同。
  const start = '2026-11-30';
  const end = '2026-12-29';
  const prices = completePrices('x', start, end, (date) => (
    isWeekend(date) ? { high: 110, low: 90 } : { high: 300, low: 250 }
  ));
  const result = computeRanking({ items: [item('x', '反例子弹')], prices, start, end });
  const row = result.ranked[0];
  assert.equal(row.high_mean, 110); // 周末最高价均值，而不是最高的 8 天
  assert.equal(row.low_mean, 250); // 工作日最低价均值，而不是最低的 22 天
  assert.ok(Math.abs(row.diff - (-140)) < 1e-9);
  assert.ok(Math.abs(row.rate - (-56)) < 1e-9);
});

test('原始精度排序：两位小数显示相同的型号，仍按未舍入值决定先后', () => {
  const start = '2026-12-04'; // 周五
  const end = '2026-12-07'; // 周一 -> 2 个工作日 + 2 个周末日
  const make = (id, name, weekendHigh) => {
    const map = {};
    for (const date of eachDate(start, end)) {
      map[date] = isWeekend(date) ? { high: weekendHigh, low: 1 } : { high: 999999, low: 100000 };
    }
    return [String(id), map];
  };
  const prices = new Map([
    make('a', 'A 稍低', 100100),
    make('b', 'B 稍高', 100101),
  ]);
  const result = computeRanking({ items: [item('a', 'A 稍低'), item('b', 'B 稍高')], prices, start, end, sort: 'rate' });
  assert.equal(result.ranked[0].id, 'b');
  assert.equal(result.ranked[1].id, 'a');
  assert.ok(result.ranked[0].rate > result.ranked[1].rate);
  // 页面保留两位小数后两者都是 0.10%
  assert.equal(result.ranked[0].rate.toFixed(2), '0.10');
  assert.equal(result.ranked[1].rate.toFixed(2), '0.10');
  // 原始精度未被提前舍入
  assert.ok(Math.abs(result.ranked[0].rate - 0.101) < 1e-9);
  assert.ok(Math.abs(result.ranked[1].rate - 0.1) < 1e-9);
});

test('默认按价差率降序，可切换为按每发均价差降序', () => {
  const start = '2026-11-30';
  const end = '2026-12-06'; // 5 工作日 + 2 周末
  const prices = new Map();
  // 高价差率、低价差额：B=10, A=16 -> diff 6, rate 60%
  prices.set('1', Object.fromEntries(eachDate(start, end).map((d) => [d, isWeekend(d) ? { high: 16, low: 1 } : { high: 99, low: 10 }])));
  // 低价差率、高价差额：B=1000, A=1200 -> diff 200, rate 20%
  prices.set('2', Object.fromEntries(eachDate(start, end).map((d) => [d, isWeekend(d) ? { high: 1200, low: 1 } : { high: 9999, low: 1000 }])));
  const byRate = computeRanking({ items: [item(1), item(2)], prices, start, end, sort: 'rate' });
  assert.deepEqual(byRate.ranked.map((r) => [r.rank, r.id, r.rate]), [[1, '1', 60], [2, '2', 20]]);
  const byDiff = computeRanking({ items: [item(1), item(2)], prices, start, end, sort: 'diff' });
  assert.deepEqual(byDiff.ranked.map((r) => [r.rank, r.id, r.diff]), [[1, '2', 200], [2, '1', 6]]);
});

test('不足窗口但两组均有有效价格的型号入榜并标注天数；整组缺失、B=0、无记录仍单列且不补 0', () => {
  const start = '2026-11-30';
  const end = '2026-12-06'; // 7 天：5 工作日 + 2 周末
  const full = (highWeekend, lowWeekday) => Object.fromEntries(eachDate(start, end).map((d) => [
    d,
    isWeekend(d) ? { high: highWeekend, low: 50 } : { high: 200, low: lowWeekday },
  ]));

  const missingDay = full(150, 100);
  delete missingDay['2026-12-02']; // 缺周三
  const missingWeekendHigh = full(150, 100);
  for (const d of eachDate(start, end)) if (isWeekend(d)) missingWeekendHigh[d].high = null;
  const missingWeekdayLow = full(150, 100);
  for (const d of eachDate(start, end)) if (!isWeekend(d)) missingWeekdayLow[d].low = null;
  const zeroLow = full(150, 100);
  for (const d of eachDate(start, end)) if (!isWeekend(d)) zeroLow[d].low = 0;
  const weekdayHighMissing = full(150, 100);
  weekdayHighMissing['2026-12-01'].high = null; // 仅工作日最高价缺失，不影响公式所需价格

  const prices = new Map([
    ['ok', full(150, 100)],
    ['missing', missingDay],
    ['no-weekend-high', missingWeekendHigh],
    ['no-weekday-low', missingWeekdayLow],
    ['zero-low', zeroLow],
    ['weekday-high-missing', weekdayHighMissing],
  ]);
  const items = [
    item('ok', '完整'), item('missing', '缺一天'), item('no-weekend-high', '缺周末高'),
    item('no-weekday-low', '缺工作日低'), item('zero-low', '低价为0'), item('weekday-high-missing', '工作日高缺失'),
    item('empty', '完全无记录'),
  ];
  const result = computeRanking({ items, prices, start, end });
  const rankedById = new Map(result.ranked.map((r) => [r.id, r]));
  assert.deepEqual([...rankedById.keys()].sort(), ['missing', 'ok', 'weekday-high-missing']);
  assert.equal(rankedById.get('ok').partial, false);
  assert.equal(rankedById.get('ok').data_days, 7);

  const partialRow = rankedById.get('missing');
  assert.equal(partialRow.partial, true);
  assert.equal(partialRow.data_days, 6);
  assert.equal(partialRow.total_days, 7);
  assert.equal(partialRow.weekend_days_used, 2);
  assert.equal(partialRow.weekday_days_used, 4); // 分母是 4 而非日历上的 5，缺失日不补 0
  assert.equal(partialRow.weekdays, 5);
  assert.equal(partialRow.missing_days, 1);
  assert.equal(partialRow.complete_days, 6);
  assert.equal(partialRow.high_mean, 150);
  assert.equal(partialRow.low_mean, 100);
  assert.equal(partialRow.rate, 50);

  const whm = rankedById.get('weekday-high-missing');
  assert.equal(whm.partial, false); // 工作日高价不参与 A/B 公式，因此公式数据是满的
  assert.equal(whm.weekday_days_used, 5);
  assert.equal(whm.missing_days, 1);

  const byId = new Map(result.missing.map((m) => [m.id, m]));
  assert.equal(result.missing.length, 4);
  assert.deepEqual([...byId.keys()].sort(), ['empty', 'no-weekday-low', 'no-weekend-high', 'zero-low']);
  assert.equal(byId.get('empty').reason_code, 'NO_RECORDS');
  assert.equal(byId.get('no-weekend-high').reason_code, 'MISSING_WEEKEND_HIGH');
  assert.equal(byId.get('no-weekday-low').reason_code, 'MISSING_WEEKDAY_LOW');
  assert.equal(byId.get('zero-low').reason_code, 'ZERO_LOW_MEAN');
  assert.match(byId.get('zero-low').reason, /B 为 0/);
  assert.equal(result.ranked.some((r) => r.id === 'empty' || r.id === 'zero-low'), false);
});

test('只有 3 天数据（2 周末 + 1 工作日）在 30 天窗口内也收录，A/B 用实际天数作分母', () => {
  const start = '2026-11-29';
  const end = '2026-12-28'; // 30 天：21 工作日 + 9 周末
  const prices = new Map([['only3', {
    '2026-12-26': { high: 100, low: 90 },
    '2026-12-27': { high: 200, low: 80 },
    '2026-12-28': { high: 110, low: 40 },
  }]]);
  const r = computeRanking({ items: [item('only3', '只有三天'), item('none', '无数据')], prices, start, end });
  assert.equal(r.ranked.length, 1);
  const row = r.ranked[0];
  assert.equal(row.high_mean, 150); // (100 + 200) / 2，而不是 / 9
  assert.equal(row.low_mean, 40); // 40 / 1，而不是 / 21
  assert.equal(row.rate, 275);
  assert.equal(row.data_days, 3);
  assert.equal(row.total_days, 30);
  assert.equal(row.partial, true);
  assert.equal(row.missing_days, 27);
  assert.equal(r.missing.length, 1);
  assert.equal(r.missing[0].reason_code, 'NO_RECORDS');
});

test('区间只有周末或只有工作日时，缺少任一组数据，不参与排名', () => {
  const weekendOnly = computeRanking({
    items: [item('1')],
    prices: new Map([['1', { '2026-12-26': { high: 200, low: 150 }, '2026-12-27': { high: 220, low: 160 } }]]),
    start: '2026-12-26',
    end: '2026-12-27',
  });
  assert.equal(weekendOnly.ranked.length, 0);
  assert.equal(weekendOnly.missing[0].reason_code, 'NO_WEEKDAY');
  assert.match(weekendOnly.missing[0].reason, /没有周一至周五/);

  const weekdayOnly = computeRanking({
    items: [item('1')],
    prices: new Map([['1', { '2026-12-28': { high: 200, low: 150 } }]]),
    start: '2026-12-28',
    end: '2026-12-28',
  });
  assert.equal(weekdayOnly.ranked.length, 0);
  assert.equal(weekdayOnly.missing[0].reason_code, 'NO_WEEKEND');
});

test('每日序列：缺失日期保留 null，周末取最高价参与、工作日取最低价参与', () => {
  const prices = new Map([['1', {
    '2026-12-04': { high: 200, low: 150 }, // 周五 -> low
    '2026-12-05': { high: 220, low: 170 }, // 周六 -> high
    // 12-06 缺失
    '2026-12-07': { high: 210, low: 160 }, // 周一 -> low
  }]]);
  const built = buildSeries({ itemId: '1', prices, start: '2026-12-04', end: '2026-12-07' });
  assert.equal(built.series.length, 4);
  assert.equal(built.series[0].participates, 'low');
  assert.equal(built.series[1].participates, 'high');
  assert.equal(built.series[2].high, null);
  assert.equal(built.series[2].low, null);
  assert.equal(built.series[2].participates, null);
  assert.equal(built.series[3].participates, 'low');
  assert.equal(built.complete_days, 3);
  assert.equal(built.days_with_any, 3);
});

test('验收快照：读取 const rows 原始数组重新计算，前三名与 22/8 天数精确匹配', () => {
  const html = fs.readFileSync(SNAPSHOT_PATH, 'utf8');
  const parsed = parseSnapshotHtml(html);
  assert.equal(parsed.items.length, 51);
  assert.equal(parsed.missing.length, 32);
  assert.equal(parsed.dailyPrices.length, 51 * 30);
  assert.equal(parsed.start_date, '2026-11-30');
  assert.equal(parsed.end_date, '2026-12-29');

  const prices = new Map();
  for (const p of parsed.dailyPrices) {
    if (!prices.has(p.item_id)) prices.set(p.item_id, {});
    prices.get(p.item_id)[p.date] = { high: p.high, low: p.low };
  }
  const result = computeRanking({
    items: parsed.items,
    prices,
    start: '2026-11-30',
    end: '2026-12-29',
    sort: 'rate',
  });
  assert.equal(result.period.weekdays, 22);
  assert.equal(result.period.weekend_days, 8);
  assert.equal(result.ranked.length, 51);
  assert.equal(result.missing.length, 0);

  const [first, second, third] = result.ranked;
  assert.equal(first.name, '.50 AE FMJ');
  assert.equal(first.high_mean, 1043.75);
  assert.ok(Math.abs(first.low_mean - 607.0454545454545) < 1e-12);
  assert.ok(Math.abs(first.diff - 436.7045454545455) < 1e-12);
  assert.ok(Math.abs(first.rate - 71.9393485585923) < 1e-12);
  assert.equal(first.high_mean.toFixed(2), '1043.75');
  assert.equal(first.low_mean.toFixed(2), '607.05');
  assert.equal(first.rate.toFixed(2), '71.94');

  assert.equal(second.name, '12 Gauge独头 RIP');
  assert.equal(second.rate.toFixed(2), '68.33');
  assert.equal(third.name, '玻纤柳叶箭矢');
  assert.equal(third.rate.toFixed(2), '53.26');

  // 旧文件里的 gap/high/low 是旧算法结果：例如 9x19mm PBP 的旧 gap 是 5631，新算法不可能得到这个结果
  const pbp = result.ranked.find((r) => r.name === '9x19mm PBP');
  assert.ok(pbp);
  assert.notEqual(pbp.diff, 5631);
  assert.ok(pbp.rate < 30);
  // 12 月 10 日 9x19mm PBP 的 6787 尖峰只是普通周四的最高价，不参与工作日最低价均值
  const dec10 = parsed.dailyPrices.find((p) => p.item_id === '661' && p.date === '2026-12-10');
  assert.equal(dec10.high, 6787);
  assert.equal(dec10.low, 1246);
});

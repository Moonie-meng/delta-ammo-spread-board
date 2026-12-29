'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { addDays } = require('../server/dates');
const { trainPanel } = require('../server/forecast');
const { seasonAt, updateTrend } = require('../server/regime');
const { calendarDay, analyze, nextTrade } = require('../server/strategy');

test('跨年节前节后、普通周末和调休上班日使用不同特征', () => {
  assert.equal(calendarDay('2026-12-31').before, true);
  assert.equal(calendarDay('2027-01-02').holiday, true);
  assert.equal(calendarDay('2027-01-04').after, true);
  assert.equal(calendarDay('2027-01-09').label, '周末');
  assert.equal(calendarDay('2027-01-31').label, '调休上班');
  assert.equal(calendarDay('2026-10-10').work, true);
  assert.equal(calendarDay('2028-01-01').known, false);
});

function series(end, days) {
  const rows = new Map();
  for (let i = days; i > 0; i--) {
    const date = addDays(end, -i);
    const low = 100 + (calendarDay(date).weekend ? 50 : 0) + i % 5;
    rows.set(date, { low, high: low + 20 });
  }
  return rows;
}

test('赛季公告重置周期，45 天外推只在未知日期使用', () => {
  assert.equal(seasonAt('2026-04-10'), null);
  assert.equal(seasonAt('2026-11-05').kind, '新赛季');
  assert.equal(seasonAt('2026-12-09').age, 34);
  const patch = seasonAt('2026-12-10');
  assert.equal(patch.age, 0);
  assert.equal(patch.estimated, false);
  assert.equal(patch.next, '2027-01-24');
  assert.equal(seasonAt(patch.next).estimated, true);
  assert.equal(seasonAt(patch.next).kind, '新赛季');
});

test('长期趋势对涨跌方向敏感，对整体价格单位不敏感', () => {
  function trend(slope, scale) {
    let last;
    for (let i = 0; i < 150; i++) {
      const next = { date: addDays('2026-06-01', i), mid: scale * Math.exp(i * slope) };
      updateTrend(next, last, i + 1);
      last = next;
    }
    return last.trend.slow;
  }
  assert.ok(trend(0.002, 100) > 0);
  assert.ok(trend(-0.002, 100) < 0);
  assert.ok(Math.abs(trend(0.002, 100) - trend(0.002, 1000)) < 1e-10);
});

test('预测窗口覆盖明日起七天，未来价格不能影响训练和滚动误差', () => {
  const today = '2026-12-29';
  const source = series(today, 160);
  const panel = new Map([['a', source], ['b', series(today, 120)], ['c', series(today, 15)]]);
  const first = trainPanel(panel, today, calendarDay);
  const row = first.get('a');
  assert.equal(row.count, 160);
  assert.ok(row.checks >= 28 && row.checks <= 84);
  assert.equal(row.points.length, 8);
  assert.equal(row.points[1].date, '2026-12-30');
  assert.equal(row.points[7].date, '2027-01-05');
  assert.ok(Number.isFinite(row.points[3].calendarChange));
  assert.equal(Object.values(row.groups).reduce((total, group) => total + group.count, 0), row.checks);
  assert.ok(row.points.every(d => d.low > 0 && d.high >= d.low && Number.isFinite(d.high)));
  assert.equal(first.get('c').validated, false);
  const month = trainPanel(panel, today, calendarDay, 30).get('a');
  const future = month.points.filter(p => p.date > today);
  assert.equal(future.length, 30);
  assert.deepEqual(future.slice(0, 7), row.points.slice(1));
  assert.equal(month.error, row.error);
  assert.equal(month.downside, row.downside);
  for (const [index, p] of future.entries()) {
    assert.equal(p.date, addDays(today, index + 1));
    assert.equal(p.weekday, calendarDay(p.date).weekday);
    assert.ok(p.low > 0 && p.high >= p.low && Number.isFinite(p.high));
  }
  source.set(today, { low: 900, high: 999 });
  source.set(addDays(today, 3), { low: 12, high: 999999 });
  assert.deepEqual(trainPanel(panel, today, calendarDay).get('a'), row);
  source.delete(addDays(today, -1));
  panel.delete('b');
  panel.delete('c');
  const delayed = trainPanel(panel, today, calendarDay).get('a');
  assert.equal(delayed.points.at(-1).date, '2027-01-05');
  assert.equal(delayed.points.at(-1).high >= delayed.points.at(-1).low, true);
});

test('通过验证后按目标周末曲线估价，未超过基准时暂停推荐', () => {
  const today = '2026-12-28';
  const history = series(today, 42);
  const trade = nextTrade(new Date(today + 'T00:10:00+08:00'));
  const model = {
    points: [trade.saturday, trade.sunday].map(date => ({ date, sell: 160, known: true })),
    checks: 56, validated: true, downside: 0.9,
  };
  const run = () => analyze(history, today, 0.87, trade, new Map(), null, model);
  assert.equal(run().projection.sell, 160);
  assert.ok(run().projection.cautious <= 144);
  model.validated = false;
  assert.equal(run().eligible, false);
  assert.match(run().reasons.join(' '), /基准/);
});

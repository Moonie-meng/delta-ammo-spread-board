'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { nextAfternoons, predictAfternoon, hourlyProfile } = require('../server/afternoon');
const { forecastSlot } = require('../server/six-hour');
const { scoreSignals, applyThresholds, rankRecommendations } = require('../server/strategy');

const hour = 3600000;
const monday = new Date('2026-12-28T00:00:00+08:00');
const dates = ['2027-01-02', '2027-01-03'];

test('北京时间周一换周，元旦跨年和周日夜间仍用同一周六、周日', () => {
  assert.deepEqual(nextAfternoons(monday), dates);
  assert.deepEqual(nextAfternoons(new Date(+monday + 168 * hour - 1)), dates);
  assert.deepEqual(nextAfternoons(new Date(+monday + 168 * hour)), ['2027-01-09', '2027-01-10']);
  for (const offset of [1, 7, 13, 19]) {
    const ts = +monday + hour * offset;
    assert.equal(forecastSlot(ts), ts);
    assert.equal(forecastSlot(ts - 1), ts - 6 * hour);
  }
});

test('只用本周末四个均价的等权算术平均，不取中位数、高低价或早晨价格，缺点不填充', () => {
  const model = { points: [] };
  const curve = dates.flatMap((date, i) => [1, 7, 13, 19].map((hour, j) =>
    ({date, hour, high: 1200, low: 80, avg: [[900, 901, 100, 120], [888, 999, 140, 240]][i][j]})));
  const profile = {slot: forecastSlot(monday), model: model.points, curve, prices: [120, 140]};
  const prediction = predictAfternoon(dates, model, profile, monday);
  assert.deepEqual(prediction.estimates.map(p => p.price), [110, 190]);
  assert.equal(prediction.sell, 150);
  curve.pop();
  assert.equal(predictAfternoon(dates, model, profile, monday), null);
});

test('周末内保留周六 13 点形成的预测，不把后续实价代入周末目标', () => {
  const ts = Date.parse(dates[0] + 'T13:00:00+08:00');
  const model = {points: [], end: '2027-01-01'};
  const hours = Array.from({length:720}, (_, i) => ({
    ts: ts + (i - 684) * hour, low: 100, avg: i >= 684 ? 500 : 110 + i % 24, high: 520,
  }));
  const profile = hourlyProfile(hours, ts);
  const prediction = predictAfternoon(dates, model, profile, ts);
  assert.ok(prediction.sell > 0);
  const sunday = ts + 30 * hour;
  const updated = hourlyProfile(hours, sunday);
  updated.frozen = profile.frozen;
  assert.deepEqual(predictAfternoon(dates, model, updated, sunday).estimates, prediction.estimates);
  assert.equal(updated.curve[0].avg, prediction.estimates[1].at19);
  const cold = hourlyProfile(hours, sunday);
  assert.equal(predictAfternoon(dates, model, cold, sunday).sell, prediction.sell);
});

test('现卖与周末卖出使用同一参考成本，限价单需要可触及且最近两次价格均接近上限', () => {
  const run = (price, prior, low = 90) => {
    const row = { live: { fresh:true, samples:3, price, limit:100, margin:1, conservativeNet:103, volatility:1 },
      spread: { buy:100, rate:3 }, projection: { sell:150, afternoon:{historical:110} },
      weeks: [{},{},{},{}], losses:0, forecast:{checks:50,validated:true}, flags:[], error:5 };
    scoreSignals(row, {prices:[110,120], hours:[{low}]}, 0.8, [{price: prior}, {price}]);
    return row.live;
  };
  const rich = run(160, 160);
  assert.equal(rich.sellReady, true);
  assert.equal(rich.waitSell, false);
  assert.equal(run(140, 140).sellReady, true);
  assert.equal(run(140, 140).waitSell, true);
  assert.equal(run(151, 149).sellReady, false);
  assert.ok(Math.abs(rich.sellRate - 28) < 1e-8);
  assert.ok(Math.abs(rich.weekendRate - 20) < 1e-8);
  assert.equal(run(160, 110).sellReady, false);
  assert.equal(run(106, 107).buyReady, true);
  assert.equal(run(106, 107).limitOnly, true);
  assert.equal(run(106, 107, 101).buyReady, false);
  assert.equal(run(106, 110).buyReady, false);
  assert.equal(run(100, 99).limitOnly, false);
});

test('两个独立综合排名完整覆盖 60 款，推荐互斥且数量随条件改变', () => {
  for (const n of [0, 5, 22]) {
    const rows = Array.from({length:60}, (_, i) => ({id:String(i), score:100-i, sellScore:i+100,
      live:{buyReady:i<n, sellReady:i>=60-n || i<n/2 && n===22}}));
    applyThresholds(rows);
    rankRecommendations(rows,true);
    assert.ok(rows.every(r => !(r.live.sell && r.live.buy)));
    for (const [key, rank] of [['buy','rank'], ['sell','sellRank']]) {
      const sorted = [...rows].sort((a,b) => a[rank]-b[rank]);
      const count = sorted.filter(r=>r.live[key]).length;
      assert.equal(count, n===22 ? (key==='buy' ? 11 : 33) : n);
      assert.ok(sorted.every((r,i) => r[rank]===i+1 && r.live[key]===(i<count)));
    }
  }
});

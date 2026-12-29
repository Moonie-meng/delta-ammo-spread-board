'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregate, sixHourForecast, createSixHourForecast } = require('../server/six-hour');
const { openDatabase } = require('../server/db');
const { ensureMoligodDataset } = require('../server/moligod');

const hour = 3600000;
const time = Date.parse('2026-12-31T19:00:00+08:00');
function prices(length = 720) {
  return Array.from({length}, (_, i) => {
    const avg = 90 + 15 * Math.sin(i / 24 * 2 * Math.PI) + 5 * Math.cos(i / 168 * 2 * Math.PI);
    return { ts: time - (length - i) * hour, low: avg - 2, avg, high: avg + 19 };
  });
}

test('每组六个完整小时，均价等权聚合，缺失和重复不补齐', () => {
  const rows = prices(6);
  const [bar] = aggregate(rows, time);
  assert.equal(bar.avg, rows.reduce((sum, p) => sum + p.avg, 0) / 6);
  assert.notEqual(bar.avg, (bar.low + bar.high) / 2);
  assert.equal(bar.low, Math.min(...rows.map(p => p.low)));
  assert.equal(bar.high, Math.max(...rows.map(p => p.high)));
  assert.equal(aggregate([...rows.slice(1), rows[2]], time).length, 0);
  assert.equal(aggregate([...rows.slice(1), {...rows[0], avg: null}], time).length, 0);
});

test('北京时间跨年，每六小时独立输出高均低价且不偷看当前未完成小时', () => {
  const rows = prices();
  const model = { validated: true, points: [{date: '2027-01-01',low:80,high:140}] };
  const result = sixHourForecast(rows, time + hour / 2, model);
  assert.equal(result.length, 120);
  assert.equal(result[0].hour, 19);
  assert.equal(result[1].hour, 1);
  assert.equal(result[1].holiday, true);
  assert.equal(result[1].date, '2027-01-01');
  assert.equal(result.at(-1).ts + 6 * hour, time + 30 * 24 * hour);
  assert.ok(result.every((p, i) => p.ts === time + i * 6 * hour &&
    p.low > 0 && p.low <= p.avg && p.avg <= p.high && Number.isFinite(p.high)));
  assert.ok(result.some(p => Math.abs((p.low + p.high) / 2 - p.avg) > 1));
  assert.ok(result[1].avg > result[2].avg);
  rows.push({ ts: time, low: 1, avg: 900, high: 9999 });
  assert.deepEqual(sixHourForecast(rows, time, model, 4), result.slice(0, 4));
  assert.deepEqual(sixHourForecast(rows, time, model, 28), result.slice(0, 28));
});

test('小时样本不足或断更不生成虚构曲线', () => {
  assert.deepEqual(sixHourForecast(prices(120), time), []);
  assert.deepEqual(sixHourForecast(prices(), time + 24 * hour), []);
});

test('同一六小时时段内复用模型，30 天图复用现有小时数据', async () => {
  const db = openDatabase(':memory:');
  let now = new Date(time);
  let calls = 0;
  try {
    ensureMoligodDataset(db, 360, now.toISOString(), '2026-12-30');
    const history = {range:'30d',points:prices()};
    const forecast = createSixHourForecast(db, async () => { calls++; return history; }, () => now);
    const first = await forecast('a', history);
    assert.equal(first.length, 120);
    assert.equal(await forecast('a', { range:'24h' }), first);
    assert.equal(calls, 0);
    now = new Date(time + 6 * hour);
    const second = await forecast('a', { range:'24h' });
    assert.equal(calls, 1);
    assert.equal(second[0].ts, time + 6 * hour);
  } finally { db.close(); }
});

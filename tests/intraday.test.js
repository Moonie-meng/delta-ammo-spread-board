'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseBars, createIntraday } = require('../server/intraday');

test('分时跨年按北京时间排序，保留来源均价并跳过缺价和错误区间', () => {
  const now = new Date('2027-01-01T00:05:01+08:00');
  const bar = { min: 100, avg: 102, max: 110 };
  const points = parseBars([
    { time: '01-01 00:02', ...bar },
    { time: '12-31 23:59', ...bar },
    { time: '01-01 00:01', ...bar, avg: null },
    { time: '01-01 00:03', ...bar, min: 105 },
    { time: '01-01 00:02', ...bar, avg: 103 },
    { time: '01-01 00:08', ...bar },
  ], now, +now - 3600000);
  assert.equal(points.length, 2);
  assert.equal(points[0].ts, Date.parse('2026-12-31T23:59:00+08:00'));
  assert.equal(points[0].avg, 102);
  assert.equal(points[1].avg, 103);
});

test('分时只提供三个范围，多人同时查看同款行情合并为一次请求', async () => {
  let count = 0;
  const now = new Date('2026-12-29T16:10:00+08:00');
  const db = { prepare: () => ({ get: () => ({ name: '样本' }) }) };
  const client = { async fetchHistory() {
    count++;
    return { data: [{ time: '12-29 16:00', avg: 15, max: 18, min: 11 }] };
  } };
  const chart = createIntraday(db, client, () => now);
  for (const range of ['1h', '6h']) await assert.rejects(chart('a', range), /范围/);
  for (const [range, minutes] of [['24h', 1], ['7d', 5], ['30d', 60]]) {
    const [a, b] = await Promise.all([chart('a', range), chart('a', range)]);
    assert.equal(a.minutes, minutes);
    assert.deepEqual(a, b);
  }
  assert.equal(count, 3);
});

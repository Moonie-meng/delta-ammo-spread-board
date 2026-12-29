'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { referencePrice } = require('../server/trading-days');
const { typicalSpreads } = require('../server/ranking');
const { rankRecommendations, signal } = require('../server/strategy');
const { buildLeaderboardCsv } = require('../server/csv');

test('价差按时段中位数计算，日线向内收 25%，异常值、缺失及假日不扭曲结果', () => {
  assert.equal(referencePrice('2026-12-28', 140, 100).reference, 110);
  assert.equal(referencePrice('2026-12-27', 140, 100).reference, 130);
  assert.equal(referencePrice('2026-12-28', 140, 100, { median: 122 }).reference, 122);
  assert.equal(referencePrice('2027-01-01', 140, 100).reference, null);
  assert.equal(referencePrice('2026-10-10', 140, 100).reference, null);
  assert.equal(referencePrice('2026-12-28', 90, 100).reference, null);
  const daily = new Map(['19','20','21','22','23','26','27'].map(day =>
    ['2026-12-' + day, { high: day === '26' ? 10000 : 140, low: 100 }]));
  const windows = new Map([['a', new Map([['2026-12-21', {median: 114}], ['2026-12-22', {median: 116}]])]]);
  const { ranked, missing } = typicalSpreads({ items: [{id:'a'}, {id:'b'}], prices: new Map([['a',daily]]),
    start: '2026-12-19', end: '2026-12-27', windows });
  assert.equal(missing.length, 1);
  assert.equal(ranked[0].measured_days, 2);
  assert.equal(ranked[0].low_mean, 114);
  assert.equal(ranked[0].high_mean, 130);
  assert.equal(ranked[0].diff, 16);
  assert.equal(ranked[0].partial, true);
  const csv = buildLeaderboardCsv({ dataset: {mode:'moligod'}, period: {}, tax: {enabled:true,percent:13},
    items: [{...ranked[0],name:'a'}] });
  assert.match(csv, /工作日买价中位数/);
  assert.match(csv, /周末税后到手中位数/);
});

test('综合榜按买入信号、候选、观望分组，低风险可以超过保守收益较高的型号', () => {
  const make = (id, margin, expected, losses) => ({ id, live: { qualified: true, margin, expected },
    weeks: Array(8), losses, stress: 2, q25: 3 });
  const a = make('a', 2, 3, 3);
  const b = make('b', 1, 8, 0);
  const c = make('c', -3, 4, 1);
  c.live.buy = true;
  const d = make('d', 25, 30, 0);
  d.live.qualified = false;
  const rows = [a, b, c, d];
  rankRecommendations(rows);
  assert.deepEqual(rows.map(r=>r.id), ['c','b','a','d']);
  assert.deepEqual(rows.map(r=>r.rank), [1,2,3,4]);
});

test('试买上限同时控制预期收益与保守情形，税费或历史风险能阻止买入', () => {
  const row = {eligible:true, projection:{sell:510, cautious:456}};
  const now = new Date();
  const at = (p, retention=1) => signal(row, [2,1,0].map(i=>({ts: +now-i*60000, price:p})), now, retention);
  assert.equal(at(480).limit,480);
  assert.equal(at(480).label,'小额试买');
  assert.equal(at(481).active,false);
  assert.equal(at(480,0.87).active,false);
  row.projection.cautious = 509;
  assert.equal(at(500).limit,500);
  assert.equal(at(501).active,false);
  row.eligible = false;
  assert.equal(at(400).active,false);
});

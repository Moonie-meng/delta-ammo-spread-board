'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { addDays } = require('../server/dates');
const { nextTrade, analyze } = require('../server/strategy');
const { withServer, getJson } = require('./helpers');

function history() {
  const prices = new Map();
  for (let i = 0; i < 42; i++) {
    const low = i % 7 < 5 ? 100 : 135;
    prices.set(addDays('2026-11-16', i), { low, high: low + 20 });
  }
  return prices;
}

function evaluate(prices, today = '2026-12-28', tax = 13) {
  return analyze(prices, today, 1 - tax / 100, nextTrade(new Date(today + 'T00:01:00+08:00')));
}

test('北京时间跨年，跳过假期买入日，保留假期周末卖出', () => {
  const trade = nextTrade(new Date('2026-12-30T16:29:59Z'));
  assert.deepEqual(trade.buys, ['2026-12-31']);
  assert.equal(trade.saturday, '2027-01-02');
  assert.equal(trade.holiday, true);
  const later = nextTrade(new Date('2026-12-30T16:30:00Z'));
  assert.equal(later.buys[0], '2027-01-04');
  assert.equal(later.sunday, '2027-01-10');
  assert.equal(nextTrade(new Date('2028-01-03T00:00:00Z')), null);
});

test('同周配对，卖价扣税，保留利润空间，逐周预测只使用过去信息', () => {
  const prices = history();
  const row = evaluate(prices);
  assert.equal(row.eligible, true);
  assert.equal(row.weeks.length, 6);
  assert.equal(row.checks, 3);
  assert.equal(row.error, 0);
  assert.equal(row.projection.sell, 150);
  assert.equal(row.projection.buy, 105);
  assert.equal(row.projection.limit, 124);
  assert.equal(row.projection.profit, 25.5);
  assert.equal(evaluate(prices, '2026-12-28', 80).eligible, false);
  prices.set('2026-12-27', { low: 135, high: 5000 });
  const spike = evaluate(prices);
  assert.equal(spike.weeks.at(-1).predicted, 150);
  assert.equal(spike.projection.sell, 150);
  assert.deepEqual(spike.flags, ['2026-12-27']);
  assert.equal(spike.eligible, false);
});

test('无周末涨价的宽振幅日线被剔除，缺失和陈旧数据暂停报价', () => {
  const flat = new Map([...history()].map(([d]) => [d, { low: 100, high: 400 }]));
  const item = evaluate(flat);
  assert.ok(item.stress > 0);
  assert.equal(item.higherWeeks, 0);
  assert.equal(item.eligible, false);
  assert.equal(evaluate(history(), '2027-01-05').projection, undefined);
  const prices = history();
  prices.delete('2026-11-21');
  prices.delete('2026-11-29');
  prices.set('2026-12-05', { low: 0, high: 110 });
  const short = evaluate(prices);
  assert.equal(short.weeks.length, 3);
  assert.equal(short.projection, undefined);
  assert.equal(evaluate(new Map()).eligible, false);
});

test('假日价格不参与买入，同一个周末只计一次，未完结日不入样本', () => {
  const prices = history();
  for (let i = 0; i < 7; i++) {
    const low = i === 4 ? 10000 : 100;
    prices.set(addDays('2026-12-28', i), { low, high: low + 30 });
  }
  assert.equal(evaluate(prices, '2027-01-03').weeks.length, 6);
  const row = evaluate(prices, '2027-01-04');
  assert.equal(row.weeks.at(-1).buyDays, 4);
  assert.equal(row.weeks.at(-1).buy, 107.5);
});

test('策略入口和 API 使用现有登录门，拒绝非法税率，缺行情时可重试', async () => {
  await withServer(async ({ baseUrl }) => {
    assert.equal((await getJson(baseUrl, '/api/strategy')).status, 401);
    assert.match(await (await fetch(baseUrl + '/strategy')).text(), /type="password"/);
  }, { env: { sitePassword: 'test' } });
  await withServer(async ({ baseUrl }) => {
    assert.equal((await getJson(baseUrl, '/api/strategy?tax=81')).status, 400);
    assert.equal((await getJson(baseUrl, '/api/strategy')).status, 404);
    assert.equal((await fetch(baseUrl + '/strategy')).status, 200);
  });
});

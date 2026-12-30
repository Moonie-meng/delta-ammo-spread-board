'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../server/db');
const { addDays } = require('../server/dates');
const { parseCurrentList, ensureMoligodDataset } = require('../server/moligod');
const { analyze, signal, nextTrade, rankRecommendations } = require('../server/strategy');
const { recordQuotes, phaseAt, completedWindows, marketState, createMarket } = require('../server/market');

function sample(time, price) {
  return { item_id: '1000', timestamp: time.getTime(), price };
}

test('推荐优先，观望和缺报价型号也按顺序获得连续名次', () => {
  const rows = [
    { id: 'a', live: { qualified: true, margin: 4.001 } },
    { id: 'b', live: { qualified: true, margin: 4.002 } },
    { id: 'c', live: { active: true, qualified: false, margin: 30 } },
    { id: 'd', live: { margin: 50, label: '跳价待确认' } },
    { id: 'e', live: { fresh: false } },
  ];
  rankRecommendations(rows);
  assert.deepEqual(rows.slice(0, 2).map(row => row.id), ['b', 'a']);
  assert.deepEqual(rows.map(row => row.rank), [1, 2, 3, 4, 5]);
  assert.deepEqual(rows.slice(2).map(row => row.id), ['d', 'c', 'e']);
  rows[0].live.margin = -1;
  rankRecommendations(rows);
  assert.equal(rows[0].id, 'a');
  assert.equal(rows[0].rank, 1);
  rows[0].live = { fresh: false };
  rankRecommendations(rows);
  assert.deepEqual(rows.map(row => row.rank), [1, 2, 3, 4, 5]);
  assert.equal(rows[0].id, 'b');
});

test('启动后后台自动采集并计算，报价过期后即使没有新数据也会撤销信号', async () => {
  const db = openDatabase(':memory:');
  let time = new Date('2026-12-28T00:05:00+08:00');
  ensureMoligodDataset(db, 360, time.toISOString(), '2026-12-27');
  db.exec("INSERT INTO items(dataset_key,item_id,name) VALUES ('moligod','1000','测试')");
  const insert = db.prepare("INSERT INTO daily_prices(dataset_key,item_id,date,low,high,updated_at) VALUES ('moligod','1000',?,?,?,?)");
  // 跨型号训练的样本门槛为 100 条，加入可验证的周间波动。
  for (let i = 0; i < 168; i++) {
    const low = (i % 7 < 5 ? 100 : 135) + (i % 3) * 2;
    insert.run(addDays('2026-07-13', i), low, low + 20, time.toISOString());
  }
  recordQuotes(db, [sample(new Date(time - 120000), 104), sample(new Date(time - 60000), 104)], time);
  const market = createMarket({
    db, now: () => time, logger: console,
    config: { moligod: { enabled: true, quotesEnabled: true } },
    client: { fetchCurrentList: async () => [sample(time, 105)] },
  });
  try {
    market.start();
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal(market.status().revision, 1);
    assert.ok(market.board(13).items[0].live.active);
    assert.ok(!market.board(70).items[0].live.active);
    time = new Date(+time + 360000);
    assert.equal(market.board(13).items[0].live.label, '报价过期');
  } finally {
    market.stop();
    db.close();
  }
});

test('现价保留来源时间；重复、过期和未来报价不能制造连续信号', () => {
  const db = openDatabase(':memory:');
  const now = new Date('2026-12-30T00:10:00+08:00');
  const list = parseCurrentList({ items: [{
    object_id: '1000', name: '测试', updated_at: now.toISOString(), price: 120,
  }] });
  assert.equal(recordQuotes(db, list, now), 1);
  assert.equal(recordQuotes(db, list, now), 0);
  assert.equal(recordQuotes(db, [sample(new Date(now - 301000), 110),
    sample(new Date(+now + 1000), 105), sample(now, 0)], now), 0);
  const quotes = marketState(db, now, new Map()).recent.get('1000');
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].window_date, '2026-12-30');
  assert.equal(signal({}, quotes, new Date(+now + 301000), 0.87, 'buy').fresh, false);
  db.close();
});

test('非假日买入，周末卖出；边界、连续确认、异常、过期与税率', () => {
  const now = new Date('2026-12-30T00:10:00+08:00');
  assert.equal(phaseAt(now), 'buy');
  assert.equal(phaseAt(new Date('2026-12-30T00:30:00+08:00')), 'watch');
  assert.equal(phaseAt(new Date('2027-01-01T00:01:00+08:00')), 'watch');
  assert.equal(phaseAt(new Date('2027-01-02T15:00:00+08:00')), 'sell');
  assert.equal(phaseAt(new Date('2027-01-02T17:00:00+08:00')), 'watch');
  const row = { eligible: true, projection: { sell: 150, cautious: 140 } };
  function check(prices, phase = 'buy', retention = 0.87) {
    const quotes = prices.map((price, i) => ({
      ts: +now - (prices.length - 1 - i) * 60000, price, window_date: '2026-12-30',
    }));
    return signal(row, quotes, now, retention, phase);
  }
  assert.ok(check([105, 105, 105]).active);
  assert.ok(check([105, 105, 105], 'watch').active);
  const noon = new Date('2026-12-30T12:15:00+08:00');
  const intraday = price => [2, 1, 0].map(i => ({ ts: +noon - i * 60000, price, window_date: null }));
  assert.equal(signal(row, intraday(104), noon, 0.87).label, '买价达标');
  assert.equal(signal(row, intraday(155), noon, 0.87).label, '卖价达标');
  assert.ok(!check([105, 105, 105], 'buy', 0.5).active);
  assert.ok(!check([105, 105]).active);
  assert.ok(!check([120, 130, 120]).active);
  assert.equal(check([120, 120, 120]).label, '小额试买');
  assert.equal(check([120, 120, 120]).buy, true);
  assert.equal(check([130, 130, 130]).label, '等待回落');
  row.trialOnly = true;
  assert.equal(check([105, 105, 105]).label, '小额试买');
  row.trialOnly = false;
  assert.equal(check([105, 105, 70]).label, '跳价待确认');
  assert.ok(check([151, 151, 152], 'sell').active);
  assert.ok(check([100, 110, 100]).limit < check([100, 100, 100]).limit);
});

test('完整时段自动替换日线模拟，零散采样不替换；周末观测不会反向修改该周预测', () => {
  const db = openDatabase(':memory:');
  const daily = new Map();
  for (let i = 0; i < 42; i++) {
    const low = i % 7 < 5 ? 100 : 130;
    daily.set(addDays('2026-11-16', i), { low, high: low + 20 });
  }
  const today = '2026-12-28';
  const trade = nextTrade(new Date(today));
  const before = analyze(daily, today, 0.87, trade);
  for (const day of [0, 1, 2, 3, 5, 6]) {
    const date = addDays('2026-12-21', day);
    const start = Date.parse(date + (day < 5 ? 'T00:00:00+08:00' : 'T15:00:00+08:00'));
    const duration = day === 3 ? 5 : day < 5 ? 30 : 120;
    for (let i = 0; i < duration; i += 2) {
      const time = new Date(start + i * 60000);
      recordQuotes(db, [sample(time, day < 5 ? 112 : 138)], time);
    }
  }
  const windows = completedWindows(db, today).get('1000');
  assert.equal(windows.size, 5);
  const row = analyze(daily, today, 0.87, trade, windows);
  assert.equal(row.measuredWeeks, 1);
  assert.equal(row.weeks.at(-1).buy, 112);
  assert.equal(row.weeks.at(-1).sell, 138);
  assert.equal(row.weeks.at(-1).predicted, before.weeks.at(-1).predicted);
  db.close();
});

test('周末只取 15–17 点完整分时，五分钟优先于小时，保留时段低价', () => {
  const { saveWindows } = require('../server/trading-days');
  const db = openDatabase(':memory:');
  try {
    const start = Date.parse('2026-12-26T15:00:00+08:00');
    const bars = (step, n) => Array.from({ length: n }, (_, i) => ({
      ts: start + (i - 1) * step * 60000, avg: i * 10, low: i * 10 - 1,
    }));
    const read = () => completedWindows(db, '2026-12-28').get('a').get('2026-12-26');
    saveWindows(db, 'a', bars(60, 4), 60, start + 7200000);
    assert.equal(read().median, 15);
    saveWindows(db, 'a', bars(5, 23), 5, start + 7200000);
    assert.equal(read().median, 15);
    saveWindows(db, 'a', bars(5, 26), 5, start + 7200000);
    saveWindows(db, 'a', bars(60, 4), 60, start + 7200000);
    assert.equal(read().median, 125);
    assert.equal(read().low, 9);
    assert.equal(read().samples, 24);
  } finally { db.close(); }
});

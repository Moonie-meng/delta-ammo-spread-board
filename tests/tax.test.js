'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withServer, getJson } = require('./helpers');

test('交易税：默认 API 不传 tax 保持毛价差口径不变；tax=13 默认按净价差率排名且保留原字段', async () => {
  await withServer(async ({ baseUrl }) => {
    const raw = await getJson(baseUrl, '/api/leaderboard');
    assert.equal(raw.status, 200);
    assert.equal(raw.body.tax.enabled, false);
    assert.equal(raw.body.sort, 'rate');
    assert.equal(raw.body.items[0].name, '.50 AE FMJ');
    assert.equal(raw.body.items[0].high_mean, 1043.75);
    assert.ok(Math.abs(raw.body.items[0].rate - 71.9393485585923) < 1e-12);
    assert.equal(raw.body.items[0].rank, 1);

    const taxed = await getJson(baseUrl, '/api/leaderboard?tax=13');
    assert.equal(taxed.status, 200);
    assert.equal(taxed.body.tax.enabled, true);
    assert.equal(taxed.body.tax.percent, 13);
    assert.ok(Math.abs(taxed.body.tax.retention - 0.87) < 1e-15);
    assert.ok(Math.abs(taxed.body.tax.break_even_gross_percent - (13 / 87) * 100) < 1e-12);
    assert.equal(taxed.body.sort, 'net_rate');
    assert.equal(taxed.body.summary.ranked_total, 51);

    const items = taxed.body.items;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      assert.equal(it.rank, i + 1);
      assert.ok(Math.abs(it.net_high_mean - it.high_mean * 0.87) < 1e-10);
      assert.ok(Math.abs(it.net_diff - (it.net_high_mean - it.low_mean)) < 1e-10);
      assert.ok(Math.abs(it.net_rate - (it.net_diff / it.low_mean) * 100) < 1e-10);
      assert.equal(it.net_profitable, it.net_diff > 0);
      if (i > 0) assert.ok(items[i - 1].net_rate >= it.net_rate - 1e-12);
    }

    // 独立用未扣税榜单按公式重算排序，验证税后名次一致
    const expectedOrder = raw.body.items
      .map((it) => ({ id: it.id, netRate: (it.high_mean * 0.87 - it.low_mean) / it.low_mean * 100 }))
      .sort((a, b) => b.netRate - a.netRate)
      .map((x) => x.id);
    assert.deepEqual(items.map((i) => i.id), expectedOrder);

    // 原字段仍为毛价差值，不被覆盖
    const fmj = items.find((i) => i.id === '614');
    assert.equal(fmj.high_mean, 1043.75);
    assert.ok(Math.abs(fmj.low_mean - 607.0454545454545) < 1e-10);
    assert.ok(Math.abs(fmj.rate - 71.9393485585923) < 1e-12);
    assert.ok(Math.abs(fmj.net_high_mean - 908.0625) < 1e-10);
    assert.ok(Math.abs(fmj.net_rate - ((908.0625 - fmj.low_mean) / fmj.low_mean * 100)) < 1e-10);

    // 搜索筛选保留税后全局名次，不重新编号
    const q = encodeURIComponent('.50 AE');
    const filtered = await getJson(baseUrl, `/api/leaderboard?tax=13&q=${q}`);
    assert.equal(filtered.body.summary.filtered, true);
    assert.ok(filtered.body.items.every((it) => it.rank === items.find((x) => x.id === it.id).rank));

    // 按每发净价差排序
    const byNetDiff = await getJson(baseUrl, '/api/leaderboard?tax=13&sort=net_diff');
    assert.equal(byNetDiff.body.sort, 'net_diff');
    for (let i = 1; i < byNetDiff.body.items.length; i += 1) {
      assert.ok(byNetDiff.body.items[i - 1].net_diff >= byNetDiff.body.items[i].net_diff - 1e-12);
    }

    // 自定义税率
    const t20 = await getJson(baseUrl, '/api/leaderboard?tax=20');
    assert.equal(t20.body.tax.percent, 20);
    assert.ok(Math.abs(t20.body.items[0].net_high_mean - t20.body.items[0].high_mean * 0.8) < 1e-10);

    // 非法税率拒绝
    for (const bad of ['-1', '80.5', 'abc', '13x']) {
      const r = await getJson(baseUrl, `/api/leaderboard?tax=${encodeURIComponent(bad)}`);
      assert.equal(r.status, 400);
      assert.equal(r.body.error.code, 'INVALID_TAX');
    }
  });
});

test('交易税 CSV 导出含税后列与原毛价差对照列；tax=0 导出保持原表头', async () => {
  await withServer(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/export/leaderboard.csv?dataset=snapshot&tax=13&sort=net_rate`);
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
    const lines = buf.toString('utf8').replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.equal(lines.length, 52);
    assert.match(lines[0], /^排名,物品编号,子弹型号,周一至周五最低价均值\(B·买入成本\),周末税后到手均值\(扣税13%\),每发净价差,净价差率\(%\),/);
    assert.match(lines[0], /,原周末高价均值\(A\),原毛价差率\(%\),每发扣税额,有效数据天数,数据备注$/);
    const first = lines[1].split(',');
    assert.equal(first[0], '1');
    assert.ok(Number(first[6]) < 50 && Number(first[6]) > 40); // 净价差率远小于毛价差率

    const rawRes = await fetch(`${baseUrl}/api/export/leaderboard.csv?tax=0`);
    const rawLines = (await rawRes.text()).replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.doesNotMatch(rawLines[0], /税后/);
    assert.match(rawLines[1], /,30,满窗口数据$/);
  });
});

test('交易税：毛价差为正但扣税后倒亏的型号仍保留在榜单并标 net_profitable=false', async () => {
  await withServer(async ({ baseUrl }) => {
    // 2026-01-05 ~ 2026-01-11：5 工作日 + 2 周末
    // 盈亏平衡线：工作日低价全为 100，周末高价 110 → 毛价差 10%，扣 13% 后到手 95.7 → 每发净亏 4.3
    const lines = ['日期,物品编号,子弹型号,每日最高价,每日最低价'];
    for (let d = 5; d <= 11; d += 1) {
      const date = `2026-01-${String(d).padStart(2, '0')}`;
      const weekend = d === 10 || d === 11;
      lines.push(`${date},L1,微利子弹,${weekend ? 110 : 130},100`);
      lines.push(`${date},W1,厚利子弹,${weekend ? 150 : 130},100`);
    }
    const post = await fetch(`${baseUrl}/api/import/csv`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv' },
      body: lines.join('\n'),
    });
    assert.equal(post.status, 200);

    const board = await getJson(baseUrl, '/api/leaderboard?dataset=csv&start=2026-01-05&end=2026-01-11&tax=13');
    assert.equal(board.status, 200);
    assert.equal(board.body.summary.ranked_total, 2);
    assert.equal(board.body.missing.length, 0);
    assert.equal(board.body.summary.profitable_total, 1);
    assert.deepEqual(board.body.items.map((i) => i.id), ['W1', 'L1']);
    const loss = board.body.items[1];
    assert.equal(loss.id, 'L1');
    assert.ok(Math.abs(loss.high_mean - 110) < 1e-12); // 原毛 A 仍是 110
    assert.ok(Math.abs(loss.rate - 10) < 1e-12); // 原毛价差率 10%
    assert.ok(Math.abs(loss.net_high_mean - 95.7) < 1e-12);
    assert.ok(Math.abs(loss.net_diff - (-4.3)) < 1e-12);
    assert.ok(Math.abs(loss.net_rate - (-4.3)) < 1e-12);
    assert.equal(loss.net_profitable, false);
  });
});

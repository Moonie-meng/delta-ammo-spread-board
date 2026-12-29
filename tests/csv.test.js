'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseDailyCsv,
  importCsvToDb,
  clearCsvDataset,
  buildLeaderboardCsv,
  buildDailyCsv,
  toCsv,
  safeTextCell,
  CsvImportError,
} = require('../server/csv');
const { buildLeaderboard, getDailyExport, getOverview } = require('../server/leaderboard');
const { makeTempDb } = require('./helpers');

const DAYS = [
  '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09', '2026-01-10', '2026-01-11',
];

function sampleCsv({ omit = null, zeroPrice = false, extra = [] } = {}) {
  const lines = ['日期,物品编号,子弹型号,每日最高价,每日最低价,口径,弹药等级'];
  DAYS.forEach((date, i) => {
    if (omit && omit.includes(`${date}:A`)) return;
    const hiA = i < 5 ? 120 + i * 2 : 140 + (i - 5) * 4;
    const loA = i < 5 ? 100 + i : 128 + (i - 5);
    lines.push(`${date},A,示例子弹 A,${zeroPrice && i === 0 ? 0 : hiA},${loA},9x19mm,3`);
    const hiB = i < 5 ? 520 + i * 2 : 590 + (i - 5) * 10;
    const loB = i < 5 ? 480 + i : 560 + (i - 5);
    lines.push(`${date},B,示例子弹 B,${hiB},${loB},5.56x45mm,4`);
  });
  lines.push(...extra);
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

test('CSV 解析：中文表头、BOM、CRLF、引号内逗号、英文别名', () => {
  const text = '\uFEFF日期,物品编号,子弹型号,每日最高价,每日最低价,口径,弹药等级\r\n' +
    '2026-01-05,9001,"示例子弹, A",120,100,9x19mm,3\r\n' +
    '2026/1/6,9002,示例子弹 B,220,180,5.56x45mm,4\r\n';
  const parsed = parseDailyCsv(text);
  assert.equal(parsed.records.length, 2);
  assert.equal(parsed.records[0].name, '示例子弹, A');
  assert.equal(parsed.records[0].date, '2026-01-05');
  assert.equal(parsed.records[1].date, '2026-01-06');
  assert.equal(parsed.errors.length, 0);

  const english = 'date,item_id,name,high,low,caliber,ammo_grade\n2026-01-05,9001,Test A,120,100,9x19mm,3\n';
  const p2 = parseDailyCsv(english);
  assert.equal(p2.records.length, 1);
  assert.equal(p2.records[0].ammo_grade, 3);

  // 分号或 Tab 分隔也能识别
  const semi = '日期;物品编号;子弹型号;每日最高价;每日最低价\n2026-01-05;9001;Test A;120;100\n';
  assert.equal(parseDailyCsv(semi).records.length, 1);
  const tab = '日期\t物品编号\t子弹型号\t每日最高价\t每日最低价\n2026-01-05\t9001\tTest A\t120\t100\n';
  assert.equal(parseDailyCsv(tab).records.length, 1);
});

test('CSV 校验：缺失/0/负数/最高价小于最低价/非法日期/非法等级都跳过并给出行号原因', () => {
  const lines = [
    '日期,物品编号,子弹型号,每日最高价,每日最低价,口径,弹药等级',
    '2026-01-05,A,正常,120,100,9x19mm,3',
    '2026-01-06,A,零低价,120,0,9x19mm,3',
    '2026-01-07,A,负数,120,-5,9x19mm,3',
    '2026-01-08,A,倒挂,90,100,9x19mm,3',
    '2026-02-30,A,非法日期,120,100,9x19mm,3',
    '2026-01-09,A,等级越界,120,100,9x19mm,9',
    '2026-01-10,A,,120,100,9x19mm,3',
    '2026-01-11,A,空值,120,,9x19mm,3',
    '2026-01-12,A,科学计数,1e3,100,9x19mm,3',
  ];
  const parsed = parseDailyCsv(lines.join('\n'));
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.errors.length, 8);
  assert.ok(parsed.errors.some((e) => /最高价\/最低价必须为正数/.test(e.message) && /不能用 0 代替/.test(e.message)));
  assert.ok(parsed.errors.some((e) => /小于最低价/.test(e.message)));
  assert.ok(parsed.errors.some((e) => /日期无效/.test(e.message)));
  assert.ok(parsed.errors.some((e) => /弹药等级必须为 0~6/.test(e.message)));
  assert.ok(parsed.errors.every((e) => Number.isInteger(e.row) && e.row >= 3));
});

test('CSV 文件内重复：完全相同的重复行忽略，数值冲突的重复行保留首次并报错', () => {
  const same = '日期,物品编号,子弹型号,每日最高价,每日最低价\n2026-01-05,A,X,120,100\n2026-01-05,A,X,120,100\n';
  const p1 = parseDailyCsv(same);
  assert.equal(p1.records.length, 1);
  assert.equal(p1.duplicateRows, 1);
  assert.equal(p1.errors.length, 0);

  const conflict = '日期,物品编号,子弹型号,每日最高价,每日最低价\n2026-01-05,A,X,120,100\n2026-01-05,A,X,130,100\n';
  const p2 = parseDailyCsv(conflict);
  assert.equal(p2.records.length, 1);
  assert.equal(p2.records[0].high, 120);
  assert.equal(p2.errors.length, 1);
  assert.match(p2.errors[0].message, /重复出现且价格冲突/);
});

test('CSV 表头/空内容/无有效行错误码', () => {
  assert.throws(() => parseDailyCsv(''), (err) => err instanceof CsvImportError && err.code === 'CSV_EMPTY' && err.status === 400);
  assert.throws(
    () => parseDailyCsv('日期,物品编号,子弹型号,每日最高价\n2026-01-05,A,X,120\n'),
    (err) => err instanceof CsvImportError && err.code === 'CSV_MISSING_COLUMNS' && /每日最低价/.test(err.message)
  );
  assert.throws(
    () => parseDailyCsv('日期,物品编号,子弹型号,每日最高价,每日最低价\n'),
    (err) => err instanceof CsvImportError && err.code === 'CSV_NO_ROWS'
  );
  const noValid = parseDailyCsv('日期,物品编号,子弹型号,每日最高价,每日最低价\n2026-01-05,A,X,0,100\n');
  assert.equal(noValid.records.length, 0);
  assert.equal(noValid.errors.length, 1);
  const temp = makeTempDb('ammo-csv-novalid-');
  try {
    assert.throws(
      () => importCsvToDb(temp.db, '日期,物品编号,子弹型号,每日最高价,每日最低价\n2026-01-05,A,X,0,100\n'),
      (err) => err instanceof CsvImportError && err.code === 'CSV_NO_VALID_ROWS' && err.status === 422 && err.details.errors.length === 1
    );
  } finally {
    temp.cleanup();
  }
});

test('导入幂等：重复导入不新增不重复，修正有效价格才更新，缺失日导致不完整', () => {
  const temp = makeTempDb('ammo-csv-');
  try {
    const { db } = temp;
    const now = new Date('2026-12-29T06:00:00Z');
    const first = importCsvToDb(db, sampleCsv(), { filename: 'sample.csv', now });
    assert.equal(first.accepted_rows, 14);
    assert.equal(first.inserted, 14);
    assert.equal(first.updated, 0);
    assert.equal(first.unchanged, 0);
    assert.equal(first.dataset_items, 2);
    assert.equal(first.date_start, '2026-01-05');
    assert.equal(first.date_end, '2026-01-11');

    const second = importCsvToDb(db, sampleCsv(), { filename: 'sample.csv', now: new Date('2026-12-29T06:05:00Z') });
    assert.equal(second.inserted, 0);
    assert.equal(second.updated, 0);
    assert.equal(second.unchanged, 14);
    const count = db.prepare(`SELECT COUNT(*) AS n FROM daily_prices WHERE dataset_key = 'csv'`).get().n;
    assert.equal(Number(count), 14);

    // 修改 2026-01-05 的 A 最高价为 125，其余不变
    const corrected = sampleCsv().replace('2026-01-05,A,示例子弹 A,120,100,9x19mm,3', '2026-01-05,A,示例子弹 A,125,100,9x19mm,3');
    const third = importCsvToDb(db, corrected, { filename: 'sample-fixed.csv', now });
    assert.equal(third.inserted, 0);
    assert.equal(third.updated, 1);
    assert.equal(third.unchanged, 13);
    const row = db.prepare(`SELECT high FROM daily_prices WHERE dataset_key = 'csv' AND item_id = 'A' AND date = '2026-01-05'`).get();
    assert.equal(Number(row.high), 125);

    // 导入一个缺一天的 C：应进入缺失列表，不补 0
    const partial = '日期,物品编号,子弹型号,每日最高价,每日最低价\n2026-01-05,C,缺一天,120,100\n2026-01-06,C,缺一天,122,102\n';
    const fourth = importCsvToDb(db, partial, { now });
    assert.equal(fourth.accepted_rows, 2);
    const board = buildLeaderboard(db, { dataset: 'csv', start: '2026-01-05', end: '2026-01-11' }, { now });
    assert.equal(board.period.weekdays, 5);
    assert.equal(board.period.weekend_days, 2);
    assert.deepEqual(board.items.map((i) => i.id).sort(), ['A', 'B']);
    const missingC = board.missing.find((m) => m.id === 'C');
    assert.ok(missingC);
    assert.equal(missingC.reason_code, 'MISSING_WEEKEND_HIGH');
    assert.equal(missingC.missing_days, 5);
    assert.match(missingC.reason, /缺少周末最高价数据/);
    assert.equal(board.facets.has_metadata, true);
    assert.deepEqual(board.facets.calibers, ['5.56x45mm', '9x19mm']);
    assert.deepEqual(board.facets.grades, [3, 4]);

    const filtered = buildLeaderboard(db, { dataset: 'csv', start: '2026-01-05', end: '2026-01-11', caliber: '9x19mm' }, { now });
    assert.deepEqual(filtered.items.map((i) => i.id), ['A']);
    assert.equal(filtered.summary.ranked_total, 2);
    assert.equal(filtered.summary.ranked_count, 1);
    const filteredGrade = buildLeaderboard(db, { dataset: 'csv', start: '2026-01-05', end: '2026-01-11', grade: '4' }, { now });
    assert.deepEqual(filteredGrade.items.map((i) => i.id), ['B']);

    // 清空 CSV 不影响其他数据源表结构
    const cleared = clearCsvDataset(db);
    assert.equal(cleared.removed_prices, 16);
    assert.equal(cleared.removed_items, 3);
    const overview = getOverview(db, { now });
    assert.equal(overview.datasets.find((d) => d.key === 'csv').available, false);
  } finally {
    temp.cleanup();
  }
});

test('导出：UTF-8 BOM、中文表头、公式注入防护、原始精度', () => {
  assert.equal(safeTextCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(safeTextCell('+cmd'), "'+cmd");
  assert.equal(safeTextCell('.50 AE FMJ'), '.50 AE FMJ');
  assert.equal(safeTextCell('-1'), "'-1");
  const csv = toCsv(['列A', '列B'], [['中文,带逗号', '引号"测试']]);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('"中文,带逗号"'));
  assert.ok(csv.includes('"引号""测试"'));
  assert.ok(csv.includes('\r\n'));

  const fakeData = {
    dataset: { mode: 'snapshot', price_basis: 'daily_extreme', sampling_interval_minutes: null },
    period: { start: '2026-11-30', end: '2026-12-29', weekdays: 22, weekend_days: 8 },
    items: [{
      rank: 1, id: '614', name: '.50 AE FMJ', low_mean: 607.0454545454545, high_mean: 1043.75,
      diff: 436.7045454545455, rate: 71.9393485585923, caliber: null, ammo_grade: null,
    }],
  };
  const leaderCsv = buildLeaderboardCsv(fakeData);
  assert.ok(leaderCsv.startsWith('\uFEFF'));
  assert.match(leaderCsv, /周一至周五最低价均值\(B\),周末最高价均值\(A\),每发均价差\(A-B\),价差率\(%\)/);
  assert.match(leaderCsv, /607\.0454545454545,1043\.75,436\.7045454545455,71\.9393485585923/);
  assert.match(leaderCsv, /历史快照（非实时）/);

  const sampled = JSON.parse(JSON.stringify(fakeData));
  sampled.dataset = { mode: 'live', price_basis: 'sampled_extreme', sampling_interval_minutes: 10 };
  const sampledCsv = buildLeaderboardCsv(sampled);
  assert.match(sampledCsv, /周一至周五采样最低价均值\(B\),周末采样最高价均值\(A\)/);
  assert.match(sampledCsv, /自动采集（定时采样，间隔 10 分钟；采样最高\/最低价）/);

  const daily = buildDailyCsv([
    { date: '2026-12-05', weekday: '周六', item_id: '614', name: '.50 AE FMJ', high: 740, low: 560, is_weekend: true, participates: 'high', caliber: null, ammo_grade: null },
    { date: '2026-12-07', weekday: '周一', item_id: '614', name: '.50 AE FMJ', high: 695, low: 560, is_weekend: false, participates: 'low', caliber: null, ammo_grade: null },
  ]);
  assert.match(daily, /日期,星期,物品编号,子弹型号,每日最高价,每日最低价,是否周末,参与计算价格,口径,弹药等级/);
  assert.match(daily, /2026-12-05,周六,614,\.50 AE FMJ,740,560,是,最高价/);
  assert.match(daily, /2026-12-07,周一,614,\.50 AE FMJ,695,560,否,最低价/);
});

test('每日行情导出不补 0：缺失日期没有导出行', () => {
  const temp = makeTempDb('ammo-export-');
  try {
    importCsvToDb(temp.db, '日期,物品编号,子弹型号,每日最高价,每日最低价\n2026-01-05,A,X,120,100\n2026-01-07,A,X,122,102\n');
    const exported = getDailyExport(temp.db, { dataset: 'csv', start: '2026-01-05', end: '2026-01-07' });
    assert.deepEqual(exported.rows.map((r) => r.date), ['2026-01-05', '2026-01-07']);
    assert.equal(exported.rows.some((r) => r.high === 0 || r.low === 0), false);
  } finally {
    temp.cleanup();
  }
});

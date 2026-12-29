'use strict';

const { loadConfig } = require('../server/config');
const { openDatabase, closeDatabase } = require('../server/db');
const { clearCsvDataset } = require('../server/csv');

const config = loadConfig();
const db = openDatabase(config.dbPath);
try {
  const result = clearCsvDataset(db);
  console.log(
    `[reset:csv] 已清空 CSV 数据集：${result.removed_prices} 条日线、${result.removed_items} 款型号`
  );
} finally {
  closeDatabase(db);
}

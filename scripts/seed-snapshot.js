'use strict';

const { loadConfig } = require('../server/config');
const { openDatabase, closeDatabase } = require('../server/db');
const { seedSnapshot } = require('../server/snapshot');

const config = loadConfig();
const db = openDatabase(config.dbPath);
try {
  const result = seedSnapshot(db, { sourcePath: config.snapshotPath, force: true });
  console.log(
    `[seed] 已重新载入历史快照：${result.items} 款完整 + ${result.missing} 款缺失，` +
      `${result.daily_prices} 条日线，区间 ${result.start_date} ~ ${result.end_date}`
  );
} finally {
  closeDatabase(db);
}

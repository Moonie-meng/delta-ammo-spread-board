'use strict';

const { loadConfig } = require('../server/config');
const { openDatabase, closeDatabase } = require('../server/db');
const { MoligodClient, collectMoligodOnce } = require('../server/moligod');

async function main() {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  try {
    const client = new MoligodClient({
      baseUrl: config.moligod.baseUrl,
      timeoutMs: config.moligod.timeoutMs,
    });
    console.log(`[moligod] 开始手动同步（每款间隔 ${config.moligod.requestGapMs}ms，仅供本地个人参考）…`);
    const result = await collectMoligodOnce({
      db,
      client,
      config: config.moligod,
      triggerType: 'manual',
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    closeDatabase(db);
  }
}

main().catch((err) => {
  console.error(`[moligod] 同步失败：${err.message}`);
  process.exitCode = 1;
});

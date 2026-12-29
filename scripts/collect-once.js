'use strict';

const { loadConfig } = require('../server/config');
const { openDatabase, closeDatabase } = require('../server/db');
const { OrziceClient, collectOnce } = require('../server/live');

async function main() {
  const config = loadConfig();
  if (!config.live.configured) {
    console.error(
      config.live.configError ||
        '未配置 ORZICE_API_TOKEN（32 位）。请先在 https://orzice.com/work/ 开通服务并设置环境变量。'
    );
    process.exitCode = 1;
    return;
  }
  const db = openDatabase(config.dbPath);
  try {
    const client = new OrziceClient({
      token: config.live.token,
      baseUrl: config.live.apiBase,
      timeoutMs: config.live.timeoutMs,
    });
    const result = await collectOnce({
      db,
      client,
      config: config.live,
      triggerType: 'manual',
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    closeDatabase(db);
  }
}

main().catch((err) => {
  console.error(`[collect] 执行失败：${err.message}`);
  process.exitCode = 1;
});

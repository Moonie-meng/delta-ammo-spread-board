'use strict';

const http = require('node:http');
const { loadConfig } = require('./config');
const { openDatabase, closeDatabase } = require('./db');
const { ensureSnapshotSeeded } = require('./snapshot');
const { createLiveScheduler } = require('./live');
const { createMoligodScheduler } = require('./moligod');
const { createRequestHandler } = require('./app');

async function startServer({ config = loadConfig(), logger = console, schedulerOptions = {}, moligodSchedulerOptions = {} } = {}) {
  const db = openDatabase(config.dbPath);
  const site = config.site || {};
  const seedSnapshot = site.seedSnapshot !== false;
  const enableOrziceCollect = site.enableOrziceCollect !== false;

  if (seedSnapshot) {
    ensureSnapshotSeeded(db, { sourcePath: config.snapshotPath, logger });
  }

  const scheduler = enableOrziceCollect
    ? createLiveScheduler({
      db,
      config,
      logger,
      ...schedulerOptions,
    })
    : null;
  const moligodScheduler = createMoligodScheduler({
    db,
    config,
    logger,
    ...moligodSchedulerOptions,
  });
  const handler = createRequestHandler({ db, config, scheduler, moligodScheduler, logger });
  const server = http.createServer(handler);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  if (scheduler) scheduler.start();
  moligodScheduler.start();

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : config.port;
  const displayHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  logger?.log?.(`[server] 三角洲行动 · 子弹价差榜已启动：http://${displayHost}:${actualPort}`);
  logger?.log?.(`[server] 数据库：${config.dbPath}`);
  if (!enableOrziceCollect) {
    logger?.log?.(`[server] 数据模式：仅每日最高/最低日线（自动定时更新）；MOLIGOD 默认每 ${config.moligod.pollMinutes} 分钟后台同步一次，无需手动操作`);
  } else if (!config.live.configured && !config.live.configError) {
    logger?.log?.('[server] 未配置 ORZICE_API_TOKEN：自动采集未启用（不会发起外部请求）');
  } else if (config.live.configError) {
    logger?.warn?.(`[server] ${config.live.configError}：自动采集未启用`);
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (scheduler) scheduler.stop();
    moligodScheduler.stop();
    await new Promise((resolve) => server.close(() => resolve()));
    closeDatabase(db);
  }

  return { server, db, scheduler, moligodScheduler, config, port: actualPort, close };
}

if (require.main === module) {
  startServer()
    .then((runtime) => {
      const shutdown = () => {
        runtime
          .close()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
        setTimeout(() => process.exit(0), 3000).unref();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error(`[server] 启动失败：${err.message}`);
      process.exit(1);
    });
}

module.exports = { startServer };

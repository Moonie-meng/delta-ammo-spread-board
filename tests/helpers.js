'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../server/config');
const { openDatabase } = require('../server/db');
const { startServer } = require('../server/index');

const SNAPSHOT_PATH = path.join(__dirname, '..', 'data', 'source', '三角洲子弹30天价差榜.html');

const silentLogger = { log() {}, warn() {}, error() {} };

function makeTempDb(prefix = 'ammo-board-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'app.db');
  const db = openDatabase(dbPath);
  return {
    dir,
    dbPath,
    db,
    cleanup() {
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeTestConfig(overrides = {}) {
  const base = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DB_PATH: overrides.dbPath || '',
    ORZICE_API_TOKEN: '',
    LIVE_ENABLED: 'true',
    MOLIGOD_ENABLED: 'false',
  });
  return {
    ...base,
    ...overrides,
    port: 0,
    live: {
      ...base.live,
      ...(overrides.live || {}),
    },
    moligod: {
      ...base.moligod,
      enabled: false,
      ...(overrides.moligod || {}),
    },
    site: {
      // 旧引擎单元测试继续覆盖 snapshot / csv / live / moligod 全量能力
      enabledDatasets: ['snapshot', 'csv', 'live', 'moligod'],
      defaultDataset: 'snapshot',
      enableCsvImport: true,
      enableOrziceCollect: true,
      seedSnapshot: true,
      ...(overrides.site || {}),
    },
  };
}

async function withServer(fn, { live = {}, moligod = {}, moligodSchedulerOptions = {}, env = {}, site = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ammo-board-api-'));
  const config = makeTestConfig({
    dbPath: path.join(dir, 'app.db'),
    ...env,
    ...(site ? { site } : {}),
    live: { ...(loadConfig({ ORZICE_API_TOKEN: '' }).live), ...live },
    moligod: {
      ...(loadConfig({ MOLIGOD_ENABLED: 'false' }).moligod),
      enabled: false,
      ...moligod,
    },
  });
  const runtime = await startServer({
    config,
    logger: silentLogger,
    schedulerOptions: { initialDelayMs: 60000 },
    moligodSchedulerOptions: { initialDelayMs: 60000, ...moligodSchedulerOptions },
  });
  const baseUrl = `http://127.0.0.1:${runtime.port}`;
  try {
    return await fn({ baseUrl, runtime, config, dir });
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function getJson(baseUrl, pathname) {
  const res = await fetch(baseUrl + pathname);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers, text };
}

async function waitFor(predicate, { timeout = 4000, interval = 25 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('waitFor timeout');
}

module.exports = { SNAPSHOT_PATH, silentLogger, makeTempDb, makeTestConfig, withServer, getJson, waitFor };

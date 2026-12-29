'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');

function intInRange(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 极简 .env 读取（不引入第三方依赖）：支持 KEY=VALUE、引号、# 注释、export 前缀 */
function parseDotEnv(text) {
  const out = {};
  for (const rawLine of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const hash = value.search(/\s+#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[m[1]] = value;
  }
  return out;
}

function readDotEnvFile(filePath) {
  try {
    return parseDotEnv(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function loadConfig(env = null) {
  // 显式传入 env（测试用）时只使用它；不传时读取项目根目录 .env，再由进程环境变量覆盖
  const sourceEnv = env || { ...readDotEnvFile(path.join(ROOT_DIR, '.env')), ...process.env };
  const port = intInRange(sourceEnv.PORT, 3000, 1, 65535);
  const host = (sourceEnv.HOST || '127.0.0.1').trim() || '127.0.0.1';
  const dbPath = sourceEnv.DB_PATH
    ? path.resolve(ROOT_DIR, sourceEnv.DB_PATH)
    : path.join(ROOT_DIR, 'data', 'app.db');
  const snapshotPath = sourceEnv.SNAPSHOT_PATH
    ? path.resolve(ROOT_DIR, sourceEnv.SNAPSHOT_PATH)
    : path.join(ROOT_DIR, 'data', 'source', '三角洲子弹30天价差榜.html');

  const rawToken = (sourceEnv.ORZICE_API_TOKEN || '').trim();
  let token = null;
  let liveConfigError = null;
  if (rawToken) {
    if (rawToken.length === 32) {
      token = rawToken;
    } else {
      liveConfigError = `ORZICE_API_TOKEN 应为 32 位字符串（当前长度为 ${rawToken.length}）`;
    }
  }

  const liveEnabled = String(sourceEnv.LIVE_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const pollMinutes = intInRange(sourceEnv.LIVE_POLL_MINUTES, 10, 5, 60);
  const metaRefreshHours = intInRange(sourceEnv.LIVE_META_REFRESH_HOURS, 168, 1, 24 * 90);
  const manualCooldownSeconds = intInRange(sourceEnv.LIVE_MANUAL_COOLDOWN_SECONDS, 30, 0, 3600);
  const adminToken = (sourceEnv.ADMIN_TOKEN || '').trim();
  const apiBase = (sourceEnv.ORZICE_API_BASE || 'https://orzice.com/workApi').trim().replace(/\/+$/, '');

  const moligodEnabled = String(sourceEnv.MOLIGOD_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const moligodPollMinutes = intInRange(sourceEnv.MOLIGOD_POLL_MINUTES, 360, 30, 24 * 60);
  const moligodManualCooldownSeconds = intInRange(sourceEnv.MOLIGOD_MANUAL_COOLDOWN_SECONDS, 60, 10, 3600);
  const moligodRequestGapMs = intInRange(sourceEnv.MOLIGOD_REQUEST_GAP_MS, 350, 150, 5000);
  const moligodBaseUrl = (sourceEnv.MOLIGOD_BASE_URL || 'https://moligod.com').trim().replace(/\/+$/, '');

  return {
    rootDir: ROOT_DIR,
    publicDir: path.join(ROOT_DIR, 'public'),
    dataDir: path.join(ROOT_DIR, 'data'),
    port,
    host,
    dbPath,
    snapshotPath,
    live: {
      token,
      configured: Boolean(token),
      configError: liveConfigError,
      enabled: liveEnabled,
      pollMinutes,
      metaRefreshHours,
      manualCooldownSeconds,
      apiBase,
      timeoutMs: 20000,
    },
    moligod: {
      enabled: moligodEnabled,
      quotesEnabled: String(sourceEnv.MOLIGOD_QUOTES_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
      pollMinutes: moligodPollMinutes,
      manualCooldownSeconds: moligodManualCooldownSeconds,
      requestGapMs: moligodRequestGapMs,
      historyLimit: 3650,
      baseUrl: moligodBaseUrl,
      timeoutMs: 25000,
    },
    site: {
      // 线上默认仅提供 MOLIGOD 每日最高/最低日线，由服务端自动定时更新
      enabledDatasets: ['moligod'],
      defaultDataset: 'moligod',
      enableCsvImport: false,
      enableOrziceCollect: false,
      seedSnapshot: false,
    },
    adminToken,
    sitePassword: (sourceEnv.SITE_PASSWORD || '').trim(),
  };
}

module.exports = { loadConfig, ROOT_DIR };

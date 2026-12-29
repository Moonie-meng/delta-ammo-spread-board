'use strict';

/**
 * MOLIGOD（moligod.com）日线数据源 —— 仅供本地个人参考
 *
 * 数据来源：
 *  1) GET /api/market/ammo-choice-prices  （AES-256-GCM + gzip 编码的子弹列表与 object_id）
 *  2) GET /api/market/history?name=...&interval=1d&limit=3650&lookup=name  （按天聚合 max/min，JSON）
 *
 * 特点与边界：
 *  - 直接取数据源按天聚合的 max / min 作为每日最高价 / 每日最低价（非本站定时采样极值）。
 *  - 只入库已完成的自然日（严格早于北京时间今天），因此 cutoff_date 天然是昨日，默认即最近 30 个完整自然日。
 *  - 独立存储在 dataset_key = 'moligod'，绝不写入或覆盖 snapshot / csv / live 的任何数据。
 *  - 该接口非官方授权公开 API（robots.txt 对 /api/ 声明 Disallow），口径与原快照不同，不可用于公网展示或商用。
 */

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { isValidDate } = require('./dates');
const { beijingDate } = require('./time');
const { withTransaction, getMeta, setMeta } = require('./db');
const { parseCaliber } = require('./live');

const DEFAULT_BASE_URL = 'https://moligod.com';
const PRICES_AAD = 'ammo-choice-prices-v1';
const MIN_LIST_ITEMS = 10; // 列表数量异常偏少时视为上游异常，不覆盖现有数据
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

const DEFAULT_SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class MoligodError extends Error {
  constructor(message, code = 'MOLIGOD_ERROR', status = null, retryAfterSeconds = null) {
    super(message);
    this.name = 'MoligodError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** 解密 ammo-choice-prices 响应体：第 0 字节为标记，1..12 为 IV，末尾 16 字节为 GCM tag */
function decryptPricesPayload(bodyBuffer, keyHeader) {
  const keyText = String(keyHeader || '').trim();
  if (!keyText) throw new MoligodError('现价接口缺少 x-ammo-choice-key 响应头', 'BAD_WIRE_HEADER');
  const buf = Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(bodyBuffer);
  if (buf.length < 29) throw new MoligodError('现价接口返回内容过短，无法解码', 'BAD_WIRE_BODY');

  try {
    const key = crypto.createHash('sha256').update(keyText).digest();
    const iv = buf.subarray(1, 13);
    const tag = buf.subarray(buf.length - 16);
    const ciphertext = buf.subarray(13, buf.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(PRICES_AAD, 'utf8'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(zlib.gunzipSync(plain).toString('utf8'));
  } catch (err) {
    throw new MoligodError(`现价接口解码失败：${err?.message || '格式无效'}`, 'DECRYPT_FAILED');
  }
}

function parseCurrentList(payload) {
  if (!payload || !Array.isArray(payload.items)) {
    throw new MoligodError('现价接口返回缺少 items 数组', 'BAD_LIST_JSON');
  }
  const byId = new Map();
  for (const raw of payload.items) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.object_id ?? '').trim();
    const name = String(raw.name ?? '').trim();
    if (!/^[A-Za-z0-9_-]{4,30}$/.test(id) || !name) continue;
    if (byId.has(id)) continue;
    const item = { item_id: id, name };
    const price = Number(raw.price);
    const timestamp = Number(raw.updated_at_ms) || Date.parse(raw.updated_at);
    if (price > 0 && Number.isFinite(price) && Number.isSafeInteger(timestamp)) {
      item.price = price;
      item.timestamp = timestamp;
    }
    byId.set(id, item);
  }
  return [...byId.values()];
}

/**
 * 解析 1d 历史接口返回，仅保留完整自然日且 high >= low > 0 的有效行。
 * 返回 { rows: [{ date, high, low }], skippedInvalid: number }
 */
function parseDailyHistory(payload, { today } = {}) {
  const todayStr = today || beijingDate(new Date());
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.data) || payload.status === 'error') {
    throw new MoligodError('日线接口返回格式无效或业务状态非 ok', 'BAD_HISTORY_JSON');
  }

  let skippedInvalid = 0;
  const byDate = new Map();
  for (const entry of payload.data) {
    if (!entry || typeof entry !== 'object') {
      skippedInvalid += 1;
      continue;
    }
    const date = String(entry.time ?? '').trim();
    if (!DATE_ONLY_RE.test(date) || !isValidDate(date) || date >= todayStr) {
      // 非 YYYY-MM-DD（例如小时线）或未完结的今天，一律不当作完整日线入库
      continue;
    }
    const high = Number(entry.max);
    const low = Number(entry.min);
    if (!Number.isFinite(high) || !Number.isFinite(low) || high <= 0 || low <= 0 || high < low) {
      skippedInvalid += 1;
      continue;
    }
    byDate.set(date, { date, high, low });
  }
  const rows = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return { rows, skippedInvalid };
}

class MoligodClient {
  constructor({
    baseUrl = DEFAULT_BASE_URL,
    fetchImpl = globalThis.fetch,
    timeoutMs = 25000,
    maxAttempts = 3,
    sleepImpl = DEFAULT_SLEEP,
  } = {}) {
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxAttempts = Math.max(1, maxAttempts);
    this.sleepImpl = sleepImpl || DEFAULT_SLEEP;
  }

  async request(pathAndQuery) {
    const url = `${this.baseUrl}${pathAndQuery}`;
    let lastErr = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      let res;
      try {
        res = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: '*/*',
            'Accept-Language': 'zh-CN,zh;q=0.9',
          },
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
            ? AbortSignal.timeout(this.timeoutMs)
            : undefined,
        });
      } catch (err) {
        lastErr = new MoligodError(
          `请求 MOLIGOD 网络失败：${err?.name === 'TimeoutError' ? '请求超时' : err?.message || '连接错误'}`,
          'NETWORK_ERROR'
        );
        if (attempt < this.maxAttempts) {
          await this.sleepImpl(500 * (2 ** (attempt - 1)));
          continue;
        }
        throw lastErr;
      }

      if (res.status === 429 || res.status >= 500) {
        const retryHeader = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryHeader) && retryHeader >= 0
          ? Math.min(15000, retryHeader * 1000)
          : 800 * (2 ** (attempt - 1));
        lastErr = new MoligodError(
          `MOLIGOD 接口暂时不可用（HTTP ${res.status}）`,
          res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_HTTP',
          res.status
        );
        if (attempt < this.maxAttempts) {
          await this.sleepImpl(waitMs);
          continue;
        }
        throw lastErr;
      }

      if (!res.ok) {
        throw new MoligodError(`MOLIGOD 接口返回 HTTP ${res.status}`, 'UPSTREAM_HTTP', res.status);
      }
      return res;
    }
    throw lastErr || new MoligodError('请求 MOLIGOD 失败', 'NETWORK_ERROR');
  }

  async fetchCurrentList() {
    const res = await this.request(`/api/market/ammo-choice-prices?t=${Date.now()}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const keyHeader = res.headers.get('x-ammo-choice-key');
    const payload = decryptPricesPayload(buf, keyHeader);
    const items = parseCurrentList(payload);
    if (items.length < MIN_LIST_ITEMS) {
      throw new MoligodError(`MOLIGOD 现价列表异常（仅解析出 ${items.length} 款），已放弃本次同步`, 'LIST_TOO_SMALL');
    }
    return items;
  }

  async fetchDailyHistory(name, limit = 3650) {
    return this.fetchHistory(name, '1d', limit);
  }

  async fetchHistory(name, interval, limit) {
    const qs = new URLSearchParams({
      name: String(name),
      interval,
      limit: String(limit),
      lookup: 'name',
    });
    const res = await this.request(`/api/market/history?${qs.toString()}`);
    let json;
    try {
      json = await res.json();
    } catch {
      throw new MoligodError('行情历史格式无效', 'BAD_HISTORY_JSON');
    }
    return json;
  }
}

function formatIntervalLabel(pollMinutes) {
  const m = Number(pollMinutes) || 360;
  if (m % 60 === 0) return `${m / 60} 小时`;
  return `${m} 分钟`;
}

function ensureMoligodDataset(db, pollMinutes, nowIso, cutoffDate = null) {
  const intervalLabel = formatIntervalLabel(pollMinutes);
  const description =
    `来自 MOLIGOD 的按天聚合日线（每日最高价/最低价），服务端每 ${intervalLabel}自动同步一次。` +
    '非授权公开接口，聚合口径可能与官方极值略有差异，仅限本地个人参考。';
  db.prepare(
    `INSERT INTO datasets
      (key, label, mode, source_name, source_url, description, price_basis,
       sampling_interval_minutes, created_at, updated_at, cutoff_date, meta_json)
     VALUES ('moligod', 'MOLIGOD 日线', 'moligod', 'MOLIGOD 攻略数据站（moligod.com）', 'https://moligod.com/', ?, 'provider_daily', ?, ?, ?, ?, '{}')
     ON CONFLICT(key) DO UPDATE SET
       label = 'MOLIGOD 日线',
       mode = 'moligod',
       source_name = excluded.source_name,
       source_url = excluded.source_url,
       description = excluded.description,
       price_basis = 'provider_daily',
       sampling_interval_minutes = excluded.sampling_interval_minutes,
       cutoff_date = COALESCE(excluded.cutoff_date, datasets.cutoff_date)`
  ).run(description, pollMinutes, nowIso, nowIso, cutoffDate);
}

function saveRunMeta(db, runRecord, successAtIso = null) {
  setMeta(db, 'moligod_last_run', JSON.stringify(runRecord));
  if (successAtIso) setMeta(db, 'moligod_last_success_at', successAtIso);
}

/**
 * 执行一次完整同步：先取子弹列表，再逐个型号拉 1d 历史，按型号事务写入。
 * 单款失败只跳过该款并保留该款旧历史；整体失败不更新 datasets.updated_at。
 */
async function collectMoligodOnce({
  db,
  client,
  config = {},
  now = () => new Date(),
  logger = console,
  triggerType = 'scheduled',
  sleepImpl = null,
}) {
  const pollMinutes = config.pollMinutes || 360;
  const requestGapMs = Number.isFinite(config.requestGapMs) ? config.requestGapMs : 350;
  const historyLimit = config.historyLimit || 3650;
  const sleep = sleepImpl || client?.sleepImpl || DEFAULT_SLEEP;

  const startedDate = now();
  const startedAtIso = startedDate.toISOString();
  const todayBeijing = beijingDate(startedDate);

  let currentList;
  try {
    currentList = await client.fetchCurrentList();
  } catch (err) {
    const message = err?.message || '获取子弹列表失败';
    const finishedAt = now().toISOString();
    const prevCutoff = db.prepare(`SELECT cutoff_date, updated_at FROM datasets WHERE key = 'moligod'`).get();
    ensureMoligodDataset(db, pollMinutes, prevCutoff?.updated_at || finishedAt, prevCutoff?.cutoff_date || null);
    saveRunMeta(db, {
      started_at: startedAtIso,
      finished_at: finishedAt,
      status: 'error',
      message: `列表获取失败，未改动已有历史：${message}`,
      fetched_count: 0,
      trigger_type: triggerType,
    });
    logger?.warn?.(`[moligod] 同步失败（列表阶段）：${message}`);
    return { ok: false, code: err?.code || 'LIST_FETCH_FAILED', error: message };
  }

  const maxDateBefore = db
    .prepare(`SELECT MAX(date) AS d FROM daily_prices WHERE dataset_key = 'moligod'`)
    .get()?.d || null;
  ensureMoligodDataset(db, pollMinutes, new Date().toISOString(), maxDateBefore);

  const upsertItemStmt = db.prepare(
    `INSERT INTO items (dataset_key, item_id, name, caliber, ammo_grade, source_url, in_source)
     VALUES ('moligod', ?, ?, ?, NULL, 'https://moligod.com/', 1)
     ON CONFLICT(dataset_key, item_id) DO UPDATE SET
       name = excluded.name,
       caliber = excluded.caliber,
       source_url = excluded.source_url,
       in_source = 1`
  );
  const existingStmt = db.prepare(
    `SELECT date, high, low FROM daily_prices WHERE dataset_key = 'moligod' AND item_id = ?`
  );
  const upsertPriceStmt = db.prepare(
    `INSERT INTO daily_prices (dataset_key, item_id, date, high, low, source, updated_at)
     VALUES ('moligod', ?, ?, ?, ?, 'moligod_1d', ?)
     ON CONFLICT(dataset_key, item_id, date) DO UPDATE SET
       high = excluded.high,
       low = excluded.low,
       source = excluded.source,
       updated_at = excluded.updated_at`
  );

  let succeededItems = 0;
  let failedItems = 0;
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let skippedInvalid = 0;
  const failedNames = [];
  const currentListIds = new Set(currentList.map((it) => it.item_id));

  for (let idx = 0; idx < currentList.length; idx += 1) {
    const item = currentList[idx];
    if (idx > 0 && requestGapMs > 0) await sleep(requestGapMs);
    try {
      const payload = await client.fetchDailyHistory(item.name, historyLimit);
      const { rows, skippedInvalid: bad } = parseDailyHistory(payload, { today: todayBeijing });
      skippedInvalid += bad;
      if (rows.length === 0) {
        throw new MoligodError('返回的完整日线为空或全部无效', 'EMPTY_HISTORY');
      }

      const itemNowIso = now().toISOString();
      const counts = withTransaction(db, () => {
        upsertItemStmt.run(item.item_id, item.name, parseCaliber(item.name));
        const oldMap = new Map(existingStmt.all(item.item_id).map((r) => [r.date, r]));
        let ins = 0;
        let upd = 0;
        let unch = 0;
        for (const r of rows) {
          const old = oldMap.get(r.date);
          if (!old) {
            upsertPriceStmt.run(item.item_id, r.date, r.high, r.low, itemNowIso);
            ins += 1;
          } else if (Number(old.high) !== r.high || Number(old.low) !== r.low) {
            upsertPriceStmt.run(item.item_id, r.date, r.high, r.low, itemNowIso);
            upd += 1;
          } else {
            unch += 1;
          }
        }
        return { ins, upd, unch };
      });

      inserted += counts.ins;
      updated += counts.upd;
      unchanged += counts.unch;
      succeededItems += 1;
    } catch (err) {
      failedItems += 1;
      failedNames.push(item.name);
      logger?.warn?.(`[moligod] ${item.name} 同步失败，保留该款旧数据：${err?.message || err}`);
    }
  }

  const finishedAt = now().toISOString();
  const ok = succeededItems > 0;

  if (ok) {
    withTransaction(db, () => {
      // 仅在列表数量合理时标记下架型号；不删除其历史日线
      if (currentList.length >= 50) {
        const allIds = db
          .prepare(`SELECT item_id FROM items WHERE dataset_key = 'moligod'`)
          .all();
        const markOut = db.prepare(`UPDATE items SET in_source = 0 WHERE dataset_key = 'moligod' AND item_id = ?`);
        for (const row of allIds) {
          if (!currentListIds.has(row.item_id)) markOut.run(row.item_id);
        }
      }
      const maxDate = db
        .prepare(`SELECT MAX(date) AS d FROM daily_prices WHERE dataset_key = 'moligod'`)
        .get()?.d || null;
      db.prepare(`UPDATE datasets SET updated_at = ?, cutoff_date = ? WHERE key = 'moligod'`)
        .run(finishedAt, maxDate);
    });
  }

  const rangeStats = db
    .prepare(`SELECT COUNT(*) AS n, MIN(date) AS min_date, MAX(date) AS max_date FROM daily_prices WHERE dataset_key = 'moligod'`)
    .get();

  const message = ok
    ? `同步完成：${succeededItems}/${currentList.length} 款成功，新增 ${inserted} 条、更新 ${updated} 条、未变 ${unchanged} 条` +
      (failedItems ? `；${failedItems} 款失败已保留旧数据（${failedNames.slice(0, 3).join('、')}${failedItems > 3 ? ' 等' : ''}）` : '')
    : `全部 ${currentList.length} 款拉取失败，未覆盖任何已有历史`;

  saveRunMeta(
    db,
    {
      started_at: startedAtIso,
      finished_at: finishedAt,
      status: ok ? 'success' : 'error',
      message,
      fetched_count: succeededItems,
      trigger_type: triggerType,
    },
    ok ? finishedAt : null
  );

  logger?.log?.(`[moligod] ${message}`);

  return {
    ok,
    code: ok ? (failedItems ? 'PARTIAL_SUCCESS' : 'OK') : 'ALL_ITEMS_FAILED',
    items_in_source: currentList.length,
    succeeded_items: succeededItems,
    failed_items: failedItems,
    inserted,
    updated,
    unchanged,
    skipped_invalid: skippedInvalid,
    total_daily_rows: Number(rangeStats.n || 0),
    min_date: rangeStats.min_date || null,
    max_date: rangeStats.max_date || null,
    cutoff_date: rangeStats.max_date || null,
    finished_at: finishedAt,
    message,
    ...(ok ? {} : { error: message }),
  };
}

function createMoligodScheduler({
  db,
  config,
  client = null,
  logger = console,
  now = () => new Date(),
  initialDelayMs = 2500,
  failureRetryMs = 30 * 60 * 1000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  sleepImpl,
}) {
  const moligod = config.moligod || {
    enabled: true,
    pollMinutes: 360,
    manualCooldownSeconds: 60,
    requestGapMs: 350,
    historyLimit: 3650,
    baseUrl: DEFAULT_BASE_URL,
    timeoutMs: 25000,
  };
  const clientInstance = client || new MoligodClient({
    baseUrl: moligod.baseUrl,
    timeoutMs: moligod.timeoutMs,
    sleepImpl: sleepImpl || undefined,
  });

  let timer = null;
  let running = false;
  let stopped = true;
  let nextRunAt = null;

  function readLastRun() {
    const raw = getMeta(db, 'moligod_last_run');
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function getStatus() {
    const lastSuccessAt = getMeta(db, 'moligod_last_success_at') || null;
    return {
      enabled: Boolean(moligod.enabled),
      poll_minutes: moligod.pollMinutes,
      manual_cooldown_seconds: moligod.manualCooldownSeconds,
      running,
      scheduler_started: !stopped,
      next_run_at: nextRunAt,
      last_run: readLastRun(),
      last_success_at: lastSuccessAt,
    };
  }

  async function trigger({ manual = false } = {}) {
    if (running) {
      return { ok: false, code: 'ALREADY_RUNNING', error: 'MOLIGOD 正在同步中，请稍候（一轮约 30 秒）' };
    }

    if (manual) {
      const last = readLastRun();
      const lastMs = last ? Date.parse(last.started_at) : 0;
      const elapsed = now().getTime() - lastMs;
      const cooldownMs = moligod.manualCooldownSeconds * 1000;
      if (lastMs && elapsed >= 0 && elapsed < cooldownMs) {
        const retry = Math.ceil((cooldownMs - elapsed) / 1000);
        return {
          ok: false,
          code: 'COOLDOWN',
          error: `距上次同步不足 ${moligod.manualCooldownSeconds} 秒，请 ${retry} 秒后再试`,
          retry_after_seconds: retry,
        };
      }
    }

    running = true;
    let result;
    try {
      result = await collectMoligodOnce({
        db,
        client: clientInstance,
        config: moligod,
        now,
        logger,
        triggerType: manual ? 'manual' : 'scheduled',
        sleepImpl,
      });
    } catch (err) {
      result = { ok: false, code: err?.code || 'COLLECT_FAILED', error: err?.message || '同步失败' };
    } finally {
      running = false;
    }

    if (manual && !stopped) {
      if (timer) {
        clearTimer(timer);
        timer = null;
      }
      schedule(moligod.pollMinutes * 60 * 1000);
    }
    return result;
  }

  function schedule(delayMs) {
    if (stopped) return;
    const delay = Math.max(0, delayMs);
    nextRunAt = new Date(now().getTime() + delay).toISOString();
    timer = setTimer(async () => {
      timer = null;
      nextRunAt = null;
      if (stopped) return;
      let ok = false;
      try {
        const res = await trigger({ manual: false });
        ok = Boolean(res && res.ok);
      } catch (err) {
        logger?.error?.(`[moligod] 定时同步异常：${err?.message || err}`);
      }
      if (!stopped) {
        const pollMs = moligod.pollMinutes * 60 * 1000;
        schedule(ok ? pollMs : Math.min(pollMs, failureRetryMs));
      }
    }, delay);
  }

  function start() {
    if (!moligod.enabled) {
      logger?.log?.('[moligod] MOLIGOD_ENABLED=false：6 小时自动同步已关闭（仍支持手动同步）');
      return false;
    }
    if (!stopped) return true;
    stopped = false;

    const pollMs = moligod.pollMinutes * 60 * 1000;
    const lastSuccessAt = getMeta(db, 'moligod_last_success_at');
    const lastSuccessMs = lastSuccessAt ? Date.parse(lastSuccessAt) : 0;
    let delay = initialDelayMs;
    if (lastSuccessMs) {
      const elapsed = now().getTime() - lastSuccessMs;
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < pollMs) {
        delay = Math.max(initialDelayMs, pollMs - elapsed);
      }
    }
    schedule(delay);
    logger?.log?.(
      `[moligod] MOLIGOD 日线已启用：每 ${formatIntervalLabel(moligod.pollMinutes)} 自动同步一次（本地个人参考），下次将在 ${Math.round(delay / 1000)} 秒后执行`
    );
    return true;
  }

  function stop() {
    stopped = true;
    if (timer) clearTimer(timer);
    timer = null;
    nextRunAt = null;
  }

  return { client: clientInstance, getStatus, trigger, start, stop };
}

module.exports = {
  DEFAULT_BASE_URL,
  MoligodError,
  MoligodClient,
  decryptPricesPayload,
  parseCurrentList,
  parseDailyHistory,
  ensureMoligodDataset,
  collectMoligodOnce,
  createMoligodScheduler,
};

'use strict';

const { beijingDate } = require('./time');
const { getMeta, setMeta, withTransaction } = require('./db');

const AMMO_CALIBERS = [
  '12.7x55mm',
  '7.62x54R',
  '7.62x51mm',
  '7.62x39mm',
  '6.8x51mm',
  '5.8x42mm',
  '5.7x28mm',
  '5.56x45mm',
  '5.45x39mm',
  '4.6x30mm',
  '9x19mm',
  '9x39mm',
  '.300 BLK',
  '.357 Magnum',
  '.45 ACP',
  '.50 AE',
  '45-70 Govt',
  '12 Gauge',
].sort((a, b) => b.length - a.length);

class OrziceError extends Error {
  constructor(message, code = 'ORZICE_ERROR', status = null) {
    super(message);
    this.name = 'OrziceError';
    this.code = code;
    this.status = status;
  }
}

function redact(text, token) {
  let out = String(text ?? '');
  if (token) out = out.split(token).join('***');
  // 兜底移除可能的 token=... 查询参数
  out = out.replace(/token=[^&\s"']+/gi, 'token=***');
  return out;
}

function parseCaliber(name) {
  const n = String(name || '').trim();
  const lower = n.toLowerCase();
  for (const caliber of AMMO_CALIBERS) {
    if (lower.startsWith(caliber.toLowerCase())) return caliber;
  }
  if (n.includes('箭矢')) return '箭矢';
  return null;
}

function extractAmmoItems(rows) {
  const byId = new Map();
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const primary = String(row.primaryClass || '').toLowerCase();
    const isAmmo =
      primary === 'ammo' ||
      primary === '子弹' ||
      row.secondClassCN === '子弹' ||
      row.secondClass === '子弹';
    if (!isAmmo) continue;
    if (Number(row.is_get) === 0) continue;
    const oid = Number(row.oid);
    if (!Number.isInteger(oid) || oid <= 0) continue;
    const name = String(row.objectName || row.name || '').trim();
    if (!name) continue;
    const gradeNum = Number(row.grade);
    const ammoGrade = Number.isInteger(gradeNum) && gradeNum >= 0 && gradeNum <= 6 ? gradeNum : null;
    byId.set(String(oid), {
      item_id: String(oid),
      name,
      caliber: parseCaliber(name),
      ammo_grade: ammoGrade,
      source_url: `https://orzice.com/v/info/${oid}`,
    });
  }
  return [...byId.values()];
}

class OrziceClient {
  constructor({ token, baseUrl = 'https://orzice.com/workApi', fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
    this.token = token || '';
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(path, params = {}) {
    if (!this.token) {
      throw new OrziceError('未配置 ORZICE_API_TOKEN（32 位）', 'TOKEN_MISSING');
    }
    const url = new URL(this.baseUrl + path);
    url.searchParams.set('token', this.token);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }

    let res;
    try {
      const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(this.timeoutMs)
        : undefined;
      res = await this.fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, signal });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? '请求超时' : redact(err?.message || '网络错误', this.token);
      throw new OrziceError(`请求数据源失败：${reason}`, 'NETWORK_ERROR');
    }

    if (res.status === 404) {
      throw new OrziceError(
        '数据源返回 HTTP 404：Token 缺失/无效/余额不足，或接口参数非法',
        'UPSTREAM_404',
        404
      );
    }
    if (!res.ok) {
      throw new OrziceError(`数据源返回 HTTP ${res.status}`, 'UPSTREAM_HTTP', res.status);
    }

    let body;
    try {
      body = await res.json();
    } catch {
      throw new OrziceError('数据源返回的内容不是合法 JSON', 'BAD_JSON');
    }
    if (!body || body.code !== 0) {
      const msg = redact(body?.msg || body?.message || `code=${body?.code}`, this.token);
      throw new OrziceError(`数据源业务错误：${msg || '未知错误'}`, 'UPSTREAM_BUSINESS');
    }
    return body;
  }

  async fetchItemInfoAll() {
    return this.request('/v1/sjz_api/item_info_all');
  }

  async fetchAllPrices() {
    return this.request('/v1/sjz_api/item_price_all');
  }
}

function ensureLiveDataset(db, pollMinutes, nowIso) {
  const description =
    `服务端每 ${pollMinutes} 分钟采样一次 Orzice item_price_all 的当前最低在售价，` +
    '按北京时间聚合为“采样最高价 / 采样最低价”；不是全天逐笔成交极值。';
  db.prepare(
    `INSERT INTO datasets
      (key, label, mode, source_name, source_url, description, price_basis,
       sampling_interval_minutes, created_at, updated_at, cutoff_date, meta_json)
     VALUES ('live', '自动采集', 'live', 'Orzice 开放平台 · item_price_all（定时采样）', ?, ?, 'sampled_extreme', ?, ?, ?, NULL, '{}')
     ON CONFLICT(key) DO UPDATE SET
       label = '自动采集',
       mode = 'live',
       source_name = excluded.source_name,
       source_url = excluded.source_url,
       description = excluded.description,
       price_basis = 'sampled_extreme',
       sampling_interval_minutes = excluded.sampling_interval_minutes`
  ).run('https://orzice.com/v/ammo', description, pollMinutes, nowIso, nowIso);
}

function getLiveItemCount(db) {
  return Number(
    db.prepare(`SELECT COUNT(*) AS n FROM items WHERE dataset_key = 'live' AND in_source = 1`).get().n
  );
}

function upsertLiveItems(db, items, nowIso) {
  withTransaction(db, () => {
    db.prepare(`UPDATE items SET in_source = 0 WHERE dataset_key = 'live'`).run();
    const stmt = db.prepare(
      `INSERT INTO items (dataset_key, item_id, name, caliber, ammo_grade, source_url, in_source)
       VALUES ('live', ?, ?, ?, ?, ?, 1)
       ON CONFLICT(dataset_key, item_id) DO UPDATE SET
         name = excluded.name,
         caliber = excluded.caliber,
         ammo_grade = excluded.ammo_grade,
         source_url = excluded.source_url,
         in_source = 1`
    );
    for (const item of items) {
      stmt.run(item.item_id, item.name, item.caliber, item.ammo_grade, item.source_url);
    }
    setMeta(db, 'live_meta_synced_at', nowIso);
  });
}

function recoverStaleRuns(db, now = new Date()) {
  const res = db
    .prepare(
      `UPDATE collection_runs
       SET status = 'error', finished_at = ?, message = '服务重启，未完成的采集已中止（不写入任何行情）'
       WHERE status = 'running'`
    )
    .run(now.toISOString());
  return Number(res.changes);
}

function safeErrorText(err, token) {
  return redact(err?.message || '未知错误', token).slice(0, 500);
}

/**
 * 执行一次采集：
 * 1) 必要时同步子弹基础信息（item_info_all，本地持久化，默认 7 天刷新一次）；
 * 2) 拉取 item_price_all，仅保留可识别的子弹与有效正数价格；
 * 3) 以 (item_id, source_ts, price) 唯一约束幂等写入 live_ticks，重复采集不重复计数；
 * 4) 同一事务内按北京时间自然日聚合 MAX/MIN，失败时整体回滚，不覆盖有效历史。
 */
async function collectOnce({
  db,
  client,
  config,
  now = () => new Date(),
  logger = console,
  triggerType = 'scheduled',
}) {
  const started = now();
  const startedMs = started.getTime();
  const startedIso = started.toISOString();
  const pollMinutes = Number(config?.pollMinutes) || 10;
  const metaRefreshHours = Number(config?.metaRefreshHours) || 168;
  const token = client?.token || '';

  const runInfo = db
    .prepare(`INSERT INTO collection_runs (started_at, status, trigger_type) VALUES (?, 'running', ?)`)
    .run(startedIso, triggerType);
  const runId = Number(runInfo.lastInsertRowid);

  let fetchedCount = 0;
  let skippedInvalid = 0;
  let skippedStale = 0;
  let metaWarning = null;

  try {
    if (!client) throw new OrziceError('未配置采集客户端（缺少 ORZICE_API_TOKEN）', 'TOKEN_MISSING');
    ensureLiveDataset(db, pollMinutes, startedIso);

    // ── 1. 基础信息（含子弹名称、品质/等级）────────────────────────────
    let itemCount = getLiveItemCount(db);
    const syncedAt = getMeta(db, 'live_meta_synced_at');
    const syncedMs = syncedAt ? Date.parse(syncedAt) : NaN;
    const metaStale =
      !Number.isFinite(syncedMs) || startedMs - syncedMs > metaRefreshHours * 3600 * 1000;

    if (itemCount === 0 || metaStale) {
      try {
        const body = await client.fetchItemInfoAll();
        const rows = Array.isArray(body.data) ? body.data : [];
        const ammo = extractAmmoItems(rows);
        if (ammo.length === 0) {
          throw new OrziceError('基础信息库中未找到可交易的子弹（primaryClass=ammo）', 'EMPTY_METADATA');
        }
        upsertLiveItems(db, ammo, startedIso);
        itemCount = ammo.length;
      } catch (err) {
        if (itemCount === 0) throw err;
        metaWarning = `基础信息刷新失败，沿用本地 ${itemCount} 款子弹信息：${safeErrorText(err, token)}`;
        logger?.warn?.(`[live] ${metaWarning}`);
      }
    }

    const itemsMap = new Map();
    for (const row of db
      .prepare(`SELECT item_id, name FROM items WHERE dataset_key = 'live' AND in_source = 1`)
      .all()) {
      itemsMap.set(String(row.item_id), row);
    }

    // ── 2. 拉取价格并筛选有效采样 ─────────────────────────────────────
    const body = await client.fetchAllPrices();
    const data = Array.isArray(body.data) ? body.data : null;
    if (!data || data.length === 0) {
      throw new OrziceError('价格接口返回空数据，本次不写入任何行情', 'EMPTY_PRICES');
    }
    fetchedCount = data.length;

    const matchedRows = [];
    for (const row of data) {
      if (!row || typeof row !== 'object') continue;
      const item = itemsMap.get(String(row.id));
      if (!item) continue; // 非子弹或不在基础库中，忽略
      matchedRows.push({ row, item });
    }
    if (matchedRows.length === 0) {
      throw new OrziceError('本次响应未匹配到任何子弹价格，请检查数据源 ID 体系或基础信息', 'NO_AMMO_PRICES');
    }

    const ticks = [];
    for (const { row, item } of matchedRows) {
      const price = Number(row.price);
      if (!Number.isFinite(price) || price <= 0) {
        skippedInvalid += 1;
        continue;
      }
      let sourceTs = Number(row.is_get_time);
      let tsMs;
      if (!Number.isFinite(sourceTs) || sourceTs <= 0) {
        sourceTs = Math.floor(startedMs / 1000);
        tsMs = sourceTs * 1000;
      } else {
        tsMs = sourceTs * 1000;
        if (tsMs > startedMs + 10 * 60 * 1000) {
          // 数据源时间戳异常地落在未来，改用本次采集时间
          sourceTs = Math.floor(startedMs / 1000);
          tsMs = sourceTs * 1000;
        } else if (startedMs - tsMs > 48 * 3600 * 1000) {
          // 超过 48 小时的陈旧价格不写入，避免污染当前区间
          skippedStale += 1;
          continue;
        }
      }
      const bjDate = beijingDate(new Date(tsMs));
      ticks.push({
        item_id: String(item.item_id),
        name: item.name,
        price,
        source_ts: Math.floor(sourceTs),
        beijing_date: bjDate,
      });
    }

    if (ticks.length === 0) {
      throw new OrziceError('本次响应没有可用的子弹价格（全部无效或过期）', 'NO_VALID_PRICES');
    }

    // ── 3. 幂等写入 + 日聚合（同一事务）────────────────────────────────
    let insertedTicks = 0;
    let duplicateTicks = 0;
    withTransaction(db, () => {
      const insertTick = db.prepare(
        `INSERT OR IGNORE INTO live_ticks
          (item_id, name, price, source_ts, collected_at, beijing_date, run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      const upsertDaily = db.prepare(
        `INSERT INTO live_daily
          (item_id, date, high, low, samples, first_collected_at, last_collected_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(item_id, date) DO UPDATE SET
           high = MAX(live_daily.high, excluded.high),
           low = MIN(live_daily.low, excluded.low),
           samples = live_daily.samples + 1,
           first_collected_at = COALESCE(live_daily.first_collected_at, excluded.first_collected_at),
           last_collected_at = excluded.last_collected_at,
           updated_at = excluded.updated_at`
      );
      for (const tick of ticks) {
        const result = insertTick.run(
          tick.item_id,
          tick.name,
          tick.price,
          tick.source_ts,
          startedIso,
          tick.beijing_date,
          runId
        );
        if (Number(result.changes) > 0) {
          insertedTicks += 1;
          upsertDaily.run(
            tick.item_id,
            tick.beijing_date,
            tick.price,
            tick.price,
            startedIso,
            startedIso,
            startedIso
          );
        } else {
          duplicateTicks += 1;
        }
      }
    });

    const finished = now();
    const finishedIso = finished.toISOString();
    const cutoffRow = db.prepare(`SELECT MAX(date) AS d FROM live_daily`).get();
    const message =
      `采集完成：接口返回 ${fetchedCount} 条，匹配子弹 ${matchedRows.length} 条，` +
      `新增采样 ${insertedTicks} 条，重复跳过 ${duplicateTicks} 条` +
      (skippedInvalid ? `，无效跳过 ${skippedInvalid} 条` : '') +
      (skippedStale ? `，过期跳过 ${skippedStale} 条` : '') +
      (metaWarning ? `；${metaWarning}` : '');

    withTransaction(db, () => {
      db.prepare(
        `UPDATE collection_runs
         SET finished_at = ?, status = 'success', message = ?,
             fetched_count = ?, inserted_ticks = ?, skipped_invalid = ?, skipped_stale = ?
         WHERE id = ?`
      ).run(finishedIso, message, fetchedCount, insertedTicks, skippedInvalid, skippedStale, runId);

      db.prepare(
        `UPDATE datasets
         SET updated_at = ?, cutoff_date = ?, meta_json = ?
         WHERE key = 'live'`
      ).run(
        finishedIso,
        cutoffRow?.d || null,
        JSON.stringify({
          last_collect_at: finishedIso,
          poll_minutes: pollMinutes,
          last_run_id: runId,
        })
      );
    });

    return {
      ok: true,
      runId,
      fetched_count: fetchedCount,
      matched_count: matchedRows.length,
      inserted_ticks: insertedTicks,
      duplicate_ticks: duplicateTicks,
      skipped_invalid: skippedInvalid,
      skipped_stale: skippedStale,
      warning: metaWarning,
      finished_at: finishedIso,
      message,
    };
  } catch (err) {
    const finishedIso = now().toISOString();
    const message = safeErrorText(err, token);
    try {
      db.prepare(
        `UPDATE collection_runs
         SET finished_at = ?, status = 'error', message = ?,
             fetched_count = ?, inserted_ticks = 0, skipped_invalid = ?, skipped_stale = ?
         WHERE id = ?`
      ).run(finishedIso, message, fetchedCount, skippedInvalid, skippedStale, runId);
    } catch (updateErr) {
      logger?.error?.(`[live] 记录失败状态时出错：${redact(updateErr?.message, token)}`);
    }
    logger?.warn?.(`[live] 采集失败（未写入任何行情）：${message}`);
    return { ok: false, runId, code: err?.code || 'COLLECT_FAILED', error: message, finished_at: finishedIso };
  }
}

function serializeRun(run) {
  if (!run) return null;
  return {
    id: Number(run.id),
    started_at: run.started_at,
    finished_at: run.finished_at || null,
    status: run.status,
    message: run.message || '',
    fetched_count: Number(run.fetched_count || 0),
    inserted_ticks: Number(run.inserted_ticks || 0),
    skipped_invalid: Number(run.skipped_invalid || 0),
    skipped_stale: Number(run.skipped_stale || 0),
    trigger_type: run.trigger_type || 'scheduled',
  };
}

function createLiveScheduler({
  db,
  config,
  client = null,
  logger = console,
  now = () => new Date(),
  initialDelayMs = 1500,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const live = config.live;
  const clientInstance =
    client ||
    (live.configured
      ? new OrziceClient({
          token: live.token,
          baseUrl: live.apiBase,
          timeoutMs: live.timeoutMs,
        })
      : null);

  let timer = null;
  let running = false;
  let stopped = true;
  let nextRunAt = null;
  let lastManualResult = null;

  function latestRun() {
    return db.prepare('SELECT * FROM collection_runs ORDER BY id DESC LIMIT 1').get();
  }

  function getStatus() {
    const last = latestRun();
    const lastSuccess = db
      .prepare(`SELECT * FROM collection_runs WHERE status = 'success' ORDER BY id DESC LIMIT 1`)
      .get();
    return {
      configured: Boolean(live.configured),
      enabled: Boolean(live.enabled && live.configured),
      token_env: 'ORZICE_API_TOKEN',
      config_error: live.configError || null,
      poll_minutes: live.pollMinutes,
      manual_cooldown_seconds: live.manualCooldownSeconds,
      running,
      scheduler_started: !stopped,
      next_run_at: nextRunAt,
      last_run: serializeRun(last),
      last_success_at: lastSuccess?.finished_at || null,
      last_manual_result: lastManualResult,
      meta_synced_at: getMeta(db, 'live_meta_synced_at'),
    };
  }

  async function trigger({ manual = false } = {}) {
    if (!live.configured || !clientInstance) {
      return {
        ok: false,
        code: 'LIVE_NOT_CONFIGURED',
        error: live.configError || '未配置 ORZICE_API_TOKEN（32 位），自动采集不可用',
      };
    }
    if (running) {
      return { ok: false, code: 'ALREADY_RUNNING', error: '采集正在进行中，请稍候' };
    }

    if (manual) {
      const last = latestRun();
      const lastMs = last ? Date.parse(last.started_at) : 0;
      const elapsed = now().getTime() - lastMs;
      const cooldownMs = live.manualCooldownSeconds * 1000;
      if (lastMs && elapsed >= 0 && elapsed < cooldownMs) {
        const retry = Math.ceil((cooldownMs - elapsed) / 1000);
        return {
          ok: false,
          code: 'COOLDOWN',
          error: `距上次采集不足 ${live.manualCooldownSeconds} 秒，请 ${retry} 秒后再试（避免重复消耗数据源资源）`,
          retry_after_seconds: retry,
        };
      }
    }

    running = true;
    let result;
    try {
      result = await collectOnce({
        db,
        client: clientInstance,
        config: live,
        now,
        logger,
        triggerType: manual ? 'manual' : 'scheduled',
      });
    } catch (err) {
      result = {
        ok: false,
        code: err?.code || 'COLLECT_FAILED',
        error: safeErrorText(err, clientInstance.token),
      };
    } finally {
      running = false;
    }
    if (manual) lastManualResult = result;

    if (manual && !stopped) {
      // 手动采集成功后顺延下一次自动采集，避免与定时任务在短时间内重复调用
      if (timer) {
        clearTimer(timer);
        timer = null;
      }
      schedule(live.pollMinutes * 60 * 1000);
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
      try {
        await trigger({ manual: false });
      } catch (err) {
        logger?.error?.(`[live] 定时采集异常：${safeErrorText(err, clientInstance?.token)}`);
      }
      if (!stopped) schedule(live.pollMinutes * 60 * 1000);
    }, delay);
  }

  function start() {
    if (!live.configured || !live.enabled) {
      if (live.configError) logger?.warn?.(`[live] ${live.configError}，自动采集未启用`);
      return false;
    }
    if (!stopped) return true;
    recoverStaleRuns(db, now());
    stopped = false;

    // 服务重启后若上次采集仍在当前轮询周期内，则等待剩余时间再采，避免重复消耗资源
    const last = latestRun();
    const pollMs = live.pollMinutes * 60 * 1000;
    let delay = initialDelayMs;
    if (last) {
      const elapsed = now().getTime() - Date.parse(last.started_at);
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < pollMs) {
        delay = Math.max(initialDelayMs, pollMs - elapsed);
      }
    }
    schedule(delay);
    logger?.log?.(
      `[live] 自动采集已启用：每 ${live.pollMinutes} 分钟一次（北京时间），首次将在 ${Math.round(delay / 1000)} 秒后执行`
    );
    return true;
  }

  function stop() {
    stopped = true;
    if (timer) clearTimer(timer);
    timer = null;
    nextRunAt = null;
  }

  return {
    client: clientInstance,
    getStatus,
    trigger,
    start,
    stop,
  };
}

module.exports = {
  OrziceError,
  OrziceClient,
  parseCaliber,
  extractAmmoItems,
  ensureLiveDataset,
  upsertLiveItems,
  recoverStaleRuns,
  collectOnce,
  createLiveScheduler,
  redact,
};

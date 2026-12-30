'use strict';

const { withTransaction } = require('./db');
const { beijingIso, beijingDate } = require('./time');
const { weekdayOf } = require('./dates');
const { buildStrategy } = require('./strategy');
const { completedWindows, saveWindows, buyDay } = require('./trading-days');
const { forecastSlot } = require('./six-hour');
const { createProfiles } = require('./afternoon');
const { normalizeTax } = require('./leaderboard');

const MINUTE = 60000;
const MAX_AGE = 5 * MINUTE;

function phaseAt(time) {
  const local = beijingIso(time);
  const date = local.slice(0, 10);
  const hour = local.slice(11, 16);
  if (buyDay(date) && hour < '00:30') return 'buy';
  if (weekdayOf(date) >= 5 && hour >= '15:00' && hour < '17:00') return 'sell';
  return 'watch';
}

function recordQuotes(db, items, now) {
  const insert = db.prepare(`INSERT INTO market_quotes(ts, item_id, price, window_date)
    VALUES (?, ?, ?, ?) ON CONFLICT(ts, item_id) DO UPDATE SET price = excluded.price
    WHERE market_quotes.price <> excluded.price`);
  return withTransaction(db, () => {
    let count = 0;
    for (const { item_id, price, timestamp } of items) {
      if (!Number.isSafeInteger(timestamp) || timestamp > now.getTime() ||
          now - timestamp > MAX_AGE || !Number.isFinite(price) || price <= 0) continue;
      const date = phaseAt(timestamp) === 'watch' ? null : beijingDate(timestamp);
      count += insert.run(timestamp, item_id, price, date).changes;
    }
    db.prepare('DELETE FROM market_quotes WHERE ts < ? AND window_date IS NULL').run(now - 90 * MINUTE);
    db.prepare('DELETE FROM market_quotes WHERE ts < ?').run(now - 57 * 86400000);
    return count;
  });
}

function marketState(db, now, windows) {
  const recent = new Map();
  const rows = db.prepare('SELECT * FROM market_quotes WHERE ts BETWEEN ? AND ? ORDER BY ts')
    .iterate(now - 60 * MINUTE, now.getTime());
  for (const row of rows) {
    if (!recent.has(row.item_id)) recent.set(row.item_id, []);
    recent.get(row.item_id).push(row);
  }
  return { recent, windows };
}

function createMarket({ db, config, client, logger, now = () => new Date() }) {
  let timer;
  let stopped = true;
  let running = false;
  let revision = 0;
  let attempts = 0;
  let lastSuccess = null;
  let nextAt = null;
  let lastAttempt = null;
  let received = 0;
  let failure = false;
  let previous = new Map();
  const current = new Map();
  let cache;
  const profiles = client?.fetchHistory ? createProfiles(client, config.moligod.requestGapMs || 400, now, () => {
    cache = null;
    windowDay = null;
  }, (id, bars, step, time) => saveWindows(db, id, bars, step, time)) : null;
  let windowDay;
  let windows;
  const enabled = Boolean(config.moligod.enabled && config.moligod.quotesEnabled &&
    (!config.site?.enabledDatasets || config.site.enabledDatasets.includes('moligod')));

  function status() {
    const time = now();
    return { enabled, revision, attempts, running, nextAt, lastAttempt, lastSuccess, received, failure,
      dailyMinutes: config.moligod.pollMinutes,
      serverTime: time.getTime() };
  }

  function board(tax, time = now()) {
    const percent = normalizeTax(tax);
    const today = beijingDate(time);
    const updated = db.prepare("SELECT updated_at FROM datasets WHERE key='moligod'").get()?.updated_at;
    const key = [revision, updated, today, forecastSlot(time)].join('/');
    if (percent === 13 && cache?.key === key && time.getTime() < cache.expires) {
      return { ...cache.data, market: status() };
    }
    if (windowDay !== today) {
      windows = completedWindows(db, today);
      windowDay = today;
    }
    const snapshot = marketState(db, time, windows);
    if (profiles) snapshot.profiles = profiles.data;
    const data = buildStrategy(db, percent, time, snapshot);
    // 只比较同一税率下相邻两轮的结果。限制自定义税率快照占用。
    const prior = previous.get(percent);
    if (prior) {
      data.previousAt = prior.time;
      for (const row of data.items) row.previous = prior.rows.get(row.id);
    }
    if (revision && (percent === 13 || current.has(percent) || current.size < 12)) {
      const rows = new Map(data.items.map(row => [row.id, {
        price: row.live.price, limit: row.live.limit, rank: row.rank, sellRank: row.sellRank, time: row.live.time,
      }]));
      current.set(percent, { time: data.asOf, rows });
    }
    if (percent === 13) {
      let expires = Infinity;
      for (const quotes of snapshot.recent.values()) {
        const expiry = quotes.at(-1).ts + MAX_AGE + 1;
        if (expiry > time.getTime()) expires = Math.min(expires, expiry, quotes[0].ts + 60 * MINUTE + 1);
      }
      cache = { key, data, expires };
    }
    return { ...data, market: status() };
  }

  async function poll() {
    if (stopped || running) return;
    running = true;
    nextAt = null;
    const started = now().getTime();
    let delay = MINUTE;
    try {
      const list = await client.fetchCurrentList();
      if (stopped) return;
      const time = now();
      received = recordQuotes(db, list, time);
      profiles?.refresh(list);
      failure = false;
      if (received) lastSuccess = time.toISOString();
      // Re-read yesterday's window when a quote arrives just after midnight.
      if (list.some(item => item.timestamp >= time - MAX_AGE && item.timestamp <= time.getTime()
        && beijingDate(item.timestamp) !== windowDay)) windowDay = null;
    } catch (error) {
      failure = true;
      received = 0;
      logger.warn?.('[market] 现价更新失败，等待重试', error.code || 'NETWORK_ERROR');
      if (error.status === 429 || error.statusCode === 429) delay = 5 * MINUTE;
    } finally {
      running = false;
      if (!stopped) {
        lastAttempt = now().getTime();
        nextAt = Math.max(lastAttempt + 1000, started + delay);
        attempts++;
        if (received) {
          previous = new Map(current);
          current.clear();
          revision++;
        }
        try {
          if (received || !cache || lastAttempt >= cache.expires) board(13);
        } catch (error) {
          if (error.code !== 'DATASET_NOT_AVAILABLE') logger.warn?.('[market] 计算失败', error.message);
        }
        timer = setTimeout(poll, Math.max(0, nextAt - now().getTime()));
      }
    }
  }

  function start() {
    if (!enabled || !stopped) return;
    stopped = false;
    nextAt = now().getTime() + 500;
    timer = setTimeout(poll, 500);
  }
  function stop() {
    stopped = true;
    nextAt = null;
    clearTimeout(timer);
    profiles?.stop();
  }
  function forecast(id) {
    const profile = profiles?.data.get(id);
    if (profile?.slot !== forecastSlot(now())) return null;
    return profile.curve?.length ? profile.curve : null;
  }
  return { start, stop, status, board, forecast };
}

module.exports = { createMarket, phaseAt, recordQuotes, completedWindows, marketState };

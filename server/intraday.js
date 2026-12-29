'use strict';

const { beijingIso } = require('./time');
const { HttpError } = require('./errors');

const MINUTE = 60000;
const ranges = new Map([
  ['24h', ['1m', 1440, 1]],
  ['7d', ['5m', 2016, 5]],
  ['30d', ['1h', 720, 60]],
]);

// The provider uses Beijing month/day and minute labels, without the year.
function parseBars(rows, now, start) {
  const year = Number(beijingIso(now).slice(0, 4));
  const bars = new Map();
  for (const raw of rows) {
    const time = raw?.time;
    if (!/^\d\d-\d\d \d\d:\d\d$/.test(time)) continue;
    const parse = y => Date.parse(y + '-' + time.replace(' ', 'T') + ':00+08:00');
    let ts = parse(year);
    if (ts > +now) ts = parse(year - 1);
    if (!Number.isFinite(ts) || ts < start || ts > +now ||
        beijingIso(ts).slice(5, 16).replace('T', ' ') !== time) continue;
    const low = Number(raw.min);
    const high = Number(raw.max);
    const avg = Number(raw.avg);
    if (!(low > 0 && low <= avg && avg <= high && Number.isFinite(high))) continue;
    bars.set(ts, { ts, low, avg, high });
  }
  return [...bars.values()].sort((a, b) => a.ts - b.ts);
}

function createIntraday(db, client, now) {
  const cache = new Map();
  const pending = new Map();
  return async function getChart(id, range = '24h') {
    if (!ranges.has(range)) throw new HttpError(400, 'INVALID_RANGE', '不支持的分时范围');
    if (!client?.fetchHistory) throw new HttpError(503, 'NO_PROVIDER', '分时行情暂不可用');
    const item = db.prepare("SELECT name FROM items WHERE dataset_key='moligod' AND in_source=1 AND item_id=?").get(id);
    if (!item) throw new HttpError(404, 'UNKNOWN_ITEM', '找不到该型号');
    const [interval, count, minutes] = ranges.get(range);
    const step = minutes * MINUTE;
    const time = now();
    const key = id + '/' + interval;
    const cached = cache.get(key);
    const since = +time - (count - 1) * step;
    const first = Math.floor(since / step) * step;
    function response(entry, offline = false) {
      const points = entry.points.filter(p => p.ts >= first);
      if (!points.length) throw new HttpError(503, 'EMPTY_HISTORY', '暂无分时数据');
      return { id, range, minutes, points, offline, checked: entry.checked, serverTime: +time };
    }
    if (cached && time - cached.checked < MINUTE) return response(cached);
    if (!pending.has(key)) {
      const limit = count;
      const fetchBars = async () => {
        const from = (Math.floor(+time / step) - limit + 1) * step;
        const payload = await client.fetchHistory(item.name, interval, limit);
        if (!Array.isArray(payload?.data)) throw new Error('Invalid intraday data');
        const points = parseBars(payload.data, time, from);
        if (!points.length) throw new Error('Empty intraday data');
        const entry = { points, checked: +time };
        cache.set(key, entry);
        return entry;
      };
      pending.set(key, fetchBars().finally(() => pending.delete(key)));
    }
    try {
      return response(await pending.get(key));
    } catch {
      if (cached) return response(cached, true);
      throw new HttpError(503, 'HISTORY_UNAVAILABLE', '暂时无法获取分时行情');
    }
  };
}

module.exports = { createIntraday, parseBars };

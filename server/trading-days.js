'use strict';

const { addDays, eachDate, weekdayOf } = require('./dates');
const { beijingIso } = require('./time');
const { getMeta, setMeta } = require('./db');
const MINUTE = 60000;

// 国务院办公厅国办发明电〔2025〕7号、〔2026〕10号。
const makeup = new Set(['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09',
  '2026-09-20', '2026-10-10', '2027-01-31', '2027-02-14', '2027-05-08',
  '2027-09-26', '2027-10-09']);
const holidays = new Set([
  ['2026-01-01', '2026-01-03'], ['2026-02-15', '2026-02-23'],
  ['2026-04-04', '2026-04-06'], ['2026-05-01', '2026-05-05'],
  ['2026-06-19', '2026-06-21'], ['2026-09-25', '2026-09-27'],
  ['2026-10-01', '2026-10-07'], ['2027-01-01', '2027-01-03'],
  ['2027-02-05', '2027-02-13'], ['2027-04-03', '2027-04-05'],
  ['2027-05-01', '2027-05-05'], ['2027-06-09', '2027-06-09'],
  ['2027-09-15', '2027-09-15'], ['2027-10-01', '2027-10-07'],
].flatMap(([start, end]) => eachDate(start, end)));

function calendarDay(date) {
  const weekday = weekdayOf(date);
  const holiday = holidays.has(date);
  const work = makeup.has(date);
  const weekend = weekday >= 5;
  const label = !calendarKnown(date) ? '假期待定' : work ? '调休上班' :
    holiday ? '假期' : weekend ? '周末' : '工作日';
  return { date, weekday, holiday, work, weekend, label, known: calendarKnown(date),
    before: !holiday && holidays.has(addDays(date, 1)),
    after: !holiday && holidays.has(addDays(date, -1)) };
}

function calendarKnown(date) {
  return date >= '2026-01-01' && date <= '2027-12-31';
}

function buyDay(date) {
  return weekdayOf(date) < 5 && calendarKnown(date) && !holidays.has(date);
}

function quantile(values, p = 0.5) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lower = sorted[Math.floor(index)];
  return lower + (sorted[Math.ceil(index)] - lower) * (index % 1);
}

// Keep historical aggregates separate from live quotes used by trading signals.
function saveWindows(db, id, bars, step, now) {
  const days = new Map();
  for (const bar of bars) {
    if (bar.ts + step * MINUTE > +now) continue;
    const local = beijingIso(bar.ts);
    const date = local.slice(0, 10);
    const side = tradeSide(date);
    const minute = Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
    if (!side || (side === 'buy' ? minute >= 30 : minute < 900 || minute >= 1020)) continue;
    if (minute % step || (side === 'buy' && step > 30)) continue;
    if (!days.has(date)) days.set(date, []);
    days.get(date).push(bar);
  }
  const key = 'history-windows/' + id;
  const saved = JSON.parse(getMeta(db, key) || '{}');
  for (const [date, rows] of days) {
    const buy = buyDay(date);
    if (rows.length * step !== (buy ? 30 : 120) || saved[date]?.step < step) continue;
    const prices = rows.map(p => p.avg);
    saved[date] = { median: quantile(prices), stress: quantile(prices, buy ? 0.75 : 0.25),
      samples: prices.length, low: Math.min(...rows.map(p => p.low)), step };
  }
  const cutoff = addDays(beijingIso(now).slice(0, 10), -56);
  for (const date of Object.keys(saved)) if (date < cutoff) delete saved[date];
  setMeta(db, key, JSON.stringify(saved));
}

// Each minute contributes once, even if a provider refreshes multiple times within it.
function completedWindows(db, today) {
  const result = new Map();
  const rows = db.prepare(`SELECT item_id, window_date, ts, price FROM market_quotes
    WHERE window_date >= ? AND window_date < ? ORDER BY window_date, ts`)
    .iterate(addDays(today, -56), today);
  for (const row of rows) {
    if (!result.has(row.item_id)) result.set(row.item_id, new Map());
    const windows = result.get(row.item_id);
    if (!windows.has(row.window_date)) windows.set(row.window_date, new Map());
    windows.get(row.window_date).set(Math.floor(row.ts / MINUTE), row.price);
  }
  for (const windows of result.values()) {
    for (const [date, minutes] of windows) {
      const duration = buyDay(date) ? 30 : 120;
      const times = [...minutes.keys()];
      if (minutes.size < duration / 3 || times.at(-1) - times[0] < duration * 2 / 3) {
        windows.delete(date);
        continue;
      }
      const prices = [...minutes.values()];
      windows.set(date, {
        median: quantile(prices),
        stress: quantile(prices, buyDay(date) ? 0.75 : 0.25),
        samples: minutes.size, low: Math.min(...prices), step: 1,
      });
    }
  }
  for (const { key, value } of db.prepare("SELECT key, value FROM meta WHERE key LIKE 'history-windows/%'").all()) {
    const id = key.slice('history-windows/'.length);
    if (!result.has(id)) result.set(id, new Map());
    const windows = result.get(id);
    for (const [date, sample] of Object.entries(JSON.parse(value))) {
      if (date < today && date >= addDays(today, -56) && !windows.has(date)) windows.set(date, sample);
    }
  }
  return result;
}

function tradeSide(date) {
  if (weekdayOf(date) >= 5) return makeup.has(date) ? null : 'sell';
  return holidays.has(date) ? null : 'buy';
}

// 优先使用对应时段的报价中位数。日线只能提供区间，不能推断真实成交分布。
function referencePrice(date, high, low, sample) {
  const side = tradeSide(date);
  if (!side) return { side, reference: null, measured: false };
  if (sample?.median > 0) return { side, reference: sample.median, measured: true };
  const valid = Number.isFinite(high) && low > 0 && high >= low;
  const reference = valid ? low + (high - low) * (side === 'sell' ? 0.75 : 0.25) : null;
  return { side, reference, measured: false };
}

module.exports = { makeup, holidays, calendarDay, calendarKnown, buyDay, quantile,
  saveWindows, completedWindows, tradeSide, referencePrice };

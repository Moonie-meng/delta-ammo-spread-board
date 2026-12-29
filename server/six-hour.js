'use strict';

const { beijingDate } = require('./time');
const { calendarDay, quantile } = require('./trading-days');
const { seasonAt } = require('./regime');
const { ridge, weeklyForecasts } = require('./forecast');
const { getDatasetRow } = require('./leaderboard');

const HOUR = 3600000;
const STEP = 6 * HOUR;
const KEYS = ['low', 'avg', 'high'];
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const clip = (x, bound) => Math.max(-bound, Math.min(bound, x));
const hourOf = ts => (ts / HOUR + 8) % 24;

// One label per non-overlapping six-hour block. Equal hour weights, no volume data.
function aggregate(hours, cutoff) {
  const groups = new Map();
  for (const p of hours) {
    if (p.ts >= cutoff || p.ts % HOUR || !(p.low > 0 && p.low <= p.avg &&
        p.avg <= p.high && Number.isFinite(p.high))) continue;
    const ts = cutoff + Math.floor((p.ts - cutoff) / STEP) * STEP;
    if (!groups.has(ts)) groups.set(ts, new Map());
    groups.get(ts).set(p.ts, p);
  }
  const rows = [];
  for (const [ts, group] of groups) {
    if (group.size !== 6) continue;
    const values = [...group.values()];
    rows.push({ ts, low: Math.min(...values.map(p => p.low)),
      avg: mean(values.map(p => p.avg)), high: Math.max(...values.map(p => p.high)) });
  }
  return rows.sort((a, b) => a.ts - b.ts);
}

function context(ts) {
  const day = calendarDay(beijingDate(ts));
  const mid = calendarDay(beijingDate(ts + STEP / 2));
  const rest = mid.holiday || (mid.weekend && !mid.work);
  const hour = hourOf(ts);
  const basis = Array.from({ length: 4 }, (_, i) => +(Math.floor(hour / 6) === i));
  const dow = Array.from({ length: 7 }, (_, i) => +(mid.weekday === i));
  const season = seasonAt(mid.date);
  const features = [1, ...basis, ...dow, +rest, +mid.holiday, +mid.work,
    +mid.before, +mid.after, ...basis.map(v => v * rest),
    season ? Math.exp(-season.age / 7) : 0];
  return { ts, hour, day, rest, features };
}

// Decayed ridge with a Huber reweighting pass. Targets are independent log prices.
function fit(rows) {
  const n = rows[0].features.length;
  const last = rows.at(-1);
  const anchor = quantile(rows.map(row => row.avg));
  const targets = rows.map(row => KEYS.map(key => clip(Math.log(row[key] / anchor), 0.85)));
  function solve(robust) {
    const matrix = Array.from({length: n}, () => new Float64Array(n + 3));
    rows.forEach((row, index) => {
      const weight = 0.5 ** ((last.ts - row.ts) / (56 * STEP)) * (robust?.[index] ?? 1);
      const x = row.features;
      for (let i = 0; i < n; i++) {
        if (!x[i]) continue;
        const w = weight * x[i];
        for (let j = 0; j < n; j++) matrix[i][j] += w * x[j];
        for (let k = 0; k < 3; k++) matrix[i][n + k] += w * targets[index][k];
      }
    });
    return ridge(matrix, 1.5, 3);
  }
  const initial = solve();
  const residuals = rows.map((row, i) => mean(initial(row.features).map((v, k) => Math.abs(v - targets[i][k]))));
  const threshold = Math.max(0.025, 2 * quantile(residuals));
  const predict = solve(residuals.map(v => Math.min(1, threshold / v)));
  const recent = rows.slice(-4);
  const local = clip(mean(recent.map(row =>
    Math.log(row.avg / anchor) - predict(row.features)[1])), 0.25);
  return target => {
    const lead = Math.max(1, (target.ts - last.ts) / STEP);
    const model = predict(target.features).map(v => anchor * Math.exp(clip(v + local * 0.8 ** lead, 0.85)));
    const similar = rows.filter(row => row.hour === target.hour && row.rest === target.rest);
    const week = similar.filter(row => row.day.weekday === target.day.weekday);
    const seasonal = KEYS.map((key, k) => {
      const slot = similar.length ? quantile(similar.map(r => r[key])) : model[k];
      return week.length ? (slot + quantile(week.map(r => r[key]))) / 2 : slot;
    });
    const persistence = KEYS.map((key, k) => {
      const w = 0.65 ** lead;
      return w * last[key] + (1 - w) * model[k];
    });
    // Beyond one day, shrink toward the most recent matching weekday and rest/work regime.
    const blend = lead <= 4 ? 0 : 0.5;
    return [model, seasonal, persistence].map(v => v.map((x, k) =>
      week.length ? (1 - blend) * x + blend * week.at(-1)[KEYS[k]] : x));
  };
}

// Score short and weekly horizons separately on previously completed windows.
// Weight estimates are shrunk toward equal weights for sparse histories.
function validation(rows) {
  const buckets = [[], []];
  for (let i = Math.max(28, rows.length - 40); i < rows.length; i += 4) {
    const predict = fit(rows.slice(0, i));
    for (const row of rows.slice(i, i + 28)) {
      const lead = (row.ts - rows[i - 1].ts) / STEP;
      if (lead > 28) break;
      const errors = predict(row).map(values =>
        mean(KEYS.map((key, k) => Math.min(0.5, Math.abs(values[k] / row[key] - 1)))));
      buckets[lead <= 4 ? 0 : 1].push(errors);
    }
  }
  return buckets.map(errors => {
    const scores = [0, 1, 2].map(i => {
      const loss = (0.1 * 8 + errors.reduce((sum, e) => sum + e[i], 0)) / (errors.length + 8);
      return 1 / (loss + 0.01) ** 2;
    });
    return scores.map(s => s / (scores[0] + scores[1] + scores[2]));
  });
}

// Convert panel daily levels to six-hour price levels using observed intraday ratios.
// Use only completed days and allow windows to straddle Beijing midnight.
function dailyAnchor(hours, rows, cutoff, daily) {
  const levels = new Map();
  const groups = new Map();
  for (const h of hours) {
    if (h.ts >= cutoff || !(h.low > 0 && h.high >= h.low)) continue;
    const date = beijingDate(h.ts);
    if (!groups.has(date)) groups.set(date, new Map());
    groups.get(date).set(h.ts, h);
  }
  for (const [date, group] of groups) {
    if (group.size !== 24) continue;
    const values = [...group.values()];
    levels.set(date, Math.sqrt(Math.min(...values.map(v => v.low)) * Math.max(...values.map(v => v.high))));
  }
  function level(ts, table) {
    const next = Math.max(0, hourOf(ts) + 6 - 24);
    const first = table.get(beijingDate(ts));
    if (!next) return first;
    return (first * (6 - next) + table.get(beijingDate(ts + STEP)) * next) / 6;
  }
  const ratios = new Map();
  for (const row of rows) {
    const base = level(row.ts, levels);
    if (!base) continue;
    const slot = row.hour + '/' + row.rest;
    if (!ratios.has(slot)) ratios.set(slot, []);
    ratios.get(slot).push(KEYS.map(k => row[k] / base));
  }
  const forecasts = new Map(daily.map(p => [p.date, Math.sqrt(p.low * p.high)]));
  const medians = new Map();
  for (const [slot, entries] of ratios) {
    if (entries.length >= 3) medians.set(slot, KEYS.map((_, k) => quantile(entries.map(e => e[k]))));
  }
  return target => {
    const base = level(target.ts, forecasts);
    if (!base) return null;
    return medians.get(target.hour + '/' + target.rest)?.map(ratio => ratio * base);
  };
}

// Beijing 01:00, 07:00, 13:00 and 19:00. Each point describes the next six hours.
function forecastSlot(now) {
  return Math.floor((+now + 7 * HOUR) / STEP) * STEP - 7 * HOUR;
}

function sixHourForecast(hours, now, dailyModel, count = 120) {
  const cutoff = forecastSlot(now);
  const bars = aggregate(hours, cutoff);
  if (bars.length < 28 || cutoff - bars.at(-1).ts > 2 * STEP) return [];
  const rows = bars.map(bar => ({ ...bar, ...context(bar.ts) }));
  const weights = validation(rows);
  const predict = fit(rows);
  const anchor = dailyAnchor(hours, rows, cutoff, dailyModel?.points || []);
  return Array.from({ length: count }, (_, i) => {
    const target = context(cutoff + i * STEP);
    const ensemble = predict(target);
    const w = weights[i < 4 ? 0 : 1];
    const prior = anchor(target);
    const share = prior ? (dailyModel.validated ? 0.45 : 0.15) * (1 - 0.85 ** i) : 0;
    const [lo, avg, hi] = KEYS.map((_, k) => {
      const value = ensemble.reduce((sum, v, j) => sum + v[k] * w[j], 0);
      return share ? value * Math.exp(share * clip(Math.log(prior[k] / value), 0.4)) : value;
    });
    return { ...target.day, ts: target.ts, hour: target.hour, low: Math.min(lo, avg), avg, high: Math.max(hi, avg) };
  });
}

function createSixHourForecast(db, intraday, now) {
  const cache = new Map();
  return async (id, history) => {
    const time = now();
    const dataset = getDatasetRow(db, 'moligod');
    const key = [forecastSlot(time), dataset.updated_at].join('/');
    const previous = cache.get(id);
    if (previous?.key === key) return previous.points;
    const hours = history.range === '30d' ? history : await intraday(id, '30d');
    const model = weeklyForecasts(db, dataset, beijingDate(time), calendarDay).get(id);
    const points = sixHourForecast(hours.points, time, model);
    if (points.length) cache.set(id, { key, points });
    return points;
  };
}

module.exports = { forecastSlot, aggregate, sixHourForecast, createSixHourForecast };

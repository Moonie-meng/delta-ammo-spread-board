'use strict';

const { addDays, diffDays } = require('./dates');
const { loadPrices } = require('./leaderboard');
const { seasonAt, eventFactors, updateTrend } = require('./regime');

// Cross-sectional direct forecasts. The response is log(price / trailing median).
// Each horizon has its own ridge regression for the daily minimum and maximum.
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

function makePanel(prices, day, today) {
  const panel = [];
  const changes = new Map();
  for (const [id, source] of prices) {
    const series = new Map();
    for (const [date, { low, high }] of [...source].sort(([a], [b]) => a.localeCompare(b))) {
      if (date >= today || !(low > 0 && high >= low && Number.isFinite(high))) continue;
      const mid = Math.sqrt(low * high);
      const yesterday = series.get(addDays(date, -1));
      if (yesterday) {
        if (!changes.has(date)) changes.set(date, []);
        changes.get(date).push(Math.log(mid / yesterday.mid));
      }
      series.set(date, { date, day: day(date), low, high, mid, spread: Math.log(high / low) });
    }
    if (series.size) panel.push({ id, series, rows: [...series.values()] });
  }
  const market = new Map([...changes].map(([date, returns]) => [date, median(returns)]));
  for (const { rows, series } of panel) {
    for (let i = 0; i < rows.length; i++) {
      const d = rows[i];
      updateTrend(d, rows[i - 1], i + 1);
      if (i < 13) continue;
      const recent = rows.slice(i - 13, i + 1);
      if (diffDays(recent[0].date, d.date) > 20) continue;
      const week = recent.slice(-7);
      const anchor = median(week.map(x => x.mid));
      const lag = series.get(addDays(d.date, -7));
      const previous = rows[i - 1];
      const momentum = Math.log(d.mid / previous.mid);
      const common = market.get(d.date) ?? 0;
      const work = recent.filter(x => x.day.weekday < 5 && !x.day.holiday);
      const rest = recent.filter(x => x.day.weekend && !x.day.work);
      const premium = work.length && rest.length
        ? Math.log(median(rest.map(x => x.mid)) / median(work.map(x => x.mid))) : 0;
      d.anchor = anchor;
      d.premium = premium;
      d.features = [1, Math.log(d.mid / anchor), momentum, common, momentum - common,
        Math.log(anchor / median(recent.map(x => x.mid))), lag ? Math.log(d.mid / lag.mid) : 0,
        d.spread, median(week.map(x => x.spread)), premium,
        median(week.map(x => Math.abs(Math.log(x.mid / anchor)))), Math.log(anchor) / 10];
    }
  }
  return panel;
}

function factors(origin, target, base) {
  const off = target.weekend && !target.work;
  return [...origin.features, ...target.dummies, +target.holiday, +target.work,
    +target.before, +target.after, +off, off ? origin.premium : 0,
    target.holiday ? origin.premium : 0,
    Math.log(base.low / origin.anchor), Math.log(base.high / origin.anchor),
    origin.trend.fast, origin.trend.slow, origin.trend.fast * origin.trend.slow,
    ...eventFactors(origin, target)];
}

// Both models use the same observations. Extract the original normal equations
// before fitting so the benchmark has exactly the same weights as before.
function fitPair(matrix, penalty) {
  const original = matrix.length - 9;
  const reduced = matrix.slice(0, original).map(row => {
    const subset = row.slice(0, original + 2);
    subset.set(row.slice(-2), original);
    return subset;
  });
  return [ridge(reduced, penalty), ridge(matrix, penalty)];
}

function estimate(pair, features, anchor, share) {
  const prices = pair.map(predict => predict(features)
    .map(v => anchor * Math.exp(Math.max(-0.85, Math.min(0.85, v)))));
  const [simple, extended] = prices;
  const mix = simple.map((v, i) => v + share * (extended[i] - v));
  return { simple, extended, mix };
}

// Accumulate X'X and X'Y once per horizon. Each walk-forward fit sees only
// outcomes already published at that origin. L2 shrinkage stabilizes rare dates.
function addObservation(matrix, x, low, high, weight) {
  const n = x.length;
  for (let i = 0; i < n; i++) {
    const wx = x[i] * weight;
    if (!wx) continue;
    const row = matrix[i];
    for (let j = 0; j < n; j++) row[j] += wx * x[j];
    row[n] += wx * low;
    row[n + 1] += wx * high;
  }
}

function ridge(matrix, penalty, outputs = 2) {
  const a = matrix.map(row => row.slice());
  const n = a.length;
  for (let i = 1; i < n; i++) a[i][i] += penalty;
  for (let i = 0; i < n; i++) {
    const pivot = a[i][i];
    for (let j = i; j < n + outputs; j++) a[i][j] /= pivot;
    for (let k = 0; k < n; k++) {
      if (k === i) continue;
      const factor = a[k][i];
      for (let j = i; j < n + outputs; j++) a[k][j] -= factor * a[i][j];
    }
  }
  return x => {
    const values = Array(outputs).fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < outputs; j++) values[j] += x[i] * a[i][n + j];
    }
    return outputs === 2 ? values.sort((a, b) => a - b) : values;
  };
}

function trainPanel(prices, today, calendarDay, horizon = 7) {
  const dates = new Map();
  function day(date) {
    if (!dates.has(date)) {
      const d = calendarDay(date);
      d.season = seasonAt(date);
      d.dummies = Array.from({ length: 6 }, (_, k) => Number(k === d.weekday));
      dates.set(date, d);
    }
    return dates.get(date);
  }
  const panel = makePanel(prices, day, today);
  const result = new Map();
  if (!panel.length) return result;
  const cutoff = panel.map(item => item.rows.at(-1).date).sort().at(-1);
  const gap = diffDays(cutoff, today);
  for (const { id, rows } of panel) {
    result.set(id, { start: rows[0].date, end: rows.at(-1).date, count: rows.length,
      history: rows.slice(-7).map(({ date, low, high }) => ({ date, low, high })),
      points: [], errors: [], baseline: [], residuals: [], simple: [], extended: [],
      groups: { work: [], weekend: [], holiday: [], makeup: [] } });
  }
  // Keep the first seven leads as the strategy validation window regardless of chart range.
  for (const { id, rows } of panel) {
    const last = rows.at(-1);
    const output = result.get(id);
    output.season = seasonAt(today);
    const t = last.trend;
    output.trend = {
      medium: rows.length >= 60 ? 100 * Math.expm1(t.short - t.medium) : null,
      long: rows.length >= 120 ? 100 * Math.expm1(t.medium - t.long) : null,
      volatility: 100 * Math.sqrt(t.variance),
    };
  }
  if (gap > 2) return result;
  for (let lead = 1; lead <= horizon + gap; lead++) {
    const samples = [];
    const lagDays = Math.ceil(lead / 7) * 7;
    const targets = new Map();
    for (const { series, rows } of panel) {
      for (const origin of rows) {
        if (!origin.features) continue;
        if (!targets.has(origin.date)) {
          const date = addDays(origin.date, lead);
          targets.set(origin.date, { date, lag: addDays(date, -lagDays),
            weight: 0.5 ** (diffDays(date, cutoff) / 90) });
        }
        const { date, lag, weight } = targets.get(origin.date);
        const target = series.get(date);
        if (!target || date > cutoff) continue;
        const base = series.get(lag) || origin;
        samples.push({ date, origin, target, base, weight });
      }
    }
    if (!samples.length) continue;
    samples.sort((a, b) => a.date.localeCompare(b.date));
    const first = samples[0];
    const n = factors(first.origin, first.target.day, first.base).length;
    const matrix = Array.from({ length: n }, () => new Float64Array(n + 2));
    let cursor = 0;
    const scores = new Map();
    for (let back = lead > gap && lead <= gap + 7 ? 12 : 0; back >= 0; back--) {
      const asOf = addDays(cutoff, -7 * back);
      while (cursor < samples.length && samples[cursor].date <= asOf) {
        const { target, origin, base, weight } = samples[cursor++];
        const x = factors(origin, target.day, base);
        const response = price => Math.max(-0.85, Math.min(0.85, Math.log(price / origin.anchor)));
        addObservation(matrix, x, response(target.low), response(target.high), weight);
      }
      if (cursor < 100) continue;
      const pair = fitPair(matrix, 4 * 0.5 ** (7 * back / 90));
      const targetDay = day(addDays(asOf, lead));
      for (const { id, series } of panel) {
        const origin = series.get(asOf);
        if (!origin?.features) continue;
        const base = series.get(addDays(targetDay.date, -lagDays)) || origin;
        // Longer leads overlap the next origin. Defer learning until the
        // predicted day has closed, including for the final live prediction.
        if (!scores.has(id)) scores.set(id, { difference: 0, pending: [] });
        const score = scores.get(id);
        while (score.pending.length && score.pending[0].date <= asOf) {
          score.difference = 0.9 * score.difference + score.pending.shift().delta;
        }
        const share = 1 / (1 + Math.exp(-score.difference));
        const { simple, extended, mix: [low, high] } = estimate(pair, factors(origin, targetDay, base), origin.anchor, share);
        const output = result.get(id);
        if (back) {
          const actual = series.get(targetDay.date);
          if (!actual) continue;
          const error = (l, h) => 50 * (Math.abs(l / actual.low - 1) + Math.abs(h / actual.high - 1));
          const simpleError = error(...simple);
          const extendedError = error(...extended);
          output.simple.push(simpleError);
          output.extended.push(extendedError);
          score.pending.push({ date: targetDay.date, delta: Math.tanh((simpleError - extendedError) / 5) });
          const group = targetDay.work ? 'makeup' : targetDay.holiday ? 'holiday'
            : targetDay.weekend ? 'weekend' : 'work';
          output.groups[group].push(error(low, high));
          output.errors.push(error(low, high));
          output.baseline.push(error(base.low, base.high));
          output.residuals.push(Math.log((actual.low + 3 * actual.high) / (low + 3 * high)));
        } else {
          const { dummies, ...calendar } = targetDay;
          const point = { ...calendar, low, high, share, sell: (low + 3 * high) / 4 };
          if (targetDay.work || targetDay.holiday || targetDay.before || targetDay.after) {
            const normal = { ...targetDay, work: false, holiday: false, before: false, after: false };
            const [baseLow, baseHigh] = estimate(pair, factors(origin, normal, base), origin.anchor, share).mix;
            point.calendarChange = 100 * ((low + high) / (baseLow + baseHigh) - 1);
          }
          output.points.push(point);
        }
      }
    }
  }
  for (const row of result.values()) {
    row.checks = row.errors.length;
    const mean = values => values.reduce((sum, x) => sum + x, 0) / values.length;
    for (const [key, values] of Object.entries(row.groups)) {
      row.groups[key] = { count: values.length, error: values.length ? mean(values) : null };
    }
    if (row.checks) {
      row.error = mean(row.errors);
      row.simpleError = mean(row.simple);
      row.extendedError = mean(row.extended);
      row.baselineError = mean(row.baseline);
      row.residuals.sort((a, b) => a - b);
      row.downside = Math.exp(Math.min(0, row.residuals[Math.floor(row.checks / 4)]));
    }
    row.validated = row.checks >= 28 && row.error < row.baselineError;
    delete row.errors;
    delete row.simple;
    delete row.extended;
    delete row.baseline;
    delete row.residuals;
  }
  return result;
}

const caches = new WeakMap();
function weeklyForecasts(db, dataset, today, calendarDay) {
  const snapshot = db.prepare(`SELECT count(*) AS rows, max(updated_at) AS latest FROM daily_prices
    WHERE dataset_key = ? AND date < ?`).get(dataset.key, today);
  const key = [today, snapshot.rows, snapshot.latest].join('/');
  const cached = caches.get(db);
  if (cached?.key === key) return cached.result;
  const prices = loadPrices(db, dataset, '0001-01-01', addDays(today, -1));
  const result = trainPanel(prices, today, calendarDay, 30);
  caches.set(db, { key, result });
  return result;
}

module.exports = { trainPanel, weeklyForecasts, ridge };

'use strict';

const { addDays, weekdayOf } = require('./dates');
const { beijingDate } = require('./time');
const { quantile } = require('./trading-days');
const { parseBars } = require('./intraday');
const { forecastSlot, sixHourForecast } = require('./six-hour');

const HOUR = 3600000;

function nextAfternoons(time) {
  const today = beijingDate(time);
  const saturday = addDays(today, 5 - weekdayOf(today));
  return [saturday, addDays(saturday, 1)];
}

function hourlyProfile(hours, now) {
  const closed = hours.filter(p => p.ts + HOUR <= +now && p.avg > 0);
  return { hours: closed, prices: closed.map(p => p.avg) };
}

// Reuse exactly the same forecast in the chart and both rankings. Freeze the four
// weekend points at Saturday 13:00 to avoid replacing elapsed forecasts with actuals.
function profileCurve(profile, now, model, dates) {
  if (!profile) return [];
  const slot = forecastSlot(now);
  if (profile.slot === slot && profile.model === model.points) return profile.curve;
  const first = Date.parse(dates[0] + 'T13:00:00+08:00');
  const curve = sixHourForecast(profile.hours, slot, model);
  if (slot >= first) {
    if (profile.frozen?.first !== first) {
      // A cold start on Sunday cannot use the now-completed Saturday daily bar.
      const prior = model.end < dates[0] ? model : null;
      const points = sixHourForecast(profile.hours, first, prior, 6);
      profile.frozen = { first, points };
    }
    for (const point of profile.frozen.points) {
      if (point.hour !== 13 && point.hour !== 19) continue;
      const index = curve.findIndex(p => p.ts === point.ts);
      if (index >= 0) curve[index] = point;
    }
  }
  profile.slot = slot;
  profile.model = model.points;
  profile.curve = curve;
  return curve;
}

function predictAfternoon(dates, model, profile, now) {
  const curve = profileCurve(profile, now, model, dates);
  if (!curve.length) return null;
  const points = profile.frozen?.first === Date.parse(dates[0] + 'T13:00:00+08:00')
    ? profile.frozen.points : curve;
  const estimates = [];
  for (const date of dates) {
    const at = hour => points.find(p => p.date === date && p.hour === hour)?.avg;
    const at13 = at(13);
    const at19 = at(19);
    if (!(at13 > 0 && at19 > 0)) return null;
    estimates.push({ date, at13, at19, price: (at13 + at19) / 2 });
  }
  const sell = (estimates[0].price + estimates[1].price) / 2;
  const historical = quantile(profile.prices);
  return { sell, target: dates, estimates, historical, cautious: sell * Math.min(0.97, model.downside ?? 0.90) };
}

// Backfill all items independently of page visits. Batch publication avoids rank changes
// caused by the order in which providers return items. Retry failures on the next pass.
function createProfiles(client, gap, now, onChange, save) {
  let timer, running = false, stopped = false, next = 0;
  const data = new Map();
  function refresh(list) {
    if (running || stopped || +now() < next || !client?.fetchHistory || !list.length) return;
    running = true;
    const batch = new Map();
    let index = 0;
    let throttled = false;
    let fine = false;
    async function step() {
      const item = list[index++];
      try {
        const interval = fine ? '5m' : '1h';
        const payload = await client.fetchHistory(item.name, interval, fine ? 2016 : 720);
        if (stopped) return;
        const time = now();
        const points = parseBars(payload.data, time, +time - (fine ? 168 : 721) * HOUR);
        if (!fine) {
          const profile = hourlyProfile(points, time);
          if (profile.prices.length >= 72) batch.set(item.item_id, { ...profile, checked: +time });
        }
        save?.(item.item_id, points, fine ? 5 : 60, time);
      } catch (err) {
        if (err.status === 429 || err.statusCode === 429) throttled = true;
      }
      if (stopped) return;
      if (!throttled && index < list.length) {
        timer = setTimeout(step, gap);
        return;
      }
      if (!fine) {
        for (const [id, profile] of batch) {
          profile.frozen = data.get(id)?.frozen;
          data.set(id, profile);
        }
        if (save && !throttled) {
          onChange();
          fine = true;
          index = 0;
          timer = setTimeout(step, gap);
          return;
        }
      }
      running = false;
      next = batch.size === list.length ? forecastSlot(now()) + 6 * HOUR : +now() + HOUR / 6;
      onChange();
    }
    step();
  }
  return { data, refresh, stop() { stopped = true; clearTimeout(timer); } };
}

module.exports = { nextAfternoons, hourlyProfile, predictAfternoon, createProfiles };

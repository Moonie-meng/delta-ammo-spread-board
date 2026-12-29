'use strict';

const { addDays, diffDays } = require('./dates');

// 国服赛季和季中平衡调整。以更新生效日为界，未知日期用上次事件外推。
const updates = [
  ['2026-04-16', '回声', false],
  ['2026-05-21', '回声', true],
  ['2026-06-26', '裂变', false],
  ['2026-07-30', '裂变', true],
  ['2026-09-04', '群星', false],
  ['2026-10-10', '群星', true],
  ['2026-11-05', '微光', false],
  ['2026-12-10', '微光', true],
].map(([date, name, mid]) => ({ date, name, mid }));

function seasonAt(date) {
  const event = updates.findLast(entry => entry.date <= date);
  if (!event) return null;
  const elapsed = diffDays(event.date, date);
  const cycles = Math.floor(elapsed / 45);
  const mid = cycles % 2 ? !event.mid : event.mid;
  const age = elapsed % 45;
  return {
    date: addDays(event.date, cycles * 45),
    name: cycles ? '推算' : event.name,
    kind: mid ? '季中调整' : '新赛季',
    estimated: cycles > 0, age, next: addDays(event.date, (cycles + 1) * 45),
  };
}

// The forecast can only know a patch once it has occurred. Keep the 45-day
// projection separate from observed events, including in historical fits.
function eventFactors(origin, destination) {
  const state = origin.day.season;
  if (!state) return [0, 0, 0, 0, 0, 0];
  const days = state.age + diffDays(origin.date, destination.date);
  const after = days % 45;
  const strength = Math.exp(-after / 7);
  const mid = (state.kind === '季中调整') !== (days >= 45);
  return [mid ? 0 : strength, mid ? strength : 0, +(days >= 45),
    +(after >= 38), strength * origin.premium, strength * origin.trend.fast];
}

function updateTrend(row, previous, count) {
  const price = Math.log(row.mid);
  const gap = previous ? diffDays(previous.date, row.date) : 1;
  const change = previous ? price - Math.log(previous.mid) : 0;
  const ema = (span, key) => {
    const old = previous?.trend[key] ?? price;
    return old + (price - old) * (1 - ((span - 1) / (span + 1)) ** gap);
  };
  const decay = 0.94 ** gap;
  const variance = decay * (previous?.trend.variance ?? 0) + (1 - decay) * change ** 2 / gap;
  const short = ema(20, 'short');
  const medium = ema(60, 'medium');
  const long = ema(120, 'long');
  const scale = Math.max(0.01, Math.sqrt(variance));
  const smooth = (delta, days) => Math.min(1, count / days) * Math.tanh(delta / (scale * Math.sqrt(days)));
  row.trend = { short, medium, long, variance, fast: smooth(short - medium, 60),
    slow: smooth(medium - long, 120) };
}

module.exports = { seasonAt, eventFactors, updateTrend };

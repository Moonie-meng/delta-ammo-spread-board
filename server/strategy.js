'use strict';

const { addDays, diffDays, eachDate, weekdayOf } = require('./dates');
const { beijingIso } = require('./time');
const { getDatasetRow, loadItems, loadPrices, normalizeTax, buildLeaderboard } = require('./leaderboard');
const { isValidPrice } = require('./ranking');
const { nextAfternoons, predictAfternoon } = require('./afternoon');
const { weeklyForecasts } = require('./forecast');

const { makeup, holidays, calendarDay, calendarKnown, buyDay, quantile } = require('./trading-days');

function nextTrade(now) {
  const local = beijingIso(now);
  const today = local.slice(0, 10);
  let first = local.slice(11, 16) < '00:30' ? today : addDays(today, 1);
  while (calendarKnown(first) && !buyDay(first)) first = addDays(first, 1);
  if (!calendarKnown(first)) return null;
  const saturday = addDays(first, 5 - weekdayOf(first));
  const sunday = addDays(saturday, 1);
  return {
    buys: eachDate(first, saturday).filter(buyDay),
    saturday, sunday,
    holiday: holidays.has(saturday) || holidays.has(sunday),
    makeup: makeup.has(saturday) || makeup.has(sunday),
  };
}

// 工作日与周末分开建立基线，避免把规律性的周末涨价当成异常。
function unusualDays(days, cutoff) {
  const flags = [];
  const weekdays = [];
  const weekends = [];
  for (const day of days) {
    if (makeup.has(day.date) || (!day.buyable && weekdayOf(day.date) < 5)) continue;
    const history = day.buyable ? weekdays : weekends;
    const recent = history.slice(-14);
    history.push(day);
    if (recent.length < 7 || diffDays(day.date, cutoff) >= 14) continue;
    const outlier = ['low', 'high'].some(key => {
      const values = recent.map(row => row[key]);
      const middle = quantile(values);
      const mad = quantile(values.map(v => Math.abs(v - middle)));
      return Math.abs(day[key] - middle) > Math.max(0.3 * middle, 3 * 1.4826 * mad);
    });
    if (outlier) flags.push(day.date);
  }
  return flags;
}

function weeklyTrades(days, retention) {
  const groups = new Map();
  for (const day of days) {
    if (makeup.has(day.date)) continue;
    const wd = weekdayOf(day.date);
    if (wd < 5 && !day.buyable) continue;
    const monday = addDays(day.date, -wd);
    if (!groups.has(monday)) groups.set(monday, { buys: [], sells: [] });
    const group = groups.get(monday);
    if (wd < 5) group.buys.push(day);
    else group.sells.push(day);
  }

  const weeks = [];
  for (const [monday, { buys, sells }] of groups) {
    if (buys.length < 3 || sells.length !== 2) continue;
    const sampledBuys = buys.filter(d => d.window);
    const measured = sampledBuys.length >= 3 && sells.every(d => d.window);
    const buy = measured ? quantile(sampledBuys.map(d => d.window.median))
      : quantile(buys.map(d => d.low + 0.25 * d.range));
    const sell = measured ? quantile(sells.map(d => d.window.median))
      : quantile(sells.map(d => d.high - 0.25 * d.range));
    const stressedBuy = measured ? quantile(sampledBuys.map(d => d.window.stress))
      : quantile(buys.map(d => d.low + 0.35 * d.range));
    const stressedSell = measured ? quantile(sells.map(d => d.window.stress))
      : quantile(sells.map(d => d.high - 0.35 * d.range));
    const midpointBuy = quantile(buys.map(d => d.low + d.range / 2));
    const midpointSell = quantile(sells.map(d => d.low + d.range / 2));
    weeks.push({
      monday, buy, sell, measured, buyDays: measured ? sampledBuys.length : buys.length,
      profit: sell * retention - buy,
      rate: (sell * retention / buy - 1) * 100,
      stress: (stressedSell * retention / stressedBuy - 1) * 100,
      midpoint: (midpointSell * retention / midpointBuy - 1) * 100,
      weekendHigher: midpointSell > midpointBuy,
    });
  }
  return weeks;
}

function forecast(weeks, days, losses) {
  const recent = weeks.slice(-4);
  const costs = days.filter(d => d.buyable).slice(-3);
  if (recent.length < 3 || costs.length < 3) return null;
  const buy = quantile(costs.map(d => d.window?.median ?? d.low + 0.25 * d.range));
  const level = quantile(recent.map(w => w.sell));
  const relative = buy * quantile(recent.map(w => w.sell / w.buy));
  // 逆误差加权。两边各以一次 10% 的误差冷启动，避免单周命中后权重锁死。
  const levelWeight = losses.relative / (losses.level + losses.relative);
  const sell = levelWeight * level + (1 - levelWeight) * relative;
  const cautious = Math.min(
    quantile(recent.map(w => w.sell), 0.25),
    buy * quantile(recent.map(w => w.sell / w.buy), 0.25)
  );
  return { buy, sell, cautious, level, relative, levelWeight };
}

function analyze(prices, today, retention, trade, windows = new Map(), currentBuy = null, model = null, afternoon = null) {
  const days = [];
  for (const [date, { high, low }] of prices) {
    if (date >= today || !isValidPrice(high) || !isValidPrice(low) || high < low) continue;
    days.push({ date, low, high, range: high - low, buyable: buyDay(date), window: windows.get(date) });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  const weeks = weeklyTrades(days, retention);
  const flags = unusualDays(days, addDays(today, -1));
  const latest = days.at(-1)?.date;
  const stale = !latest || diffDays(latest, today) > 2 ||
    !weeks.length || diffDays(weeks.at(-1).monday, today) > 14;
  const reasons = [];
  if (!trade) reasons.push('交易日历待更新');
  if (weeks.length < 4) reasons.push('有效周不足 4 周');
  if (stale) reasons.push('近期行情不完整');
  const result = { weeks, flags, reasons, eligible: false, latest,
    sampledDays: windows.size, measuredWeeks: weeks.filter(w => w.measured).length };
  if (!weeks.length) return result;

  // 逐周向前验证，预测本周时仅使用该周一以前的记录。
  const errors = [];
  const modelLoss = { level: 0.1, relative: 0.1 };
  weeks.forEach((week, i) => {
    const past = forecast(weeks.slice(0, i), days.filter(day => day.date < week.monday), modelLoss);
    if (!past) return;
    week.predicted = past.sell;
    errors.push(100 * Math.abs(past.sell - week.sell) / week.sell);
    for (const model of ['level', 'relative']) {
      modelLoss[model] += Math.abs(past[model] / week.sell - 1);
    }
  });
  const rates = weeks.map(w => w.rate);
  const q25 = quantile(rates, 0.25);
  const stress = quantile(weeks.map(w => w.stress));
  const losses = weeks.filter(w => w.rate < 0);
  const higherWeeks = weeks.filter(w => w.weekendHigher).length;
  const error = errors.length ? quantile(errors) : null;
  Object.assign(result, {
    q25, stress, error, higherWeeks, checks: errors.length, losses: losses.length,
    median: quantile(rates), worst: Math.min(...rates),
    midpoint: quantile(weeks.map(w => w.midpoint)),
    averageLoss: losses.length ? -losses.reduce((sum, w) => sum + w.profit, 0) / losses.length : null,
  });
  if (higherWeeks <= weeks.length / 2) reasons.push('周末价格走高的周数未过半');
  if (q25 < -3) reasons.push('偏弱周亏损超过 3%');
  if (losses.length * 2 >= weeks.length) reasons.push('亏损周占一半以上');
  // 单次较大回撤仍计入综合分。只有其余周均未亏且压力收益为正时才允许试买。
  if (result.worst < -15) {
    result.trialOnly = weeks.length >= 6 && losses.length === 1 && stress > 0 && q25 > 0 && result.worst >= -25;
    if (!result.trialOnly) reasons.push('最差周亏损超过 15%');
  }
  if (stress < -3) reasons.push('买贵卖低时典型周亏损超过 3%');
  if (flags.some(date => diffDays(date, today) <= 7)) reasons.push('近 7 天有异常波动');
  if (error > 15) reasons.push('历史预测误差超过 15%');
  if (stale || !trade || weeks.length < (afternoon ? 3 : 4)) return result;
  const projection = forecast(weeks, days, modelLoss);
  if (afternoon) {
    const prediction = predictAfternoon(afternoon.dates, model, afternoon.profile, afternoon.now);
    if (!prediction) {
      reasons.push('本周末 13 点、19 点预测尚不完整');
      return result;
    }
    projection.afternoon = prediction;
    projection.sell = prediction.sell;
    projection.cautious = prediction.cautious;
    projection.target = prediction.target;
  } else if (model) {
    const weekend = model.points.filter(d => d.date === trade.saturday || d.date === trade.sunday);
    projection.target = [trade.saturday, trade.sunday];
    projection.weekly = projection.sell;
    if (weekend.length === 2 && model.validated && weekend.every(day => day.known)) {
      projection.sell = quantile(weekend.map(d => d.sell));
      projection.cautious = Math.min(projection.cautious, projection.sell * model.downside);
      projection.panel = true;
      if (trade.makeup) reasons.push('目标周末含调休上班日，常规回测未覆盖');
    } else if (weekend.some(day => !day.known)) {
      reasons.push('目标周末假期安排待更新');
    } else if (weekend.length !== 2 || model.checks < 28) {
      reasons.push('滚动验证样本不足');
    } else {
      reasons.push('日线预测误差未低于同期基准');
    }
  }
  projection.profit = projection.sell * retention - projection.buy;
  projection.rate = 100 * projection.profit / projection.buy;
  projection.limit = buyLimits(projection, retention, 0).limit;
  // 价格只影响当下信号，避免好型号因报价略高从候选列表消失。
  if (currentBuy === null && projection.limit < projection.buy) reasons.push('近期买价高于参考上限');
  result.projection = projection;
  result.eligible = !reasons.length;
  return result;
}

// 达标档保留 5% 保守空间。试买档同时限制预期收益和压力情形的亏损。
function buyLimits(p, retention, volatility) {
  const conservativeNet = p.cautious * retention * Math.exp(-volatility);
  const strict = Math.floor(conservativeNet / 1.05);
  const limit = Math.floor(Math.min(p.sell * retention / 1.02, conservativeNet / 0.95));
  return { conservativeNet, strict, limit };
}

function signal(row, quotes, now, retention) {
  const last = quotes.at(-1);
  const info = { active: false, fresh: false, samples: quotes.length };
  if (!last) return { ...info, label: '等待报价' };
  info.time = beijingIso(last.ts);
  if (now - last.ts > 300000) return { ...info, label: '报价过期' };
  info.fresh = true;
  info.price = last.price;

  // 每分钟对数收益的指数加权方差。中断超过五分钟后重新积累，跳价先用此前波动判断。
  let variance = 0;
  let start = 0;
  let jump = false;
  for (let i = 1; i < quotes.length; i++) {
    const gap = (quotes[i].ts - quotes[i - 1].ts) / 60000;
    if (gap > 5) {
      start = i;
      variance = 0;
      jump = false;
      continue;
    }
    const change = Math.log(quotes[i].price / quotes[i - 1].price);
    const decay = 0.94 ** gap;
    jump = Math.abs(change) > Math.max(Math.log(1.1), 3 * Math.sqrt(variance * gap));
    variance = decay * variance + (1 - decay) * change ** 2 / gap;
  }
  const volatility = Math.sqrt(variance);
  info.volatility = volatility * 100;
  info.samples = quotes.length - start;
  const p = row.projection;
  if (!p) return { ...info, label: '历史不足' };
  Object.assign(info, buyLimits(p, retention, volatility));
  info.expected = (p.sell * retention / last.price - 1) * 100;
  info.margin = (info.conservativeNet / last.price - 1) * 100;
  info.limitProfit = p.sell * retention - info.limit;
  info.trend = quotes.slice(start).slice(-30).map(q => q.price);
  info.net = p.sell * retention - last.price;
  if (jump) return { ...info, label: '跳价待确认' };
  if (info.samples < 3) return { ...info, label: '等待连续报价' };
  if (p.afternoon) return { ...info, label: '观望' };
  info.qualified = row.eligible;
  const confirmed = quotes.slice(-2);
  if (confirmed.every(q => q.price >= p.sell)) {
    info.qualified = false;
    return { ...info, active: true, label: '卖价达标' };
  }
  if (!row.eligible) return { ...info, label: '观望' };
  info.buy = confirmed.every(q => q.price <= info.limit);
  const strict = info.buy && !row.trialOnly && confirmed.every(q => q.price <= info.strict);
  return { ...info, active: info.buy, label: !info.buy
    ? last.price <= info.limit ? '等待确认' : '等待回落'
    : strict ? '买价达标' : '小额试买' };
}

// 所有收益按百分点计。限制单个极端值的影响，亏损频率和预测偏差额外扣分。
function composite(row) {
  const live = row.live;
  if (!Number.isFinite(live?.margin)) return null;
  const clip = x => Math.max(-40, Math.min(40, x ?? 0));
  const lossRate = row.weeks?.length ? row.losses / row.weeks.length : 0;
  return 0.35 * clip(live.expected) + 0.30 * clip(live.margin)
    + 0.20 * clip(row.stress) + 0.15 * clip(row.q25)
    + 0.1 * Math.min(0, clip(row.worst)) - 8 * lossRate - 0.15 * clip(row.error) - 0.5 * (live.volatility ?? 0);
}

// Absolute return requirements plus a distribution-aware cutoff. A weak market may
// have no qualifying rows. There is no target count or truncation.
function scoreSignals(row, profile, retention, quotes) {
  const { live, projection: p, spread } = row;
  live.buy = live.sell = live.active = false;
  if (!live.fresh || !p?.afternoon || !Number.isFinite(live.margin)) return;
  const price = live.price;
  const clip = x => Math.max(-30, Math.min(30, x || 0));
  const percentile = profile?.prices.length
    ? 100 * profile.prices.filter(v => v <= price).length / profile.prices.length : null;
  const net = price * retention;
  const rate = spread?.buy ? 100 * (net / spread.buy - 1) : null;
  const weekendRate = spread?.buy ? 100 * (p.sell * retention / spread.buy - 1) : null;
  const premium = (price / p.sell - 1) * 100;
  const typical = (price / p.afternoon.historical - 1) * 100;
  const entry = Math.min(price, live.limit);
  const entryRate = entry > 0 ? (p.sell * retention / entry - 1) * 100 : null;
  const distance = entry > 0 ? (price / entry - 1) * 100 : Infinity;
  const reached = profile?.prices.filter(v => v <= live.limit).length / profile?.prices.length || 0;
  const downside = entry > 0 ? (live.conservativeNet / entry - 1) * 100 : -100;
  const lossRate = row.losses / row.weeks.length;
  const risk = 0.10 * clip(row.error) + 0.35 * live.volatility + 0.4 * Math.min(4, row.flags.length);
  row.score = 0.55 * clip(entryRate) + 0.20 * clip(downside) - 0.28 * clip(distance) +
    0.12 * clip(spread?.rate) + 0.08 * clip(row.stress) + 0.05 * clip(row.q25)
    - 2 * lossRate - risk - (row.forecast.validated ? 0 : 1.5);
  row.sellScore = 0.4 * clip(rate) + 0.25 * clip(premium) + 0.2 * clip(typical)
    + 0.15 * clip((percentile ?? 50) - 50) - 0.3 * risk;
  Object.assign(live, { sellNet: net, sellRate: rate, weekendRate, premium, percentile, entry, entryRate, reached, downside });
  if (live.samples < 3 || live.label === '跳价待确认') return;
  const confirmed = quotes.slice(-2);
  const cheap = confirmed.every(q => q.price <= live.limit);
  const rich = confirmed.every(q => q.price * retention > spread?.buy);
  const reliable = row.weeks.length >= 4 && row.forecast.checks >= 28 && row.error <= 20 && row.flags.length < 4;
  row.eligible = reliable;
  live.limitOnly = price > live.limit;
  const lowHits = profile.hours.filter(h => h.low <= live.limit).length / profile.hours.length;
  const reachable = live.limitOnly && distance <= 8 && (reached >= 0.10 || lowHits >= 0.15) &&
    confirmed.every(q => q.price <= live.limit * 1.08);
  live.buyReady = reliable && entry > 0 && (cheap || reachable);
  live.buyReason = !reliable ? '历史样本不足、误差偏大或异常波动较多'
    : !cheap && !reachable ? price <= live.limit ? '等待第二次报价确认' : '现价离买入上限较远或历史触及次数较少' : '风险调整后收益不足';
  // Holding an existing position: bank a positive return at an unusually good quote,
  // or lock in a price that already meets the afternoon forecast.
  live.waitSell = price < p.sell;
  const atTarget = confirmed.every(q => q.price >= p.sell);
  const nearTarget = live.waitSell && confirmed.every(q => q.price >= 0.85 * p.sell)
    && (percentile >= 65 || typical >= -5);
  live.sellReady = rich && price > live.limit && (atTarget || nearTarget);
  live.sellReason = !spread ? '缺少参考成本' : !rich ? rate > 0 ? '等待第二次报价确认' : '扣税后未超过参考成本'
    : cheap ? '现价仍在买入区间' : !live.waitSell && !atTarget ? '等待第二次报价确认' : '当前卖出优势不足';
  live.strictBuy = !row.trialOnly && confirmed.every(q => q.price <= live.strict);
  live.label = '观望';
}

function applyThresholds(items) {
  function cutoff(field, floor, anchor) {
    const scores = items.map(r => r[field]).filter(Number.isFinite);
    if (scores.length < 10) return anchor;
    // A soft cross-sectional reference complements fixed risk/return floors.
    return Math.max(floor, 0.55 * quantile(scores, 0.78) + 0.45 * anchor);
  }
  const buy = cutoff('score', -5, -5);
  const sell = cutoff('sellScore', 0, 2);
  for (const row of items) {
    const l = row.live;
    l.sell = !!l.sellReady && row.sellScore >= sell;
    l.buy = !l.sell && !!l.buyReady && row.score >= buy;
    l.active = l.buy || l.sell;
    l.qualified = l.buy;
    if (l.buy) l.label = l.limitOnly ? '限价买入' : '现价买入';
    if (l.sell) l.label = l.waitSell ? '限价卖出' : '现价卖出';
    if (l.buy) delete l.buyReason;
    if (l.sell) delete l.sellReason;
  }
  return { buy, sell };
}

function rankRecommendations(items, directional = false) {
  if (!directional) for (const row of items) row.score = composite(row);
  [...items].sort((a, b) => Number(!!b.live?.sell) - Number(!!a.live?.sell)
    || (a.live?.sell && b.live?.sell ? Number(!!a.live.waitSell) - Number(!!b.live.waitSell) : 0)
    || (b.sellScore ?? -Infinity) - (a.sellScore ?? -Infinity)
    || a.id.localeCompare(b.id)).forEach((row, index) => { row.sellRank = index + 1; });
  const tier = row => row.live?.buy ? (row.live.limitOnly ? 2 : 3) : row.live?.qualified ? 1 : 0;
  items.sort((a, b) => tier(b) - tier(a)
    || (b.score ?? -Infinity) - (a.score ?? -Infinity)
    || (b.live?.margin ?? -Infinity) - (a.live?.margin ?? -Infinity)
    || a.id.localeCompare(b.id));
  items.forEach((item, index) => {
    item.rank = index + 1;
  });
}

function buildStrategy(db, tax, now, market) {
  const percent = normalizeTax(tax);
  const dataset = getDatasetRow(db, 'moligod');
  const today = beijingIso(now).slice(0, 10);
  const dates = nextAfternoons(now);
  const directional = !!market?.profiles;
  const trade = directional ? { dates } : nextTrade(now);
  const spreads = buildLeaderboard(db, { dataset: 'moligod', tax: percent }, { now, windows: market?.windows });
  const byId = new Map(spreads.items.map(r => [r.id, { rate: r.net_rate, buy: r.low_mean, sell: r.high_mean }]));
  const forecasts = weeklyForecasts(db, dataset, today, calendarDay);
  const start = addDays(today, -56);
  const prices = loadPrices(db, dataset, start, addDays(today, -1));
  const retention = 1 - percent / 100;
  const items = loadItems(db, dataset.key).map(({ id, name }) => {
    const quotes = market?.recent.get(id) || [];
    const latest = quotes.at(-1);
    const currentBuy = latest && now - latest.ts <= 300000
      ? latest.price : null;
    const model = forecasts.get(id) || { points: [], checks: 0 };
    const history = market?.profiles?.get(id);
    const profile = history && now - history.checked <= 24 * 3600000 ? history : null;
    const row = analyze(prices.get(id) || [], today, retention, trade, market?.windows.get(id), currentBuy, model,
      directional ? { dates, profile, now } : null);
    row.spread = byId.get(id) || null;
    // Keep the weekly diagnostics intact. Only send chart fields for the longer leads.
    const points = model.points.filter(d => d.date > today).map((point, index) => {
      if (index < 7) return point;
      const { date, weekday, label, high, low, weekend, holiday, work, before, after, season } = point;
      return { date, weekday, label, high, low, weekend, holiday, work, before, after,
        season: season?.age === 0 ? season : undefined };
    });
    row.forecast = { ...model, points };
    if (market) row.live = signal(row, quotes, now, retention);
    if (directional) scoreSignals(row, profile, retention, quotes);
    return { id, name, ...row };
  });
  const thresholds = directional ? applyThresholds(items) : null;
  rankRecommendations(items, directional);
  return { today, trade, thresholds, spreadPeriod: spreads.period, tax: percent, cutoff: dataset.cutoff_date, updated: dataset.updated_at,
    asOf: beijingIso(now), items };
}

module.exports = { buildStrategy, analyze, nextTrade, buyDay, quantile, signal, scoreSignals, applyThresholds, rankRecommendations, calendarDay };

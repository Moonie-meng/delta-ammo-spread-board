'use strict';

const { eachDate, weekdayOf, weekdayName, isWeekend, countPeriod } = require('./dates');

const { quantile, tradeSide, referencePrice } = require('./trading-days');

/**
 * MOLIGOD 价差榜按买卖时段分别取中位数。保留 low_mean / high_mean 接口字段，
 * 使已有扣税、筛选、排序及导出逻辑继续使用同一组买卖参考价。
 */
function typicalSpreads({ items, prices, start, end, windows }) {
  const dates = eachDate(start, end);
  const sides = dates.map(tradeSide);
  const weekdays = sides.filter(s => s === 'buy').length;
  const weekend_days = sides.filter(s => s === 'sell').length;
  const ranked = [], missing = [];
  for (const item of items) {
    const daily = prices.get(item.id);
    const samples = windows.get(item.id);
    const buy = [], sell = [];
    let measured = 0;
    for (const date of dates) {
      const day = daily?.get(date);
      const point = referencePrice(date, day?.high, day?.low, samples?.get(date));
      if (point.reference === null) continue;
      (point.side === 'buy' ? buy : sell).push(point.reference);
      if (point.measured) measured++;
    }
    const total = weekdays + weekend_days;
    const used = buy.length + sell.length;
    if (!buy.length || !sell.length) {
      const reason = !buy.length && !sell.length ? '缺少有效买卖参考价'
        : !buy.length ? '缺少非假期工作日买价' : '缺少非调休周末卖价';
      missing.push({ ...item, reason, reason_code: 'MISSING_REFERENCE', missing_days: total - used });
      continue;
    }
    const cost = quantile(buy);
    const proceeds = quantile(sell);
    ranked.push({ ...item, low_mean: cost, high_mean: proceeds,
      diff: proceeds - cost, rate: (proceeds - cost) / cost * 100,
      weekdays, weekend_days, weekday_days_used: buy.length, weekend_days_used: sell.length,
      data_days: used, total_days: total, measured_days: measured, missing_days: total - used,
      partial: used < total });
  }
  missing.sort(nameCompare);
  return { ranked, missing };
}

/**
 * 历史快照和旧数据源排名算法（纯函数，原始精度，不四舍五入）
 *
 * 统计区间内每个自然日只取一条记录：
 *   A = 周六、周日每日最高价之和 ÷ 实际有效周末天数
 *   B = 周一至周五每日最低价之和 ÷ 实际有效工作日天数（满窗口时即区间内周末/工作日天数）
 *   每发均价差 = A - B
 *   价差率 = (A - B) ÷ B × 100%
 *
 * 严格按星期几分组，不使用“最高 N 天/最低 N 天”的排序挑值方式。
 * 数据不满窗口天数（如不足 30 天）但周末组与工作日组各有至少 1 个有效价格时仍纳入排名：
 * A、B 分母分别为实际有有效周末高价的天数与实际有有效工作日低价的天数，并用 partial / data_days 标注。
 * 缺失、空白、0、负数、非数字都视为无效，绝不用 0 填充；完全无记录或缺整组算不出 A/B 时列入 missing。
 */

function toNumericOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function isValidPrice(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function normalizePriceTable(prices) {
  if (!prices) return () => null;
  if (prices instanceof Map) {
    return (itemId, date) => {
      const item = prices.get(itemId) ?? prices.get(String(itemId));
      if (!item) return null;
      if (item instanceof Map) return item.get(date) ?? null;
      return item[date] ?? null;
    };
  }
  return (itemId, date) => {
    const item = prices[itemId] ?? prices[String(itemId)];
    if (!item) return null;
    return item[date] ?? null;
  };
}

function missingDateLabel(detail) {
  const lacks = [];
  if (detail.missing.includes('high')) lacks.push('最高价');
  if (detail.missing.includes('low')) lacks.push('最低价');
  return `${detail.date.slice(5)}（${lacks.length === 2 ? '无有效记录' : `缺${lacks.join('、')}`}）`;
}

function summarizeMissingDates(details) {
  const shown = details.slice(0, 6).map(missingDateLabel).join('、');
  return details.length > 6 ? `${shown} 等 ${details.length} 天` : shown;
}

function compareId(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return String(a).localeCompare(String(b), 'en');
}

function nameCompare(a, b) {
  return String(a.name).localeCompare(String(b.name), 'zh-CN') || compareId(a.id, b.id);
}

function compareRanked(sort) {
  if (sort === 'diff') {
    return (a, b) =>
      b.diff - a.diff ||
      b.rate - a.rate ||
      nameCompare(a, b);
  }
  if (sort === 'net_rate') {
    return (a, b) =>
      b.net_rate - a.net_rate ||
      b.net_diff - a.net_diff ||
      nameCompare(a, b);
  }
  if (sort === 'net_diff') {
    return (a, b) =>
      b.net_diff - a.net_diff ||
      b.net_rate - a.net_rate ||
      nameCompare(a, b);
  }
  return (a, b) =>
    b.rate - a.rate ||
    b.diff - a.diff ||
    nameCompare(a, b);
}

/**
 * @param {object} input
 * @param {Array<{id:string|number,name:string,caliber?:string|null,ammo_grade?:number|null}>} input.items
 * @param {Map|object} input.prices  itemId -> date -> {high, low}
 * @param {string} input.start YYYY-MM-DD
 * @param {string} input.end YYYY-MM-DD
 * @param {'rate'|'diff'} [input.sort]
 */
function computeRanking({ items, prices, start, end, sort = 'rate' }) {
  const dates = eachDate(start, end);
  const counts = countPeriod(start, end);
  const getPrice = normalizePriceTable(prices);

  const ranked = [];
  const missing = [];

  for (const rawItem of items) {
    const id = String(rawItem.id);
    const name = String(rawItem.name);
    const base = {
      id,
      name,
      caliber: rawItem.caliber ?? null,
      ammo_grade: rawItem.ammo_grade === null || rawItem.ammo_grade === undefined
        ? null
        : Number(rawItem.ammo_grade),
    };

    const missingDetails = [];
    let anyRecord = false;
    let weekendHighSum = 0;
    let weekdayLowSum = 0;
    let validWeekendHighCount = 0;
    let validWeekdayLowCount = 0;
    let zeroWeekdayLowCount = 0;

    for (const date of dates) {
      const rec = getPrice(id, date);
      const weekend = isWeekend(date);
      if (rec === null || rec === undefined) {
        missingDetails.push({ date, missing: ['high', 'low'] });
        continue;
      }

      const high = toNumericOrNull(rec.high);
      const low = toNumericOrNull(rec.low);
      if (high !== null || low !== null) anyRecord = true;

      const highValid = isValidPrice(high);
      const lowValid = isValidPrice(low);

      if (weekend) {
        if (highValid) {
          weekendHighSum += high;
          validWeekendHighCount += 1;
        }
      } else {
        if (low === 0) zeroWeekdayLowCount += 1;
        if (lowValid) {
          weekdayLowSum += low;
          validWeekdayLowCount += 1;
        }
      }

      if (!highValid || !lowValid) {
        const missingFields = [];
        if (!highValid) missingFields.push('high');
        if (!lowValid) missingFields.push('low');
        missingDetails.push({ date, missing: missingFields });
      }
    }

    const fail = (reason_code, reason, extra = {}) => {
      missing.push({
        ...base,
        reason_code,
        reason,
        missing_days: missingDetails.length,
        missing_details: missingDetails.slice(0, 40),
        ...extra,
      });
    };

    if (counts.weekend_days === 0) {
      fail('NO_WEEKEND', '统计期内没有周六、周日，无法计算周末高价均值 A');
      continue;
    }
    if (counts.weekdays === 0) {
      fail('NO_WEEKDAY', '统计期内没有周一至周五，无法计算工作日低价均值 B');
      continue;
    }
    if (!anyRecord) {
      fail('NO_RECORDS', '统计期内没有任何行情记录');
      continue;
    }
    if (validWeekendHighCount === 0) {
      fail(
        'MISSING_WEEKEND_HIGH',
        `缺少周末最高价数据，无法计算 A（窗口内 ${counts.weekend_days} 个周末日均无有效最高价）` +
          (missingDetails.length ? `：${summarizeMissingDates(missingDetails)}` : '')
      );
      continue;
    }
    if (validWeekdayLowCount === 0) {
      if (zeroWeekdayLowCount > 0) {
        fail('ZERO_LOW_MEAN', '周一至周五低价均值 B 为 0，价差率无法计算');
      } else {
        fail(
          'MISSING_WEEKDAY_LOW',
          `缺少周一至周五最低价数据，无法计算 B（窗口内 ${counts.weekdays} 个工作日均无有效最低价）` +
            (missingDetails.length ? `：${summarizeMissingDates(missingDetails)}` : '')
        );
      }
      continue;
    }

    // 数据不足窗口天数也入榜：分母取实际有有效价格的天数（完整数据时即等于日历周末/工作日天数）
    const A = weekendHighSum / validWeekendHighCount;
    const B = weekdayLowSum / validWeekdayLowCount;
    if (!(B > 0)) {
      fail('ZERO_LOW_MEAN', '周一至周五低价均值 B 为 0，价差率无法计算');
      continue;
    }
    const dataDays = validWeekendHighCount + validWeekdayLowCount;

    ranked.push({
      ...base,
      rank: 0,
      low_mean: B,
      high_mean: A,
      diff: A - B,
      rate: ((A - B) / B) * 100,
      weekend_high_sum: weekendHighSum,
      weekday_low_sum: weekdayLowSum,
      weekend_days: counts.weekend_days,
      weekdays: counts.weekdays,
      weekend_days_used: validWeekendHighCount,
      weekday_days_used: validWeekdayLowCount,
      data_days: dataDays,
      partial: validWeekendHighCount < counts.weekend_days || validWeekdayLowCount < counts.weekdays,
      missing_days: missingDetails.length,
      complete_days: dates.length - missingDetails.length,
      total_days: dates.length,
    });
  }

  ranked.sort(compareRanked(sort));
  ranked.forEach((row, index) => {
    row.rank = index + 1;
  });
  missing.sort(nameCompare);

  return {
    ranked,
    missing,
    period: {
      start,
      end,
      days: counts.days,
      weekdays: counts.weekdays,
      weekend_days: counts.weekend_days,
    },
  };
}

/** 供图表/导出使用：某型号在区间内逐日序列（缺失日保留 null，不补 0） */
function buildSeries({ itemId, prices, start, end }) {
  const getPrice = normalizePriceTable(prices);
  const dates = eachDate(start, end);
  let completeDays = 0;
  let daysWithAny = 0;
  const series = dates.map((date) => {
    const rec = getPrice(itemId, date);
    const highRaw = rec ? toNumericOrNull(rec.high) : null;
    const lowRaw = rec ? toNumericOrNull(rec.low) : null;
    const high = isValidPrice(highRaw) ? highRaw : null;
    const low = isValidPrice(lowRaw) ? lowRaw : null;
    const weekend = isWeekend(date);
    const complete = high !== null && low !== null;
    if (complete) completeDays += 1;
    if (high !== null || low !== null) daysWithAny += 1;
    return {
      date,
      weekday: weekdayName(date),
      weekday_index: weekdayOf(date),
      is_weekend: weekend,
      high,
      low,
      complete,
      participates: weekend ? (high !== null ? 'high' : null) : (low !== null ? 'low' : null),
    };
  });
  return { series, complete_days: completeDays, days_with_any: daysWithAny };
}

module.exports = {
  computeRanking,
  typicalSpreads,
  buildSeries,
  compareRanked,
  isValidPrice,
  toNumericOrNull,
  compareId,
};

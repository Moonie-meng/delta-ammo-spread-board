'use strict';

// 纯日期工具：只处理 YYYY-MM-DD 自然日，不依赖运行机器的本地时区。

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const MS_PER_DAY = 86400000;

function parseDateParts(dateStr) {
  if (typeof dateStr !== 'string') return null;
  const m = DATE_RE.exec(dateStr.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, date };
}

function isValidDate(dateStr) {
  return parseDateParts(dateStr) !== null;
}

function formatUtcDate(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(dateStr, delta) {
  const p = parseDateParts(dateStr);
  if (!p) throw new RangeError(`无效日期：${dateStr}`);
  const d = new Date(p.date.getTime() + delta * MS_PER_DAY);
  return formatUtcDate(d);
}

function diffDays(start, end) {
  const a = parseDateParts(start);
  const b = parseDateParts(end);
  if (!a || !b) throw new RangeError('无效日期');
  return Math.round((b.date.getTime() - a.date.getTime()) / MS_PER_DAY);
}

function eachDate(start, end) {
  if (!isValidDate(start) || !isValidDate(end)) throw new RangeError('无效日期');
  const n = diffDays(start, end);
  if (n < 0) return [];
  const out = [];
  for (let i = 0; i <= n; i += 1) out.push(addDays(start, i));
  return out;
}

/** 0=周一 ... 5=周六, 6=周日 */
function weekdayOf(dateStr) {
  const p = parseDateParts(dateStr);
  if (!p) throw new RangeError(`无效日期：${dateStr}`);
  const jsDay = p.date.getUTCDay(); // 0=周日
  return jsDay === 0 ? 6 : jsDay - 1;
}

function isWeekend(dateStr) {
  return weekdayOf(dateStr) >= 5;
}

function weekdayName(dateStr) {
  return WEEKDAY_NAMES[weekdayOf(dateStr)];
}

function countPeriod(start, end) {
  const dates = eachDate(start, end);
  let weekendDays = 0;
  for (const d of dates) {
    if (isWeekend(d)) weekendDays += 1;
  }
  return {
    days: dates.length,
    weekdays: dates.length - weekendDays,
    weekend_days: weekendDays,
  };
}

function defaultRange(end, days = 30) {
  return { start: addDays(end, -(days - 1)), end };
}

module.exports = {
  DATE_RE,
  WEEKDAY_NAMES,
  MS_PER_DAY,
  parseDateParts,
  isValidDate,
  addDays,
  diffDays,
  eachDate,
  weekdayOf,
  isWeekend,
  weekdayName,
  countPeriod,
  defaultRange,
};

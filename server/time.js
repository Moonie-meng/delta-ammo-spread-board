'use strict';

// 北京时间为 UTC+8，全年无夏令时。服务端统一用 UTC 存储时间戳，
// 在需要“按北京时间划分自然日”时显式加 8 小时再取日期。

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

function toDate(input = new Date()) {
  if (input instanceof Date) return input;
  return new Date(input);
}

/** 返回北京时间自然日 YYYY-MM-DD */
function beijingDate(input = new Date()) {
  const d = toDate(input);
  if (Number.isNaN(d.getTime())) throw new RangeError('无效时间');
  return new Date(d.getTime() + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

/** 返回北京时间 ISO 字符串，例如 2026-12-29T14:35:02+08:00 */
function beijingIso(input = new Date()) {
  const d = toDate(input);
  return `${new Date(d.getTime() + BEIJING_OFFSET_MS).toISOString().slice(0, 19)}+08:00`;
}

/** 返回北京时间可读字符串，例如 2026-12-29 14:35:02 */
function beijingDateTime(input = new Date()) {
  const d = toDate(input);
  return new Date(d.getTime() + BEIJING_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

/** 北京时间的昨天（也是“最近 30 个完整自然日”的默认截止日） */
function yesterdayBeijing(input = new Date()) {
  const d = toDate(input);
  return new Date(d.getTime() + BEIJING_OFFSET_MS - 86400000).toISOString().slice(0, 10);
}

/** Unix 秒 -> 北京时间自然日 */
function beijingDateFromUnix(seconds) {
  return beijingDate(new Date(Number(seconds) * 1000));
}

module.exports = {
  BEIJING_OFFSET_MS,
  beijingDate,
  beijingIso,
  beijingDateTime,
  yesterdayBeijing,
  beijingDateFromUnix,
};

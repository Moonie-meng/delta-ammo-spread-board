'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { addDays, weekdayName } = require('./dates');
const { withTransaction, getMeta, setMeta } = require('./db');

// 用户提供的快照固定覆盖 2026-11-30 至 2026-12-29；原始日期只含 "MM-DD 周X"，
// 以快照截止日倒推年份，并逐条校验月日与星期标签，避免跨年歧义。
const SNAPSHOT_ANCHOR_END = '2026-12-29';
const SNAPSHOT_SOURCE_FILE = '三角洲子弹30天价差榜.html';
const SNAPSHOT_SOURCE_URL = 'https://orzice.com/v/ammo';

function decodeHtmlEntities(input) {
  return String(input)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseSnapshotHtml(html) {
  const match = /const\s+rows\s*=\s*(\[[\s\S]*?\]);/.exec(html);
  if (!match) throw new Error('快照文件中未找到 const rows 数组');

  let rows;
  try {
    rows = JSON.parse(match[1]);
  } catch (err) {
    throw new Error(`const rows 不是合法 JSON：${err.message}`);
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('const rows 为空或格式不正确');
  }

  const items = [];
  const dailyPrices = [];
  const seenIds = new Set();
  const allDates = new Set();
  let canonicalDates = null;

  for (const row of rows) {
    if (!row || !Array.isArray(row.dates) || !Array.isArray(row.hi) || !Array.isArray(row.lo)) {
      throw new Error(`型号 ${row && row.name} 缺少 dates/hi/lo 数组`);
    }
    if (row.hi.length !== row.dates.length || row.lo.length !== row.dates.length) {
      throw new Error(`型号 ${row.name} 的 dates/hi/lo 长度不一致`);
    }
    const id = String(row.id);
    if (!id || seenIds.has(id)) throw new Error(`物品编号缺失或重复：${id}`);
    seenIds.add(id);

    const n = row.dates.length;
    const dates = row.dates.map((label, index) => {
      const date = addDays(SNAPSHOT_ANCHOR_END, index - (n - 1));
      const m = /^(\d{2}-\d{2})\s*(周[一二三四五六日])$/.exec(String(label).trim());
      if (!m) throw new Error(`无法识别日期标签：${label}`);
      if (m[1] !== date.slice(5) || m[2] !== weekdayName(date)) {
        throw new Error(`日期标签与 2026 年日历不一致：${label} -> ${date} ${weekdayName(date)}`);
      }
      return date;
    });

    if (!canonicalDates) canonicalDates = dates;
    for (const date of dates) allDates.add(date);

    items.push({
      id,
      name: String(row.name).trim(),
      source_url: `https://orzice.com/v/info/${encodeURIComponent(id)}`,
    });

    for (let i = 0; i < n; i += 1) {
      // 仅读取 hi/lo 原始数组；旧文件里的 gap / high / low 是旧算法结果，直接忽略。
      const high = Number(row.hi[i]);
      const low = Number(row.lo[i]);
      if (!Number.isFinite(high) || !Number.isFinite(low) || high <= 0 || low <= 0) {
        continue; // 无效值不写入，后续按缺失处理，绝不用 0 填充
      }
      dailyPrices.push({
        item_id: id,
        date: dates[i],
        high,
        low,
      });
    }
  }

  // 提取旧页面中“需登录后读取”的缺失型号链接
  const missing = [];
  const linkRe = /<a\s+href="https:\/\/orzice\.com\/v\/info\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g;
  let link;
  while ((link = linkRe.exec(html)) !== null) {
    const id = String(link[1]);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const name = decodeHtmlEntities(link[2].replace(/<[^>]+>/g, '')).trim();
    if (!name) continue;
    missing.push({
      id,
      name,
      source_url: `https://orzice.com/v/info/${encodeURIComponent(id)}`,
    });
  }

  const sortedDates = [...allDates].sort();
  return {
    items,
    missing,
    dailyPrices,
    dates: sortedDates,
    start_date: sortedDates[0],
    end_date: sortedDates[sortedDates.length - 1],
    complete_rows: rows.length,
    source_hash: crypto.createHash('sha256').update(html, 'utf8').digest('hex'),
  };
}

function deleteDataset(db, key) {
  db.prepare('DELETE FROM daily_prices WHERE dataset_key = ?').run(key);
  db.prepare('DELETE FROM items WHERE dataset_key = ?').run(key);
  db.prepare('DELETE FROM datasets WHERE key = ?').run(key);
}

function seedSnapshot(db, { sourcePath, force = false, now = new Date() } = {}) {
  const html = fs.readFileSync(sourcePath, 'utf8');
  const parsed = parseSnapshotHtml(html);
  const nowIso = now.toISOString();
  const existing = db.prepare('SELECT key, meta_json FROM datasets WHERE key = ?').get('snapshot');
  const previousHash = getMeta(db, 'snapshot_source_hash');

  if (existing && !force && previousHash === parsed.source_hash) {
    const counts = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM items WHERE dataset_key = 'snapshot') AS items,
           (SELECT COUNT(*) FROM daily_prices WHERE dataset_key = 'snapshot') AS prices`
      )
      .get();
    if (Number(counts.items) > 0) {
      return {
        seeded: false,
        items: Number(counts.items),
        missing: parsed.missing.length,
        daily_prices: Number(counts.prices),
        start_date: parsed.start_date,
        end_date: parsed.end_date,
        source_hash: parsed.source_hash,
      };
    }
  }

  const meta = {
    source_file: SNAPSHOT_SOURCE_FILE,
    source_hash: parsed.source_hash,
    snapshot_anchor_end: SNAPSHOT_ANCHOR_END,
    complete_rows: parsed.complete_rows,
    missing_rows: parsed.missing.length,
    start_date: parsed.start_date,
    end_date: parsed.end_date,
    note: '由 const rows 原始数组重新计算；旧 gap/high/low 字段未参与。',
  };

  withTransaction(db, () => {
    deleteDataset(db, 'snapshot');
    db.prepare(
      `INSERT INTO datasets
        (key, label, mode, source_name, source_url, description, price_basis,
         sampling_interval_minutes, created_at, updated_at, cutoff_date, meta_json)
       VALUES ('snapshot', '历史快照', 'snapshot', ?, ?, ?, 'daily_extreme', NULL, ?, ?, ?, ?)`
    ).run(
      '小涛查 / 三角洲数据帝（用户提供的历史快照）',
      SNAPSHOT_SOURCE_URL,
      '读取《三角洲子弹30天价差榜.html》的 const rows 原始数组，按新公式重新计算；旧 gap/high/low 字段不参与排名。非实时行情。',
      nowIso,
      nowIso,
      parsed.end_date,
      JSON.stringify(meta)
    );

    const insertItem = db.prepare(
      `INSERT INTO items (dataset_key, item_id, name, caliber, ammo_grade, source_url, in_source)
       VALUES ('snapshot', ?, ?, NULL, NULL, ?, 1)`
    );
    for (const item of parsed.items) {
      insertItem.run(item.id, item.name, item.source_url);
    }
    for (const item of parsed.missing) {
      insertItem.run(item.id, item.name, item.source_url);
    }

    const insertPrice = db.prepare(
      `INSERT INTO daily_prices (dataset_key, item_id, date, high, low, source, updated_at)
       VALUES ('snapshot', ?, ?, ?, ?, 'snapshot', ?)`
    );
    for (const p of parsed.dailyPrices) {
      insertPrice.run(p.item_id, p.date, p.high, p.low, nowIso);
    }
    setMeta(db, 'snapshot_source_hash', parsed.source_hash);
    setMeta(db, 'snapshot_seeded_at', nowIso);
  });

  return {
    seeded: true,
    items: parsed.items.length,
    missing: parsed.missing.length,
    daily_prices: parsed.dailyPrices.length,
    start_date: parsed.start_date,
    end_date: parsed.end_date,
    source_hash: parsed.source_hash,
  };
}

function ensureSnapshotSeeded(db, { sourcePath, now = new Date(), logger = console } = {}) {
  const result = seedSnapshot(db, { sourcePath, force: false, now });
  if (result.seeded && logger) {
    logger.log(
      `[snapshot] 已载入历史快照：${result.items} 款完整 + ${result.missing} 款缺失，` +
        `${result.daily_prices} 条日线，区间 ${result.start_date} ~ ${result.end_date}`
    );
  }
  return result;
}

module.exports = {
  SNAPSHOT_ANCHOR_END,
  SNAPSHOT_SOURCE_FILE,
  parseSnapshotHtml,
  seedSnapshot,
  ensureSnapshotSeeded,
  deleteDataset,
};

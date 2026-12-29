'use strict';

const { isValidDate } = require('./dates');
const { withTransaction, setMeta } = require('./db');

class CsvImportError extends Error {
  constructor(message, { status = 400, code = 'CSV_ERROR', details = null } = {}) {
    super(message);
    this.name = 'CsvImportError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const COLUMN_ALIASES = {
  date: ['日期', 'date', '交易日期', '自然日'],
  item_id: ['物品编号', 'item_id', 'itemid', 'id', '编号', '物品id', '物品_id'],
  name: ['子弹型号', '型号', '物品名称', '子弹名称', 'name', 'item_name'],
  high: ['每日最高价', '最高价', 'high', 'hi', '日最高价', '采样最高价'],
  low: ['每日最低价', '最低价', 'low', 'lo', '日最低价', '采样最低价'],
  caliber: ['口径', 'caliber'],
  ammo_grade: ['弹药等级', '等级', 'ammo_grade', 'grade', '品质'],
};

const REQUIRED_COLUMNS = ['date', 'item_id', 'name', 'high', 'low'];
const COLUMN_LABELS = {
  date: '日期',
  item_id: '物品编号',
  name: '子弹型号',
  high: '每日最高价',
  low: '每日最低价',
};

function normalizeHeader(value) {
  return String(value)
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

const ALIAS_LOOKUP = (() => {
  const map = new Map();
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    for (const alias of aliases) {
      map.set(normalizeHeader(alias), field);
      if (alias.toLowerCase() !== alias) map.set(alias.toLowerCase(), field);
    }
  }
  return map;
})();

function parseDelimited(text, delimiter) {
  const input = String(text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"' && field === '') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 2;
      else i += 1;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      continue;
    }
    field += ch;
    i += 1;
  }

  if (inQuotes) {
    throw new CsvImportError('CSV 中存在未闭合的双引号', { status: 400, code: 'CSV_MALFORMED' });
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }
  return rows;
}

function detectDelimiter(text) {
  let best = ',';
  let bestCols = 0;
  for (const candidate of [',', '\t', ';']) {
    try {
      const rows = parseDelimited(text, candidate);
      const cols = rows[0] ? rows[0].length : 0;
      if (cols > bestCols) {
        best = candidate;
        bestCols = cols;
      }
    } catch {
      // 尝试下一个分隔符
    }
  }
  if (bestCols < 2) {
    throw new CsvImportError('CSV 至少需要两列（表头 + 数据）', { status: 400, code: 'CSV_MALFORMED' });
  }
  return best;
}

function normalizeDateCell(raw) {
  const s = String(raw).trim();
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (!m) return null;
  const iso = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return isValidDate(iso) ? iso : null;
}

function parsePositivePrice(raw) {
  const s = String(raw).trim().replace(/[,，\s]/g, '');
  if (!s) return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseGradeCell(raw) {
  const s = String(raw).trim();
  if (s === '') return { ok: true, value: null };
  if (!/^\d+$/.test(s)) return { ok: false, value: null };
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > 6) return { ok: false, value: null };
  return { ok: true, value: n };
}

function parseDailyCsv(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new CsvImportError('CSV 内容为空', { status: 400, code: 'CSV_EMPTY' });
  }
  const delimiter = detectDelimiter(text);
  let rawRows;
  try {
    rawRows = parseDelimited(text, delimiter);
  } catch (err) {
    if (err instanceof CsvImportError) throw err;
    throw new CsvImportError(`CSV 解析失败：${err.message}`, { status: 400, code: 'CSV_MALFORMED' });
  }
  if (rawRows.length < 2) {
    throw new CsvImportError('CSV 只有表头，没有数据行', { status: 400, code: 'CSV_NO_ROWS' });
  }

  const header = rawRows[0].map(normalizeHeader);
  const columnIndex = {};
  for (let i = 0; i < header.length; i += 1) {
    const field = ALIAS_LOOKUP.get(header[i]);
    if (!field) continue;
    if (columnIndex[field] !== undefined) {
      throw new CsvImportError(`CSV 表头存在重复列：${COLUMN_LABELS[field] || field}`, {
        status: 400,
        code: 'CSV_BAD_HEADER',
      });
    }
    columnIndex[field] = i;
  }

  const missingColumns = REQUIRED_COLUMNS.filter((field) => columnIndex[field] === undefined);
  if (missingColumns.length > 0) {
    throw new CsvImportError(
      `CSV 缺少必需列：${missingColumns.map((f) => COLUMN_LABELS[f]).join('、')}。` +
        '必需列为：日期、物品编号、子弹型号、每日最高价、每日最低价；可选列：口径、弹药等级。',
      { status: 400, code: 'CSV_MISSING_COLUMNS', details: { missing_columns: missingColumns } }
    );
  }

  const cell = (row, field) => {
    const idx = columnIndex[field];
    return idx === undefined || idx >= row.length ? '' : row[idx];
  };

  const records = [];
  const errors = [];
  const seen = new Map();
  let duplicateRows = 0;
  let totalRows = 0;

  for (let r = 1; r < rawRows.length; r += 1) {
    const row = rawRows[r];
    totalRows += 1;
    const rowNo = r + 1;

    if (row.length > header.length && row.slice(header.length).some((v) => v.trim() !== '')) {
      errors.push({ row: rowNo, message: '列数多于表头，已跳过' });
      continue;
    }

    const date = normalizeDateCell(cell(row, 'date'));
    if (!date) {
      errors.push({ row: rowNo, message: `日期无效：“${cell(row, 'date').trim()}”（应为 YYYY-MM-DD）` });
      continue;
    }
    const itemId = String(cell(row, 'item_id')).trim();
    if (!itemId) {
      errors.push({ row: rowNo, message: '物品编号为空' });
      continue;
    }
    if (itemId.length > 64) {
      errors.push({ row: rowNo, message: '物品编号超过 64 个字符' });
      continue;
    }
    const name = String(cell(row, 'name')).trim();
    if (!name) {
      errors.push({ row: rowNo, message: '子弹型号为空' });
      continue;
    }
    if (name.length > 120) {
      errors.push({ row: rowNo, message: '子弹型号超过 120 个字符' });
      continue;
    }

    const highRaw = String(cell(row, 'high')).trim();
    const lowRaw = String(cell(row, 'low')).trim();
    const high = parsePositivePrice(highRaw);
    const low = parsePositivePrice(lowRaw);
    if (high === null || low === null) {
      errors.push({
        row: rowNo,
        message: `最高价/最低价必须为正数（当前：最高价“${highRaw}”，最低价“${lowRaw}”）；缺失值不能用 0 代替`,
      });
      continue;
    }
    if (high < low) {
      errors.push({ row: rowNo, message: `最高价 ${high} 小于最低价 ${low}` });
      continue;
    }

    const caliberRaw = columnIndex.caliber === undefined ? '' : String(cell(row, 'caliber')).trim();
    if (caliberRaw.length > 40) {
      errors.push({ row: rowNo, message: '口径超过 40 个字符' });
      continue;
    }
    const gradeParsed = columnIndex.ammo_grade === undefined
      ? { ok: true, value: null }
      : parseGradeCell(cell(row, 'ammo_grade'));
    if (!gradeParsed.ok) {
      errors.push({
        row: rowNo,
        message: `弹药等级必须为 0~6 的整数（当前：“${String(cell(row, 'ammo_grade')).trim()}”）`,
      });
      continue;
    }

    const key = `${itemId}\u0000${date}`;
    const prev = seen.get(key);
    if (prev) {
      if (prev.high === high && prev.low === low) {
        duplicateRows += 1;
      } else {
        errors.push({
          row: rowNo,
          message: `文件内 ${itemId} 在 ${date} 重复出现且价格冲突，保留首次出现的行`,
        });
      }
      continue;
    }

    const record = {
      date,
      item_id: itemId,
      name,
      high,
      low,
      caliber: caliberRaw || null,
      ammo_grade: gradeParsed.value,
      row: rowNo,
    };
    seen.set(key, record);
    records.push(record);
  }

  return { records, errors, totalRows, duplicateRows, header, columnIndex };
}

function ensureCsvDataset(db, nowIso) {
  db.prepare(
    `INSERT INTO datasets
      (key, label, mode, source_name, source_url, description, price_basis,
       sampling_interval_minutes, created_at, updated_at, cutoff_date, meta_json)
     VALUES ('csv', 'CSV 导入', 'csv', '用户导入的 CSV 历史日线', NULL, ?, 'daily_extreme', NULL, ?, ?, NULL, '{}')
     ON CONFLICT(key) DO UPDATE SET
       label = excluded.label,
       mode = excluded.mode,
       source_name = excluded.source_name,
       description = excluded.description,
       price_basis = 'daily_extreme'`
  ).run(
    '通过 CSV 导入的每日最高价/最低价（历史数据）。重复导入同一文件不会产生重复记录；修正后的有效价格会更新对应日线。',
    nowIso,
    nowIso
  );
}

function importCsvToDb(db, text, { filename = null, now = new Date() } = {}) {
  const parsed = parseDailyCsv(text);
  const nowIso = now.toISOString();

  if (parsed.records.length === 0) {
    throw new CsvImportError(
      `CSV 中没有可导入的有效行（共 ${parsed.totalRows} 行，${parsed.errors.length} 行被跳过）`,
      {
        status: 422,
        code: 'CSV_NO_VALID_ROWS',
        details: {
          total_rows: parsed.totalRows,
          error_count: parsed.errors.length,
          errors: parsed.errors.slice(0, 100),
        },
      }
    );
  }

  const safeFilename = filename ? String(filename).slice(0, 200) : null;
  const summary = {
    inserted: 0,
    updated: 0,
    unchanged: 0,
    duplicate_rows: parsed.duplicateRows,
  };
  const validItemIds = new Set(parsed.records.map((r) => r.item_id));

  withTransaction(db, () => {
    ensureCsvDataset(db, nowIso);

    const selectExisting = db.prepare(
      `SELECT high, low FROM daily_prices WHERE dataset_key = 'csv' AND item_id = ? AND date = ?`
    );
    const insertPrice = db.prepare(
      `INSERT INTO daily_prices (dataset_key, item_id, date, high, low, source, updated_at)
       VALUES ('csv', ?, ?, ?, ?, 'csv', ?)`
    );
    const updatePrice = db.prepare(
      `UPDATE daily_prices SET high = ?, low = ?, source = 'csv', updated_at = ?
       WHERE dataset_key = 'csv' AND item_id = ? AND date = ?`
    );
    const upsertItem = db.prepare(
      `INSERT INTO items (dataset_key, item_id, name, caliber, ammo_grade, source_url, in_source)
       VALUES ('csv', ?, ?, ?, ?, NULL, 1)
       ON CONFLICT(dataset_key, item_id) DO UPDATE SET
         name = excluded.name,
         caliber = CASE
           WHEN excluded.caliber IS NOT NULL AND excluded.caliber <> '' THEN excluded.caliber
           ELSE items.caliber
         END,
         ammo_grade = COALESCE(excluded.ammo_grade, items.ammo_grade),
         in_source = 1`
    );

    for (const record of parsed.records) {
      upsertItem.run(record.item_id, record.name, record.caliber, record.ammo_grade);
      const existing = selectExisting.get(record.item_id, record.date);
      if (!existing) {
        insertPrice.run(record.item_id, record.date, record.high, record.low, nowIso);
        summary.inserted += 1;
      } else if (Number(existing.high) === record.high && Number(existing.low) === record.low) {
        summary.unchanged += 1;
      } else {
        updatePrice.run(record.high, record.low, nowIso, record.item_id, record.date);
        summary.updated += 1;
      }
    }

    const bounds = db
      .prepare(
        `SELECT MIN(date) AS min_date, MAX(date) AS max_date, COUNT(DISTINCT item_id) AS item_count
         FROM daily_prices WHERE dataset_key = 'csv'`
      )
      .get();
    db.prepare(
      `UPDATE datasets
       SET cutoff_date = ?, updated_at = ?, meta_json = ?
       WHERE key = 'csv'`
    ).run(
      bounds.max_date,
      nowIso,
      JSON.stringify({
        last_import_at: nowIso,
        last_filename: safeFilename,
        last_summary: { ...summary, accepted_rows: parsed.records.length },
      })
    );
    setMeta(db, 'csv_last_import_at', nowIso);
  });

  const bounds = db
    .prepare(
      `SELECT MIN(date) AS min_date, MAX(date) AS max_date, COUNT(DISTINCT item_id) AS item_count
       FROM daily_prices WHERE dataset_key = 'csv'`
    )
    .get();

  return {
    ok: true,
    dataset: 'csv',
    filename: safeFilename,
    total_rows: parsed.totalRows,
    accepted_rows: parsed.records.length,
    inserted: summary.inserted,
    updated: summary.updated,
    unchanged: summary.unchanged,
    duplicate_rows: summary.duplicate_rows,
    skipped_rows: parsed.errors.length,
    error_count: parsed.errors.length,
    errors: parsed.errors.slice(0, 100),
    items_in_file: validItemIds.size,
    dataset_items: Number(bounds.item_count),
    date_start: bounds.min_date,
    date_end: bounds.max_date,
    cutoff_date: bounds.max_date,
    updated_at: nowIso,
  };
}

function clearCsvDataset(db) {
  return withTransaction(db, () => {
    const prices = db.prepare(`DELETE FROM daily_prices WHERE dataset_key = 'csv'`).run();
    const items = db.prepare(`DELETE FROM items WHERE dataset_key = 'csv'`).run();
    const ds = db.prepare(`DELETE FROM datasets WHERE key = 'csv'`).run();
    return {
      removed_prices: Number(prices.changes),
      removed_items: Number(items.changes),
      removed_dataset: Number(ds.changes),
    };
  });
}

function safeTextCell(value) {
  let s = String(value ?? '');
  // 防止 CSV 公式注入：文本单元格若以 = + - @ 开头，前置单引号（价格等数值列不走此函数）
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return s;
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? '是' : '否';
  const s = String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(header, rows) {
  const lines = [header.map(csvEscape).join(',')];
  for (const row of rows) lines.push(row.map(csvEscape).join(','));
  // UTF-8 BOM + CRLF：Excel 打开中文不乱码
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function datasetNatureLabel(dataset) {
  if (dataset.mode === 'snapshot') return '历史快照（非实时）';
  if (dataset.mode === 'csv') return 'CSV 导入（历史日线）';
  if (dataset.mode === 'moligod') {
    const minutes = Number(dataset.sampling_interval_minutes) || 360;
    const intervalLabel = minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
    return `MOLIGOD 聚合日线（非本站采样，每 ${intervalLabel}同步，仅本地参考）`;
  }
  return `自动采集（定时采样，间隔 ${dataset.sampling_interval_minutes || '?'} 分钟；采样最高/最低价）`;
}

function buildLeaderboardCsv(data) {
  const sampled = data.dataset.price_basis === 'sampled_extreme';
  const taxEnabled = Boolean(data.tax && data.tax.enabled);
  const taxPercent = taxEnabled ? Number(data.tax.percent) : 0;
  const header = taxEnabled
    ? [
        '排名', '物品编号', '子弹型号',
        sampled ? '周一至周五采样最低价均值(B·买入成本)' : '周一至周五最低价均值(B·买入成本)',
        `周末税后到手均值(扣税${taxPercent}%)`,
        '每发净价差', '净价差率(%)',
        '口径', '弹药等级', '统计开始', '统计结束', '工作日天数', '周末天数', '数据性质',
        sampled ? '原周末采样高价均值(A)' : '原周末高价均值(A)', '原毛价差率(%)', '每发扣税额',
        '有效数据天数', '数据备注',
      ]
    : [
        '排名', '物品编号', '子弹型号',
        sampled ? '周一至周五采样最低价均值(B)' : '周一至周五最低价均值(B)',
        sampled ? '周末采样最高价均值(A)' : '周末最高价均值(A)',
        '每发均价差(A-B)', '价差率(%)',
        '口径', '弹药等级', '统计开始', '统计结束', '工作日天数', '周末天数', '数据性质',
        '有效数据天数', '数据备注',
      ];
  const typical = data.dataset.mode === 'moligod';
  if (typical) {
    header[3] = '工作日买价中位数(B)';
    header[4] = taxEnabled ? `周末税后到手中位数(扣税${taxPercent}%)` : '周末卖价中位数(A)';
    if (taxEnabled) header[14] = '周末卖价中位数(A)';
    else header[5] = '每发价差(A-B)';
  }
  const nature = datasetNatureLabel(data.dataset);
  const windowDays = Number(data.period && data.period.days) || 0;
  const rows = data.items.map((item) => {
    const usedDays = item.data_days !== undefined && item.data_days !== null
      ? item.data_days
      : windowDays;
    const dayNote = typical ? `有效 ${usedDays}/${item.total_days} 天，其中时段采样 ${item.measured_days} 天` : item.partial ? `仅 ${usedDays}/${windowDays} 天数据` : '满窗口数据';
    const commonTail = [
      item.caliber ? safeTextCell(item.caliber) : '',
      item.ammo_grade === null || item.ammo_grade === undefined ? '' : item.ammo_grade,
      data.period.start,
      data.period.end,
      item.weekdays ?? data.period.weekdays,
      item.weekend_days ?? data.period.weekend_days,
      nature,
    ];
    if (taxEnabled) {
      const netHigh = item.net_high_mean !== undefined ? item.net_high_mean : item.high_mean;
      const netDiff = item.net_diff !== undefined ? item.net_diff : netHigh - item.low_mean;
      const netRate = item.net_rate !== undefined ? item.net_rate : (netDiff / item.low_mean) * 100;
      return [
        item.rank,
        safeTextCell(item.id),
        safeTextCell(item.name),
        item.low_mean,
        netHigh,
        netDiff,
        netRate,
        ...commonTail,
        item.high_mean,
        item.rate,
        item.high_mean - netHigh,
        usedDays,
        dayNote,
      ];
    }
    return [
      item.rank,
      safeTextCell(item.id),
      safeTextCell(item.name),
      item.low_mean,
      item.high_mean,
      item.diff,
      item.rate,
      ...commonTail,
      usedDays,
      dayNote,
    ];
  });
  return toCsv(header, rows);
}

function buildDailyCsv(dailyRows, sampled = false) {
  const header = [
    '日期',
    '星期',
    '物品编号',
    '子弹型号',
    sampled ? '采样最高价' : '每日最高价',
    sampled ? '采样最低价' : '每日最低价',
    '是否周末',
    '参与计算价格',
    '口径',
    '弹药等级',
  ];
  const rows = dailyRows.map((r) => [
    r.date,
    r.weekday,
    safeTextCell(r.item_id),
    safeTextCell(r.name),
    r.high,
    r.low,
    r.is_weekend ? '是' : '否',
    'reference' in r ? (r.reference ?? '') : r.participates === 'high' ? '最高价' : r.participates === 'low' ? '最低价' : '',
    r.caliber ? safeTextCell(r.caliber) : '',
    r.ammo_grade === null || r.ammo_grade === undefined ? '' : r.ammo_grade,
  ]);
  return toCsv(header, rows);
}

module.exports = {
  CsvImportError,
  parseDelimited,
  parseDailyCsv,
  importCsvToDb,
  clearCsvDataset,
  buildLeaderboardCsv,
  buildDailyCsv,
  toCsv,
  csvEscape,
  safeTextCell,
  datasetNatureLabel,
};

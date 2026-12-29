'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS datasets (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  mode TEXT NOT NULL,
  source_name TEXT NOT NULL,
  source_url TEXT,
  description TEXT,
  price_basis TEXT NOT NULL DEFAULT 'daily_extreme',
  sampling_interval_minutes INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cutoff_date TEXT,
  meta_json TEXT
);

CREATE TABLE IF NOT EXISTS items (
  dataset_key TEXT NOT NULL,
  item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  caliber TEXT,
  ammo_grade INTEGER,
  source_url TEXT,
  in_source INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (dataset_key, item_id),
  FOREIGN KEY (dataset_key) REFERENCES datasets(key) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_items_dataset ON items(dataset_key);

CREATE TABLE IF NOT EXISTS daily_prices (
  dataset_key TEXT NOT NULL,
  item_id TEXT NOT NULL,
  date TEXT NOT NULL,
  high REAL,
  low REAL,
  source TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (dataset_key, item_id, date),
  FOREIGN KEY (dataset_key, item_id) REFERENCES items(dataset_key, item_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_daily_prices_ds_date ON daily_prices(dataset_key, date);

CREATE TABLE IF NOT EXISTS market_quotes (
  ts INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  price REAL NOT NULL CHECK (price > 0),
  window_date TEXT,
  PRIMARY KEY(ts, item_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_market_window ON market_quotes(window_date) WHERE window_date IS NOT NULL;

CREATE TABLE IF NOT EXISTS live_ticks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL CHECK (price > 0),
  source_ts INTEGER NOT NULL,
  collected_at TEXT NOT NULL,
  beijing_date TEXT NOT NULL,
  run_id INTEGER,
  UNIQUE (item_id, source_ts, price)
);
CREATE INDEX IF NOT EXISTS idx_live_ticks_date ON live_ticks(beijing_date);
CREATE INDEX IF NOT EXISTS idx_live_ticks_item ON live_ticks(item_id, source_ts);

CREATE TABLE IF NOT EXISTS live_daily (
  item_id TEXT NOT NULL,
  date TEXT NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  samples INTEGER NOT NULL DEFAULT 1,
  first_collected_at TEXT,
  last_collected_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (item_id, date)
);
CREATE INDEX IF NOT EXISTS idx_live_daily_date ON live_daily(date);

CREATE TABLE IF NOT EXISTS collection_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  message TEXT,
  fetched_count INTEGER NOT NULL DEFAULT 0,
  inserted_ticks INTEGER NOT NULL DEFAULT 0,
  skipped_invalid INTEGER NOT NULL DEFAULT 0,
  skipped_stale INTEGER NOT NULL DEFAULT 0,
  trigger_type TEXT NOT NULL DEFAULT 'scheduled'
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (dbPath !== ':memory:') {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
    } catch {
      // 某些只读/特殊文件系统不支持 WAL，回退到默认日志模式即可
    }
  }
  db.exec(SCHEMA);
  return db;
}

function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 忽略回滚失败，保留原始错误
    }
    throw err;
  }
}

function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value === null || value === undefined ? null : String(value));
}

function closeDatabase(db) {
  try {
    db.close();
  } catch {
    // 已关闭时忽略
  }
}

module.exports = { openDatabase, withTransaction, getMeta, setMeta, closeDatabase };

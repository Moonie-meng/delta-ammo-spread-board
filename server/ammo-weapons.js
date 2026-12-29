'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ROOT_DIR } = require('./config');

const DATA_FILE = path.join(ROOT_DIR, 'data', 'ammo-weapons.json');
const CATEGORY_ORDER = ['步枪', '冲锋枪', '机枪', '精确射手步枪', '狙击步枪', '霰弹枪', '手枪', '特殊武器'];

let cachedCatalog = null;
let byNameIndex = null;

function loadCatalog() {
  if (cachedCatalog) return cachedCatalog;
  try {
    cachedCatalog = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    cachedCatalog = { updated_at: null, source_note: '', by_id: {} };
  }
  byNameIndex = new Map();
  for (const entry of Object.values(cachedCatalog.by_id || {})) {
    if (entry && entry.name && !byNameIndex.has(entry.name)) byNameIndex.set(entry.name, entry);
  }
  return cachedCatalog;
}

function buildGroups(weapons) {
  const order = [];
  const map = new Map();
  for (const w of weapons) {
    if (!map.has(w.category)) {
      map.set(w.category, []);
      order.push(w.category);
    }
    map.get(w.category).push(w.name);
  }
  order.sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a);
    const ib = CATEGORY_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return order.map((category) => ({ category, names: map.get(category) }));
}

function getWeaponsForAmmo({ id = null, name = '' } = {}) {
  const catalog = loadCatalog();
  let entry = id && catalog.by_id ? catalog.by_id[String(id)] : null;
  if (!entry && name && byNameIndex) entry = byNameIndex.get(name) || null;
  if (!entry) {
    return {
      caliber: null,
      note: '',
      updated_at: catalog.updated_at || null,
      count: 0,
      weapons: [],
      groups: [],
    };
  }
  const weapons = Array.isArray(entry.weapons) ? entry.weapons : [];
  return {
    caliber: entry.caliber || null,
    note: entry.note || '',
    updated_at: catalog.updated_at || null,
    count: weapons.length,
    weapons: weapons.map((w) => ({ name: w.name, category: w.category })),
    groups: buildGroups(weapons),
  };
}

function getAmmoWeaponsCatalog() {
  return loadCatalog();
}

module.exports = { getWeaponsForAmmo, getAmmoWeaponsCatalog, CATEGORY_ORDER };

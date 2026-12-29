'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { getWeaponsForAmmo, getAmmoWeaponsCatalog } = require('../server/ammo-weapons');
const { withServer, getJson } = require('./helpers');

function namesOf(id) {
  return getWeaponsForAmmo({ id }).weapons.map((w) => w.name);
}

test('弹药-枪械映射：60 款子弹全部有适配枪械，关键口径与特殊弹名单准确', () => {
  const catalog = getAmmoWeaponsCatalog();
  assert.equal(Object.keys(catalog.by_id).length, 60);
  for (const [id, entry] of Object.entries(catalog.by_id)) {
    const info = getWeaponsForAmmo({ id });
    assert.ok(info.count > 0, `${entry.name} 应有至少 1 把适配枪械`);
    assert.equal(info.groups.reduce((sum, g) => sum + g.names.length, 0), info.count, `${entry.name} groups 数量应一致`);
  }

  // 沙漠之鹰 .50 AE 不能混进巴雷特 M82 的 .50 BMG
  assert.deepEqual(namesOf('37230400001'), ['沙漠之鹰']);
  assert.ok(!namesOf('37230400001').includes('M82'));

  // M1911 补齐 .45 ACP（4 把）
  assert.deepEqual(namesOf('37190400001').sort(), ['M1911', 'SMG-45', 'Vector', '汤姆逊'].sort());

  // AR57 补齐 5.7x28mm（2 把）
  assert.deepEqual(namesOf('37210500001').sort(), ['AR57', 'P90']);

  // RM277 补齐 6.8x51mm（3 把）
  assert.deepEqual(namesOf('37150400001').sort(), ['M7', 'M250', 'RM277'].sort());

  // G3 补齐 7.62x51mm（9 把）
  assert.equal(namesOf('37170400001').length, 9);
  assert.ok(namesOf('37170400001').includes('G3') && namesOf('37170400001').includes('MDR'));

  // 5.45 SPALL 按口径通用（4 把），箭矢仅复合弓
  assert.equal(namesOf('37120400004').length, 4);
  assert.deepEqual(namesOf('37270300001'), ['复合弓']);

  // 未知编号按型号名回退匹配
  assert.equal(getWeaponsForAmmo({ id: 'unknown', name: '5.7x28mm SS190' }).count, 2);
  assert.equal(getWeaponsForAmmo({ id: 'unknown', name: '不存在的弹' }).count, 0);
});

test('HTTP 接口：逐日曲线接口携带 weapons 字段，目录接口可独立获取完整映射', async () => {
  await withServer(async ({ baseUrl }) => {
    const s = await getJson(baseUrl, '/api/item/614/series');
    assert.equal(s.status, 200);
    assert.equal(s.body.item.name, '.50 AE FMJ');
    assert.ok(s.body.weapons);
    assert.equal(s.body.weapons.count, 1);
    assert.deepEqual(s.body.weapons.groups[0], { category: '手枪', names: ['沙漠之鹰'] });

    const cat = await getJson(baseUrl, '/api/ammo-weapons');
    assert.equal(cat.status, 200);
    assert.equal(Object.keys(cat.body.by_id).length, 60);
    assert.ok(cat.body.updated_at);
  });
});

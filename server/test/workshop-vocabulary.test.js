import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startLocalApi } from '../scripts/local-api.mjs';
import { createRepository, openDatabase } from '../src/database.js';
import { ValidationError } from '../src/validation.js';
import { validateProductPackage, validateWorkshopContent } from '../src/workshop-vocabulary.js';

const seed = JSON.parse(readFileSync(new URL('../src/workshop-vocabulary.json', import.meta.url), 'utf8'));
const vocabulary = '/api/workshop/vocabulary';
const append = '/api/admin/workshop/vocabulary';
const market = '/api/worldbook/workshop';
const manage = '/api/admin/worldbook';
const defaults = '/api/default-items';
const archive = '/api/archive';
const type = { kind: 'type', group: '道具', value: '星盘', expectedRevision: 1 };
const tag = { kind: 'tag', group: '用途', value: '观星', expectedRevision: 2 };

function product(category = '道具', item_type = '工具', tags = ['情趣用品']) {
  return {
    format: 'arcadia-item', version: 2,
    meta: { id: 'star', revision: 1, category, tags, point_price: 0, redeem_price: 3 },
    item: { item_name: '星图', item_type, quantity: 1, unit: '份', quality: '普通', effect: [],
      ...(['装备', '饰品'].includes(category) ? { slot: '无具体部位' } : {}) },
    lore: { keywords: [] }, display: {},
  };
}

test('only exact pairs from the eleven categories are publishable; the outer eight are not aliases', () => {
  assert.deepEqual(Object.keys(seed.types), ['道具', '装备', '饰品', '武器', '消耗品', '材料', '纪念品', '改造', '纹身', '生物', '特殊']);
  assert.deepEqual(Object.keys(seed.tagGroups), ['物品', '用途', '特性', '题材']);
  for (const [category, values] of Object.entries(seed.types)) {
    for (const value of values) validateProductPackage(product(category, value));
    for (const invalid of [category, category === '道具' ? '吊坠' : '工具', ` ${values[0]}`, `${values[0]} `]) {
      assert.throws(() => validateProductPackage(product(category, invalid)), /item_type/);
    }
  }
  for (const category of ['商品', '综合商品', '药品', '特殊改造', 'toString', '__proto__', ['道具'], null]) {
    assert.throws(() => validateProductPackage(product(category)), /meta.category/);
  }
});

test('public vocabulary is unwrapped; admin appends are validated and serialize on expectedRevision', async t => {
  const { api, admin, alice } = await startLocalApi(t);
  assert.equal((await api('/api/health')).version, '2.16.0');
  const initial = { revision: 1, ...seed, itemTypeFilter: true };
  assert.deepEqual(await api(vocabulary), initial);
  for (const token of ['', alice]) await api(append, token, type, 401);
  for (const body of [null, [], {}, { ...type, extra: 'x' }, { ...type, kind: 'category' },
    { ...type, group: '物品' }, { ...type, group: '药品' }, { ...type, group: ['道具'] },
    { ...type, group: '__proto__' }, { ...type, group: 'constructor' }, { ...type, kind: 'tag' },
    { ...type, kind: 'tag', group: '物品', value: '收藏' }, { ...type, kind: 'tag', group: '用途', value: '金钱' },
    ...[0, 1.2, '1', 2 ** 53, null, undefined].map(expectedRevision => ({ ...type, expectedRevision })),
    ...['', '𠀋'.repeat(13), '星 盘', '星盘 ', '星盘\n', '星，盘', '星1', 'A', '<星>', '金钱', '货币', '全部',
      '饰品', '商品', '工具', '吊坠', ['星盘'], null, 1].map(value => ({ ...type, value })),
  ]) await api(append, admin, body, 400);
  assert.deepEqual(await api(vocabulary), initial);
  const added = await api(append, admin, type);
  assert.deepEqual(added, { ...initial, revision: 2, types: { ...seed.types, 道具: [...seed.types.道具, '星盘'] } });
  await api(append, admin, type, 409);
  await api(append, admin, { ...type, group: '材料', expectedRevision: 2 }, 400);
  const writes = await Promise.all(['观星', '观测'].map(value => api(append, admin, { ...tag, value }, [200, 409])));
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  const latest = await api(vocabulary);
  assert.deepEqual(latest, writes.find(r => r.status === 200).data);
  assert.equal(latest.revision, 3);
  assert.equal(latest.tagGroups.用途.length, seed.tagGroups.用途.length + 1);
  await api(append, admin, { ...tag, group: '题材', value: latest.tagGroups.用途.at(-1), expectedRevision: 3 }, 400);
  assert.deepEqual(await api(vocabulary), latest);
});

test('per-group caps exclude built-ins and additions cannot leak to another database or the seed', t => {
  function setup() {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const repo = createRepository(db);
    repo.createUser({ id: 'admin', username: 'admin', passwordHash: 'x', role: 'admin', createdAt: 't', updatedAt: 't' });
    return repo;
  }
  const one = setup(), two = setup();
  const add = body => one.appendWorkshopVocabulary('admin', body);
  let revision = 1;
  for (const [command, otherGroup] of [[type, '材料'], [tag, '特性']]) {
    for (let i = 0; i < 20; i++) {
      const value = i === 0 ? '𠀋'.repeat(12) : String.fromCodePoint(0x4e00 + i);
      assert.equal(add({ ...command, value, expectedRevision: revision }).revision, ++revision);
    }
    assert.throws(() => add({ ...command, expectedRevision: revision }), /20/);
    assert.equal(add({ ...command, group: otherGroup, expectedRevision: revision }).revision, ++revision);
  }
  const snapshot = one.getWorkshopVocabulary();
  snapshot.types.道具.push('外来词');
  assert.ok(!one.getWorkshopVocabulary().types.道具.includes('外来词'));
  assert.deepEqual(two.getWorkshopVocabulary(), { revision: 1, ...seed, itemTypeFilter: true });
  assert.throws(() => two.publishDefaultItem('admin', { item: product('材料', '星盘'), expectedRevision: 0 }), ValidationError);
  assert.throws(() => validateWorkshopContent(JSON.stringify(product('材料', '星盘'))), ValidationError);
  assert.equal(one.publishDefaultItem('admin', { item: product('材料', '星盘'), expectedRevision: 0 }).version, 1);
  one.setUserRole('admin', 'user');
  assert.equal(add({ ...type, expectedRevision: revision }).kind, 'forbidden');
  assert.equal(one.getWorkshopVocabulary().revision, revision);
});

test('live extensions apply to default, private, author, admin and transfer writes; invalid updates are atomic', async t => {
  const { api, admin, alice, bob } = await startLocalApi(t);
  const pack = product('道具', type.value, [tag.value, '情趣用品']);
  const content = JSON.stringify(pack);
  const request = { kind: 'private', id: pack.meta.id, expectedRevision: 0, data: pack };
  const main = (await api(manage, admin, { name: '导入', content })).item;
  const transfer = `${manage}/${main.id}/transfer`;
  await api(transfer, admin, { targetModule: 'workshop' }, 400);
  await api(defaults, admin, { item: pack, expectedRevision: 0 }, 400);
  await api(archive, alice, request, 400);
  await api(`${market}?itemType=星盘`, alice, undefined, 400);
  await api(append, admin, type);
  await api(market, alice, { name: '作者', content }, 400);
  const current = await api(append, admin, tag);
  await api(transfer, admin, { targetModule: 'workshop' });
  await api(defaults, admin, { item: pack, expectedRevision: 0 });
  await api(archive, alice, request);
  const { item } = await api(market, alice, { name: '作者', content }, 201);
  const managed = (await api(manage, admin, { module: 'workshop', name: '后台', content })).item;
  const allTags = Object.values(current.tagGroups).flat().map(value => `tag=${value}`).join('&');
  assert.equal((await api(`${market}?match=any&${allTags}`, bob)).total, 3);
  assert.equal((await api(`${market}?itemType=星盘&tag=观星`, bob)).total, 3);
  assert.equal((await api('/api/workshop?itemType=星盘&mine=1', alice)).total, 1);
  await api('/api/workshop?itemType=观星', alice, undefined, 400);
  for (const invalid of [product('材料', type.value), product('道具', type.value, ['未追加'])]) {
    invalid.meta.revision = 2;
    const content = JSON.stringify(invalid);
    await api(defaults, admin, { item: invalid, expectedRevision: 1 }, 400);
    await api(archive, alice, { ...request, expectedRevision: 1, data: invalid }, 400);
    await api(market, alice, { ...item, content, ifUpdatedAt: item.updatedAt }, 400);
    await api(market, alice, { name: item.name, content }, 400);
    await api(manage, admin, { ...managed, content }, 400);
  }
  assert.equal((await api(defaults, alice)).version, 1);
  assert.equal((await api(`${archive}?kind=private`, alice)).items[0].revision, 1);
  assert.equal((await api(`${market}?tag=观星`, alice)).total, 3);
  const result = await api(`${market}/${item.id}/collect`, bob, { free: false, expectedPrice: 0, ifUpdatedAt: item.updatedAt });
  assert.equal(result.item.content, content);
  const data = { section: 'basic', values: { category: '商品', item_type: '待决定', tags: '未追加', item_name: '' } };
  await api(archive, alice, { ...request, kind: 'draft', data });
  assert.deepEqual((await api(`${archive}?kind=draft`, alice)).items[0].data, data);
});

test('item_type forces full validation even in compact-looking listings and on review approval', async t => {
  const { api, admin, alice } = await startLocalApi(t);
  for (const content of ['<Publish_Info>商品分类：道具</Publish_Info>', '<Item_Data>每份数量：1</Item_Data><Mechanism_Usage></Mechanism_Usage>']) {
    await api(market, alice, { name: '不可替代商品包', content }, 400);
  }
  const compact = { format: 'arcadia-item', version: 2, meta: { category: '道具', tags: [], point_price: 0 }, item: { quality: '普通' } };
  await api(manage, admin, { module: 'workshop', name: '非字符串', content: product() }, 400);
  for (const bad of [{ ...compact, item_type: '工具' }, { ...compact, meta: { ...compact.meta, item_type: '工具' } }]) {
    assert.throws(() => validateWorkshopContent(JSON.stringify(bad)), ValidationError);
  }
  for (const item_type of ['工具', '手镯', '', null, 0]) {
    const content = JSON.stringify({ ...compact, item: { ...compact.item, item_type } });
    const entry = { module: 'workshop', name: '精简', content };
    await api(market, alice, entry, 400);
    await api(manage, admin, entry, 400);
  }
  const content = JSON.stringify(product('道具', '吊坠'));
  const main = (await api(manage, admin, { name: '原书', content })).item;
  const pending = (await api(`${manage}/${main.id}/transfer`, admin, { targetModule: 'review' })).item;
  await api(`${manage}/${pending.id}/transfer`, admin, { targetModule: 'workshop' }, 400);
  await api(manage, admin, { ...pending, module: 'review' }, 400);
  assert.equal((await api(market, alice)).total, 0);
});

test('legacy backup stays private and cannot bypass public enums or content validation', async t => {
  const { api, admin, alice, bob } = await startLocalApi(t);
  const data = product('综合商品', '旧式留声石', ['浮岛旧标签']);
  const body = { kind:'private', id:data.meta.id, expectedRevision:0, data, legacySnapshot:true };
  await api(archive, alice, { ...body, kind:'draft' }, 400);
  for (const item_type of ['货币', '', '<标签>', '文'.repeat(21)]) {
    await api(archive, alice, { ...body, data:{...data, item:{ ...data.item, item_type }} }, 400);
  }
  const { item } = await api(archive, alice, body);
  assert.equal(item.data.meta.author, 'alice');
  assert.deepEqual(item.data.item, data.item);
  assert.equal((await api(`${archive}?kind=private`, bob)).total, 0);
  assert.equal((await api(`${archive}?kind=private`, alice)).items[0].data.meta.category, '综合商品');
  await api(market, alice, { name:'旧快照', content:JSON.stringify(item.data), legacySnapshot:true }, 400);
  await api(defaults, admin, { item:item.data, expectedRevision:0, legacySnapshot:true }, 400);
  assert.equal((await api(market, bob)).total, 0);
});

test('productCategory is indexed before count and paging, and can intersect the outer category', async t => {
  const { api, admin, alice } = await startLocalApi(t);
  const get = query => api(`${market}?${query}`, alice);
  const pendant = JSON.stringify(product('饰品', '吊坠'));
  const coat = JSON.stringify(product('装备', '外套'));
  await api(market, alice, { name: '外层非法', category: '饰品', content: pendant }, 400);
  for (let i = 0; i < 24; i++) {
    await api(market, alice, { name: `商品${i}`, category: '装备', content: i % 2 ? pendant : coat }, 201);
  }
  const first = await get('productCategory=饰品&tag=情趣用品&quality=普通');
  const last = await get('productCategory=饰品&category=装备&offset=10');
  assert.equal(first.total, 12);
  assert.equal(last.total, 12);
  assert.equal(last.items.length, 2);
  assert.equal(new Set([...first.items, ...last.items].map(row => row.id)).size, 12);
  assert.ok([...first.items, ...last.items].every(row => row.category === '装备' && row.content === pendant));
  assert.equal((await get('category=装备')).total, 24);
  assert.equal((await get('category=商品&productCategory=饰品')).total, 0);
  await api(`${market}?productCategory=药品`, alice, undefined, 400);
  await api(manage, admin, { ...first.items[0], content: coat });
  assert.equal((await get('productCategory=饰品')).total, 11);
  assert.equal((await get('productCategory=装备')).total, 13);
  const old = (await api(market, alice, { name: '旧条目', content: '原文', category: '药品' }, 201)).item;
  assert.equal((await get('productCategory=消耗品')).items[0].id, old.id);
  await api(market, alice, { ...old, category: '特殊改造', ifUpdatedAt: old.updatedAt }, 201);
  assert.equal((await get('productCategory=消耗品')).total, 0);
  assert.equal((await get('productCategory=改造')).items[0].id, old.id);
  assert.equal((await get('category=特殊改造')).total, 1);
});

test('itemType matches the exact package type before counting and paging public and own works', async t => {
  const { api, admin, alice, bob } = await startLocalApi(t);
  const alias = '/api/workshop';
  const filters = 'itemType=工具&productCategory=道具&tag=魔法&tag=记忆&quality=普通';
  const get = (path, query, token = alice) => api(`${path}?${query}`, token);
  await api(`${alias}?${filters}`, '', undefined, 401);
  for (const bad of ['工', ' 道具', '工具 ', '货币', '魔法', '道具', 'constructor', '工具%']) {
    await api(`${market}?itemType=${encodeURIComponent(bad)}`, alice, undefined, 400);
  }
  function pack(itemType, tags = ['魔法', '记忆'], quality = '普通') {
    const data = product('道具', itemType, tags);
    data.item.quality = quality;
    return JSON.stringify(data);
  }
  const tool = pack('工具'), vehicle = pack('交通工具');
  const publish = async (user, name, content) => (await api(market, user, { name, content }, 201)).item;
  const tools = [];
  for (let i = 0; i < 12; i++) {
    tools.push(await publish(alice, `甲${i}`, tool));
    await publish(alice, `乙${i}`, vehicle);
  }
  await publish(alice, '单标签', pack('工具', ['记忆']));
  await publish(alice, '其他品质', pack('工具', ['魔法', '记忆'], '稀有'));
  await publish(alice, '工具', '工具');
  const other = await publish(bob, '他人', tool);
  const pending = (await api(`${manage}/${tools[0].id}/transfer`, admin, { targetModule: 'review' })).item;

  for (const path of [market, alias]) {
    for (const mine of [false, true]) {
      const query = mine ? `${filters}&mine=1` : filters;
      const first = await get(path, query), last = await get(path, `${query}&offset=10`);
      assert.equal(first.total, 12);
      assert.equal(last.total, 12);
      assert.equal(first.items.length, 10);
      assert.equal(last.items.length, 2);
      const items = [...first.items, ...last.items];
      assert.ok(items.every(row => row.content === tool));
      const ids = new Set(items.map(row => row.id));
      assert.deepEqual(ids, new Set([mine ? pending.id : other.id, ...tools.slice(1).map(row => row.id)]));
    }
    assert.equal((await get(path, `${filters}&mine=1`, bob)).total, 1);
    assert.equal((await get(path, `${filters}&match=any`)).total, 13);
    assert.equal((await get(path, 'itemType=工具&productCategory=装备')).total, 0);
    assert.equal((await get(path, 'itemType=交通工具')).total, 12);
    assert.equal((await get(path, 'itemType=')).total, 27);
  }
  await api(market, alice, { ...tools[1], ifUpdatedAt: tools[1].updatedAt, content: vehicle }, 201);
  assert.equal((await get(alias, filters)).total, 11);
  assert.equal((await get(market, 'itemType=交通工具')).total, 13);
  await api(manage, admin, { ...tools[2], content: '已转为纯文本' });
  assert.equal((await get(market, `${filters}&mine=1`)).total, 10);
});

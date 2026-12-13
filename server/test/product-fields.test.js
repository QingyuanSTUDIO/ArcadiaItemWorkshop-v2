import test from 'node:test';
import assert from 'node:assert/strict';
import { startLocalApi } from '../scripts/local-api.mjs';
import { validateArchiveRequest } from '../src/archive.js';
import { createRepository, openDatabase } from '../src/database.js';
import { validateDefaultItemRequest } from '../src/default-item-validation.js';
import { ValidationError } from '../src/validation.js';
import { validateWorkshopContent } from '../src/workshop-vocabulary.js';

const catalog = '/api/default-items';
const archive = '/api/archive';
const market = '/api/worldbook/workshop';
const id = 'echo.2';
const limits = { mechanism_usage: 1850, scenarios: 800, safety_override: 800, ai_directive: 1000,
  background: 800, usage: 500, mechanism: 500, limitations: 500 };
const keywords = Array.from({ length: 12 }, (_, i) => String.fromCharCode(65 + i) + '𠀋'.repeat(39));
const lore = { keywords };
for (const [key, limit] of Object.entries(limits)) lore[key] = '𠀋\r\n\t' + '字'.repeat(limit - 4);
const display = { summary: '简'.repeat(200), author_note: '言'.repeat(320), cover: '图'.repeat(400) };
const product = {
  format: 'arcadia-item', version: 2,
  meta: { id, revision: 1, category: '道具', tags: ['魔法'], point_price: 0, redeem_price: 3 },
  item: { item_name: '回音石', item_type: '工具', quantity: 1, unit: '枚', quality: '非凡', effect: ['录音'] },
  lore, display,
};
const command = (kind, data) => ({ kind, id, data, expectedRevision: 0 });
const draft = values => command('draft', { values, section: 'lore' });

function rejectProduct(pack) {
  assert.throws(() => validateDefaultItemRequest({ item: pack, expectedRevision: 0 }, 'admin'), ValidationError);
  assert.throws(() => validateArchiveRequest(command('private', pack), 'alice'), ValidationError);
  assert.throws(() => validateWorkshopContent(JSON.stringify(pack)), ValidationError);
}

test('new and legacy lore limits count code points and only allow safe multiline text', () => {
  for (const [key, limit] of Object.entries(limits)) {
    assert.equal([...lore[key]].length, limit);
    for (const value of [lore[key] + '字', null, [], 0, 'a\u0000b', 'a\u000bb', 'a\u0085b', '\ud800',
      'a\u2028b', 'a\u2029b', 'a\n<b>', 'javascript:run()', 'onload=run()']) {
      rejectProduct({ ...product, lore: { ...lore, [key]: value } });
      assert.throws(() => validateArchiveRequest(draft({ [key]: value }), 'alice'), ValidationError);
    }
  }
  for (const value of [null, undefined, '回音', [...keywords, '多一个'], ['𠀋'.repeat(41)], [' '], [' /别名'], ['甲\n乙'], ['甲\t乙']]) {
    rejectProduct({ ...product, lore: { ...lore, keywords: value } });
  }
  for (const [key, text] of Object.entries(display)) {
    for (const value of [text + '字', '甲\n乙', '甲\r乙', '甲\t乙', '甲\u2028乙']) {
      rejectProduct({ ...product, display: { ...display, [key]: value } });
      assert.throws(() => validateArchiveRequest(draft({ [key]: value }), 'alice'), ValidationError);
    }
  }
  rejectProduct({ ...product, lore: { ...lore, extra: '' } });
  rejectProduct({ ...product, display: { ...display, ai_directive: '指令' } });
  rejectProduct({ ...product, lore: undefined, display: undefined });
  assert.throws(() => validateArchiveRequest(draft({ keywords }), 'alice'), ValidationError);
});

test('SillyTavern macros are preserved in worldbook body fields but blocked in names and triggers', () => {
  const macroProduct = {
    ...product,
    meta: { ...product.meta, world: '{{user}} 的世界' },
    item: { ...product.item, unit: '{{user}}', form: '刻有 {{user}} 名字的石片',
      effect: ['{{user}} 轻敲后开始录音'] },
    lore: { ...product.lore, keywords: [], mechanism_usage: '赠予 {{user}} 后生效。' },
    display: { summary: '为 {{user}} 留下的回忆', author_note: '{{char}} 的赠言' },
  };
  assert.doesNotThrow(() => validateDefaultItemRequest({ item: macroProduct, expectedRevision: 0 }, 'admin'));
  assert.doesNotThrow(() => validateArchiveRequest(command('private', macroProduct), 'alice'));
  assert.doesNotThrow(() => validateWorkshopContent(JSON.stringify(macroProduct)));
  assert.doesNotThrow(() => validateArchiveRequest(draft({ world: '{{user}} 的世界', unit: '{{user}}',
    form: '刻有 {{user}} 名字的石片', effect: '{{user}} 轻敲后开始录音',
    mechanism_usage: '赠予 {{user}} 后生效。', summary: '为 {{user}} 留下的回忆', author_note: '{{char}} 的赠言' }), 'alice'));

  rejectProduct({ ...macroProduct, meta: { ...macroProduct.meta, author: '{{user}}' } });
  rejectProduct({ ...macroProduct, item: { ...macroProduct.item, item_name: '{{user}}' } });
  rejectProduct({ ...macroProduct, item: { ...macroProduct.item, slot: '{{user}}' } });
  rejectProduct({ ...macroProduct, lore: { ...macroProduct.lore, keywords: ['{{user}}'] } });
});

test('catalog, draft and private restore preserve maximum-length mixed lore and independent revisions', async t => {
  const { api, admin, alice, bob } = await startLocalApi(t);
  const published = await api(catalog, admin, { item: product, expectedRevision: 0 });
  const [base] = (await api(catalog, alice)).items;
  assert.deepEqual(base, { ...product, meta: { ...product.meta, author: 'admin' } });
  assert.deepEqual(published.item, base);
  const values = { ...lore, keywords: keywords.join('，'), ...display, instruction: '第一段\n第二段', effect: '录音\n回放' };
  const personal = { ...base, meta: { ...base.meta, revision: 7 } };
  for (const request of [draft(values), command('private', personal)]) {
    const page = `${archive}?kind=${request.kind}`;
    const { item } = await api(archive, alice, request);
    assert.deepEqual(item.data, request.kind === 'draft' ? request.data : { ...personal, meta: { ...personal.meta, author: 'alice' } });
    assert.deepEqual((await api(page, alice)).items, [item]);
    assert.equal((await api(page, bob)).total, 0);
    await api(archive, alice, { kind: request.kind, id, expectedRevision: 1, remove: true });
    const restored = await api(archive, alice, { ...request, data: item.data });
    assert.equal(restored.item.revision, 1);
    assert.deepEqual(restored.item.data, item.data);
  }
});

test('workshop edits, favorites and original paid snapshots keep the JSON and multiline fields intact', async t => {
  const { api, alice, bob } = await startLocalApi(t);
  const original = { ...product, meta: { ...product.meta, point_price: 7 } };
  const content = JSON.stringify(original);
  const { item } = await api(market, alice, { name: '回音石', content }, 201);
  assert.equal((await api(market, bob)).items[0].content, content);
  await api(archive, bob, { ...command('favorite', { name: '', author: '' }), id: item.id });
  await api('/api/auth/points', bob, { points: 10 });
  const collect = () => api(`${market}/${item.id}/collect`, bob, { free: false, expectedPrice: 7, ifUpdatedAt: item.updatedAt });
  const first = await collect();
  assert.equal(first.points, 3);
  assert.equal(first.item.content, content);
  const updated = JSON.stringify({ ...original, lore: { keywords: [], usage: '旧式\n用法' } });
  await api(market, alice, { ...item, content: updated, ifUpdatedAt: item.updatedAt }, 201);
  assert.equal((await api(`${archive}?kind=favorite`, bob)).items[0].offer.content, updated);
  await api(`${market}/${item.id}`, alice, undefined, 200, 'DELETE');
  assert.deepEqual((await api(`${archive}?kind=license`, bob)).items, [first.item]);
  assert.deepEqual(await collect(), { ...first, alreadyOwned: true });
  assert.equal((await api(`${archive}?kind=ledger`, bob)).items.filter(r => r.kind === 'collect').length, 1);
});

test('terminal workshop uploads are independent of legacy books and the main catalog, including after moderation', async t => {
  const { api, admin, alice, bob } = await startLocalApi(t);
  const manage = '/api/admin/worldbook';
  const name = '工具：回音石';
  const legacy = (await api(manage, admin, { module:'worldbook', name, content:'旧记录', uid:id })).item;
  const main = await api(catalog, admin, { item:product, expectedRevision:0 });
  const upload = { name, uid:id, worldbookName:'阿卡狄亚网络·万界交易中心', createOnly:true,
    content:JSON.stringify(product), category:'商品', enabled:false };
  const { item } = await api(market, alice, upload, 201);
  assert.notEqual(item.id, legacy.id);
  assert.equal(item.moderationStatus, 'published');
  await api(market, alice, upload, 409);
  await api(market, bob, upload, 409);
  const list = (token, query) => api(`${market}?${query}`, token);
  assert.equal((await list(alice, 'mine=1')).items[0].id, item.id);
  assert.equal((await list(bob, 'itemType=工具&productCategory=道具&tag=魔法')).items[0].id, item.id);
  assert.equal((await api(`${manage}?module=workshop`, admin)).items[0].id, item.id);
  const transfer = targetModule => api(`${manage}/${item.id}/transfer`, admin, { targetModule });
  await transfer('review');
  assert.equal((await list(bob, '')).total, 0);
  const pending = (await list(alice, 'mine=1')).items[0];
  assert.equal(pending.moderationStatus, 'review');
  const { item: updated } = await api(market, alice, { ...pending, ifUpdatedAt:pending.updatedAt }, 201);
  assert.equal(updated.moderationStatus, 'review');
  await api(manage, admin, { ...pending, ifUpdatedAt:pending.updatedAt }, 409);
  await transfer('workshop');
  assert.equal((await list(bob, '')).items[0].id, item.id);
  assert.equal((await api(`${manage}?module=worldbook`, admin)).items[0].content, '旧记录');
  assert.deepEqual((await api(catalog, alice)).items, [main.item]);
  assert.deepEqual((await api('/api/admin/overview', admin)).entries,
    { total:2, worldbook:1, pending:0, workshop:1, resident:2, defaults:1 });
});

test('invalid product writes fail without advancing the catalog, archive or workshop', async t => {
  const { api, admin, alice } = await startLocalApi(t);
  const manage = '/api/admin/worldbook';
  for (const bad of [
    { ...product, item: { ...product.item, quantity: 0 } },
    { ...product, item: { ...product.item, slot: '手腕', quantity: 2 } },
    { ...product, item: { ...product.item, effect: ['效果一；效果二'] } },
    { ...product, meta: { ...product.meta, redeem_price: undefined } },
    { ...product, meta: { ...product.meta, point_price: '0' } },
    { ...product, meta: { ...product.meta, revision: -1 } },
    { ...product, meta: { ...product.meta, tags: ['随手写的标签'] } },
    { ...product, meta: { ...product.meta, category: '商品' } },
    { ...product, item: { ...product.item, item_type: '道具' } },
    { ...product, item: { ...product.item, item_type: '吊坠' } },
    { ...product, lore: { ...lore, mechanism_usage: lore.mechanism_usage + '字' } },
    { ...product, lore: { ...lore, keywords: ['多\n行'] } },
    { ...product, display: { summary: '多\n行' } },
  ]) {
    const content = JSON.stringify(bad);
    await api(catalog, admin, { item: bad, expectedRevision: 0 }, 400);
    await api(archive, alice, command('private', bad), 400);
    await api(market, alice, { name: '无效商品', content }, 400);
    await api(manage, admin, { module: 'workshop', name: '无效商品', content }, 400);
  }
  await api(archive, alice, draft({ ai_directive: '字'.repeat(1001) }), 400);
  await api(archive, alice, draft({ summary: '第一行\n第二行' }), 400);
  const padded = JSON.stringify(product).padEnd(20_001);
  await api(market, alice, { name: '超长内容', content: padded }, 400);
  const content = JSON.stringify({ ...product, lore: { keywords: [], scenarios: '字'.repeat(801) } });
  const main = await api(manage, admin, { module: 'worldbook', name: '普通世界书', content });
  await api(`${manage}/${main.item.id}/transfer`, admin, { targetModule: 'workshop' }, 400);
  assert.equal((await api(catalog, alice)).version, 0);
  for (const route of [market, `${archive}?kind=private`, `${archive}?kind=draft`]) assert.equal((await api(route, alice)).total, 0);
});

test('old categories, free-form types and tags remain readable and collectible but cannot be republished', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  const now = new Date().toISOString();
  repo.createUser({ id: 'buyer', username: 'buyer', role: 'user', passwordHash: 'test', createdAt: now, updatedAt: now });
  repo.setPoints('buyer', 9);
  const insert = db.prepare(`INSERT INTO worldbook_entries(id,module,worldbook_name,uid,name,content,category,created_at,updated_at)
    VALUES (?, 'workshop', '', ?, ?, ?, ?, ?, ?)`);
  for (const [category, mapped] of [['药品', '消耗品'], ['商品', '道具'], ['综合商品', '道具'], ['特殊改造', '改造']]) {
    const pack = { ...product, meta: { ...product.meta, category, tags: ['旧版标签'] }, item: { ...product.item, item_type: '旧式回音石' } };
    rejectProduct(pack);
    pack.meta.point_price = 2;
    const content = JSON.stringify(pack);
    insert.run(category, category, category, content, '武器', now, now);
    insert.run(`plain${category}`, `plain${category}`, category, '旧条目', category, now, now);
    const { items } = repo.pageWorldbookEntries({ module: 'workshop', productCategory: mapped });
    assert.ok(items.some(row => row.id === category && row.content === content && row.category === '武器'));
    assert.ok(items.some(row => row.id === `plain${category}`));
    const collect = () => repo.collectWorkshopEntry(category, 'buyer', { free: false, expectedPrice: 2, ifUpdatedAt: now });
    assert.equal(collect().item.content, content);
    assert.equal(collect().alreadyOwned, true);
    assert.equal(repo.getWorldbookEntry(category).downloadCount, 1);
    const entry = repo.getWorldbookEntry(category);
    for (const save of [repo.saveWorkshopEntry, repo.saveAdminEntry, repo.upsertWorldbookEntry]) {
      assert.throws(() => save(entry), ValidationError);
    }
    assert.throws(() => repo.transferWorldbookEntry(category, 'workshop'), ValidationError);
  }
  assert.equal(repo.getUser('buyer').points, 1);
  assert.equal(repo.pageArchive('buyer', 'license', 0, 50).total, 4);
  assert.equal(repo.pageWorldbookEntries({ module: 'workshop', productCategory: '武器' }).total, 0);
});

test('incomplete worldbook data and invalid historical lore cannot trigger a new debit or license', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  const now = new Date().toISOString();
  repo.createUser({ id: 'buyer', username: 'buyer', role: 'user', passwordHash: 'test', createdAt: now, updatedAt: now });
  repo.setPoints('buyer', 9);
  const meta = { ...product.meta, point_price: 5 };
  const before = repo.pagePointLedger('buyer');
  const insert = db.prepare(`INSERT INTO worldbook_entries(id,module,worldbook_name,uid,name,content,created_at,updated_at)
    VALUES (?, 'workshop', '', ?, ?, ?, ?, ?)`);
  for (const [index, changes] of [
    { lore: { keywords: [], safety_override: '字'.repeat(801) } },
    { meta: { ...meta, redeem_price: undefined } },
    { item: { ...product.item, quantity: 0 } },
    { item: { ...product.item, item_type: '' } },
  ].entries()) {
    const key = id + index;
    insert.run(key, key, `旧商品${index}`, JSON.stringify({ ...product, meta, ...changes }), now, now);
    assert.throws(() => repo.collectWorkshopEntry(key, 'buyer', { free: false, expectedPrice: 5, ifUpdatedAt: now }), ValidationError);
    assert.equal(repo.getWorldbookEntry(key).downloadCount, 0);
  }
  assert.equal(repo.getUser('buyer').points, 9);
  assert.deepEqual(repo.pagePointLedger('buyer'), before);
  assert.equal(repo.pageArchive('buyer', 'license', 0, 50).total, 0);
});

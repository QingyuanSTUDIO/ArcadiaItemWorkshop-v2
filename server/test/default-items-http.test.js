import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createRepository, openDatabase } from '../src/database.js';
import { WORKSHOP_TAGS } from '../src/workshop-vocabulary.js';

const route = '/api/default-items';
const empty = { items: [], total: 0, limit: 50, offset: 0, version: 0 };
const account = { username: 'catalog_admin', password: randomUUID() };
function product(id = 'item.a-1', name = '回音石', revision = 1) {
  return {
    format: 'arcadia-item', version: 2,
    meta: { id, revision, author: account.username, world: '浮岛', category: '道具', tags: ['魔法', '记忆'],
      point_price: 0, redeem_price: 12 },
    item: { item_name: name, item_type: '工具', quantity: 2, unit: '枚', quality: '非凡', effect: ['回放声音'] },
    lore: { keywords: ['回音'], usage: '握在手心' }, display: { summary: '记录沿途的声音' },
  };
}
const publish = (item, expectedRevision = 0) => ({ item, expectedRevision });

async function start(t, seed) {
  const root = await realpath(tmpdir());
  const dir = seed && await mkdtemp(path.join(root, 'arcadia-defaults-'));
  const filename = dir ? path.join(dir, 'original.sqlite') : ':memory:';
  let child;
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => {
    await stop();
    if (dir) {
      assert.equal(path.dirname(await realpath(dir)), root);
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  if (seed) {
    const db = new Database(filename);
    try { seed(db); } finally { db.close(); }
  }
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: filename,
      ADMIN_USERNAME: account.username, ADMIN_PASSWORD: account.password, SESSION_SECRET: randomUUID(), ALLOWED_ORIGINS: '',
      DIRECT_HOST: '', DIRECT_TLS_CERT: '', DIRECT_TLS_KEY: '', TRUST_PROXY: 'false', DEBUG_ERRORS: 'false' },
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2000); });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) });
  assert.match(ready.toString(), /ArcadiaItemWorkshop API:/);
  async function api(url, token, body, expected = 200, headers = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    });
    const data = await response.json();
    if (Array.isArray(expected) && expected.includes(response.status)) return response.status;
    if (response.status !== expected) assert.fail(`${url}: expected ${expected}, got ${response.status}: ${data.error}\n${errors}`);
    return data;
  }
  const admin = (await api('/api/auth/login', '', account)).token;
  const player = { username: 'reader', password: randomUUID() };
  const { user } = await api('/api/auth/register', '', player, 201);
  const reader = (await api('/api/auth/login', '', player)).token;
  return { api, admin, reader, user, filename, stop };
}

test('default items use the signed-in account, current admin role, bans and server-confirmed author', async t => {
  const { api, admin, reader, user } = await start(t);
  const pack = product();
  pack.meta.author = 'other';
  const body = publish(pack);
  await api(route, '', undefined, 401);
  await api(route, '', body, 401);
  await api(route, reader, { ...body, role: 'admin' }, 403);
  assert.deepEqual(await api(`${route}?limit=50&offset=0`, reader), empty);
  const cookie = `arcadia_admin=${(await api('/api/admin/login', '', account)).token}`;
  const origin = 'https://tavern.example';
  await api(route, '', body, 401, { cookie, origin });
  assert.deepEqual(await api(route, '', body, 200, { cookie }), { item: product(), version: 1 });
  assert.deepEqual(await api(route, reader, undefined, 200, { origin }), { ...empty, total: 1, version: 1, items: [product()] });
  const role = `/api/admin/users/${user.id}/role`;
  await api(role, admin, { role: 'admin' });
  const edit = publish(product(pack.meta.id, '新回音石', 2), 1);
  const saved = await api(route, reader, edit, 200, { origin });
  assert.equal(saved.item.meta.author, user.username);
  assert.equal(saved.version, 2);
  await api(role, admin, { role: 'user' });
  await api(route, reader, publish(product('another', '新道具')), 403);
  await api(`/api/admin/users/${user.id}/ban`, admin, { action: 'ban', method: 'account', duration: '1d' });
  await api(route, reader, undefined, 403);
  assert.deepEqual((await api(route, admin)).items, [saved.item]);
});

test('default item revisions reject replay, skipped versions and name collisions; only one concurrent edit wins', async t => {
  const { api, admin, reader } = await start(t);
  const add = (item, status = 200) => api(route, admin, publish(item), status);
  await add(product('a', '甲', 2), 409);
  await api(route, admin, publish(product('a', '甲', 2), 1), 409);
  assert.deepEqual(await add(product('a', '甲')), { item: product('a', '甲'), version: 1 });
  await add(product('a', '甲'), 409);
  await add(product('a', '别名'), 409);
  await add(product('b', ' 甲 '), 409);
  assert.equal((await add(product('b', '乙'))).version, 2);
  for (const item of [product('a', '乙', 2), product('a', '甲', 1), product('a', '甲', 3)]) {
    await api(route, admin, publish(item, 1), 409);
  }
  const edit = publish(product('a', '改名', 2), 1);
  const send = () => api(route, admin, edit, [200, 409]);
  assert.deepEqual((await Promise.all([send(), send()])).sort(), [200, 409]);
  await api(route, admin, edit, 409);
  assert.deepEqual(await api(route, reader), { ...empty, total: 2, version: 3, items: [edit.item, product('b', '乙')] });
  assert.equal((await add(product('c', '甲'))).version, 4);
});

test('default pages contain direct v2 packages in stable id order with a catalog-wide version', async t => {
  const { api, admin, reader } = await start(t);
  const packs = Array.from({ length: 51 }, (_, i) => product(`p${100 + i}`, `道具${i}`));
  for (const pack of [...packs].reverse()) await api(route, admin, publish(pack));
  const page = offset => api(`${route}?limit=50&offset=${offset}`, reader);
  const first = await page(0);
  assert.deepEqual(first, { items: packs.slice(0, 50), limit: 50, offset: 0, total: 51, version: 51 });
  assert.deepEqual(await page(50), { ...first, items: packs.slice(50), offset: 50 });
  assert.deepEqual(await api(`${route}?limit=5000&offset=-1`, reader), first);
  const last = product('p150', '改名后仍在末页', 2);
  assert.equal((await api(route, admin, publish(last, 1))).version, 52);
  assert.deepEqual(await page(0), { ...first, version: 52 });
  assert.deepEqual(await page(50), { ...first, items: [last], offset: 50, version: 52 });
  assert.deepEqual(await page(100), { ...first, items: [], offset: 100, version: 52 });
  assert.deepEqual(await api(`${route}?locate=p150`, admin), await page(50));
  assert.deepEqual(await api(`${route}?locate=p149&offset=50`, admin), await page(0));
  await api(`${route}?locate=bad%20id`, admin, undefined, 400);
  await api(`${route}?locate=p150`, '', undefined, 401);
  const { entries } = await api('/api/admin/overview', admin);
  assert.deepEqual(entries, { total: 0, worldbook: 0, pending: 0, workshop: 0, resident: 2, defaults: 51 });
});

test('default publication accepts only bounded v2 data, fixed vocabulary and plain text', async t => {
  const { api, admin, reader } = await start(t);
  const invalid = body => api(route, admin, body, 400);
  const pack = product();
  for (const bad of [null, [], {}, { item: pack }, { ...publish(pack), strategy: {} }, publish([pack]),
    publish({ ...pack, format: 'worldbook' }), publish({ ...pack, version: 1 }), publish({ ...pack, content: 'plain' }),
    publish({ ...pack, lore: null }), publish({ ...pack, display: undefined }), publish({ ...pack, item: [] })]) {
    await invalid(bad);
  }
  for (const revision of [-1, 1.5, '0', null, 2 ** 53]) await invalid(publish(pack, revision));
  const badFields = {
    meta: [{ id: 'a/b' }, { id: 'a'.repeat(97) }, { revision: 0 }, { revision: '1' }, { revision: 2 ** 53 },
      { category: '自定义' }, { category: '装备' }, { tags: ['自定义'] }, { tags: ['自然', '自然'] }, { tags: null },
      { tags: WORKSHOP_TAGS.slice(0, 21) }, { point_price: undefined }, { point_price: 1 }, { point_price: '0' },
      { redeem_price: undefined }, { redeem_price: -1 }, { redeem_price: 1.5 }, { redeem_price: 1e9 }, { redeem_price: '1' },
      { author: {} }, { world: 'a'.repeat(81) }, { role: 'admin' }],
    item: [{ item_name: ' 金钱 ' }, { item_name: ' /模式/' }, { item_name: '𠀋'.repeat(21) }, { item_type: '货币' },
      { item_type: 1 }, { unit: ' ' }, { quality: '自定义' }, { slot: '手腕' }, { quantity: 0 }, { quantity: 10_000 },
      { quantity: '1' }, { quantity: 1.5 }, { effect: '描述' }, { effect: ['甲；乙'] }, { effect: ['甲;乙'] },
      { effect: [''] }, { effect: Array(13).fill('效果') }, { effect: ['a'.repeat(221)] }, { item_name: '{{user}}' },
      { wear_state: '两\n行' }, { custom: '扩展' }],
    lore: [{ keywords: [' /正则/'] }, { keywords: ['a'.repeat(41)] }, { keywords: [42] }, { keywords: undefined },
      { background: 'a'.repeat(801) }, { mechanism: '<指令>' }, { usage: '\u0000' }, { strategy: { type: 'constant' } }],
    display: [{ summary: 'a'.repeat(201) }, { cover: 'javascript:alert(1)' }, { author_note: '<b>' }, { position: {} }],
  };
  for (const [section, cases] of Object.entries(badFields)) {
    for (const changes of cases) await invalid(publish({ ...pack, [section]: { ...pack[section], ...changes } }));
  }
  assert.deepEqual(await api(route, reader), empty);
  const valid = product('x'.repeat(96), '𠀋'.repeat(20));
  Object.assign(valid.meta, { category: '饰品', tags: WORKSHOP_TAGS.slice(0, 20), redeem_price: 999_999_999 });
  Object.assign(valid.item, { item_type: '手镯', slot: '手腕', quantity: 1, effect: Array(12).fill('光'.repeat(220)) });
  const { author, ...meta } = valid.meta;
  assert.deepEqual(await api(route, admin, publish({ ...valid, meta })), { item: valid, version: 1 });
});

function seedLegacy(db) {
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT UNIQUE, password_hash TEXT, role TEXT,
      created_at TEXT, updated_at TEXT, points INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE worldbook_entries(id TEXT PRIMARY KEY, module TEXT, worldbook_name TEXT, uid TEXT, name TEXT, content TEXT,
      strategy_json TEXT, position_json TEXT, enabled INTEGER, author_id TEXT, created_at TEXT, updated_at TEXT,
      UNIQUE(module, worldbook_name, uid));
    CREATE TABLE workshop_collections(user_id TEXT, entry_id TEXT, name TEXT, content TEXT, author_name TEXT,
      PRIMARY KEY(user_id, entry_id)) WITHOUT ROWID;
    INSERT INTO workshop_collections VALUES ('root', 'market', '已购旧版', '原始快照', '原作者');
    INSERT INTO worldbook_entries VALUES ('book', 'worldbook', '', '1', '原书', '原始内容', '{}', '{}', 1, 'root', 't', 't'),
      ('market', 'workshop', '', '2', '旧工坊', '旧格式条目', '{}', '{}', 1, 'root', 't', 't');`);
  db.prepare("INSERT INTO users VALUES ('root', ?, ?, 'admin', 't', 't', 25)")
    .run(account.username, createHash('sha256').update(account.password).digest('hex'));
}

test('vocabulary, multiline catalog, archive and collected product survive reopening a temporary database', async t => {
  const { api, admin, reader, user, filename, stop } = await start(t, seedLegacy);
  const append = '/api/admin/workshop/vocabulary';
  await api(append, admin, { kind: 'type', group: '道具', value: '留声器', expectedRevision: 1 });
  const vocabulary = await api(append, admin, { kind: 'tag', group: '用途', value: '留声', expectedRevision: 2 });
  const pack = product('reopen.echo');
  pack.item.item_type = '留声器';
  pack.meta.tags.push('留声');
  const { id } = pack.meta;
  pack.lore = { keywords: ['回声', '山谷'], mechanism_usage: '录音\n' + '声'.repeat(1847),
    scenarios: '森林\n草地', safety_override: '限制\n条件', ai_directive: '场景一\n场景二' };
  await api(route, admin, publish(pack));
  const draft = { section: 'lore', values: { ...pack.lore, keywords: pack.lore.keywords.join('，') } };
  const save = async (kind, data) => (await api('/api/archive', reader, { kind, id, data, expectedRevision: 0 })).item;
  const personal = await save('private', pack);
  const savedDraft = await save('draft', draft);
  const market = '/api/worldbook/workshop';
  const { item } = await api(market, admin, { name: '重启测试', content: JSON.stringify(pack) }, 201);
  const snapshot = await api(`${market}/${item.id}/collect`, reader, { free: false, expectedPrice: 0, ifUpdatedAt: item.updatedAt });
  await stop();

  const db = openDatabase(filename);
  try {
    const repo = createRepository(db);
    const page = kind => repo.pageArchive(user.id, kind, 0, 50).items;
    assert.deepEqual(repo.getWorkshopVocabulary(), vocabulary);
    assert.equal(repo.pageWorldbookEntries({ module: 'workshop', productCategory: '道具', tags: ['留声'] }).total, 1);
    assert.deepEqual(repo.pageDefaultItems().items, [pack]);
    assert.deepEqual(page('private'), [personal]);
    assert.deepEqual(page('draft'), [savedDraft]);
    assert.deepEqual(page('license'), [snapshot.item]);
    assert.deepEqual(JSON.parse(snapshot.item.content), pack);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  } finally { db.close(); }
});

test('legacy SQLite: identical ids and names cannot cross into books, workshop or purchases; reopen preserves version', async t => {
  const { api, admin, reader, filename, stop } = await start(t, seedLegacy);
  const market = '/api/worldbook/workshop';
  const snapshot = () => api(`${market}/market/collect`, admin, { free: false, expectedPrice: 12, ifUpdatedAt: 't' });
  const workshop = await api(market, reader);
  const book = await api('/api/worldbook', reader);
  const bought = await snapshot();
  assert.equal(bought.item.content, '原始快照');
  assert.equal(bought.points, 25);
  assert.deepEqual(await api(route, reader), empty);
  const items = [product('book', '原书'), product('market', '旧工坊')];
  for (const pack of items) await api(route, admin, publish(pack));
  items[1] = product('market', '已购旧版', 2);
  await api(route, admin, publish(items[1], 1));
  assert.deepEqual(await api(market, reader), workshop);
  assert.deepEqual(await api('/api/worldbook', reader), book);
  assert.deepEqual(await snapshot(), bought);
  await api('/api/admin/worldbook', admin, { ...workshop.items[0], content: '更新仅属于工坊' });
  const expected = { ...empty, items, total: 2, version: 3 };
  assert.deepEqual(await api(route, reader), expected);
  await stop();

  const db = openDatabase(filename);
  try {
    const repo = createRepository(db);
    assert.deepEqual(repo.pageDefaultItems(), expected);
    assert.equal(repo.getWorldbookEntry('market').content, '更新仅属于工坊');
    assert.deepEqual(repo.collectWorkshopEntry('market', 'root', {}), bought);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    db.exec(`CREATE TEMP TRIGGER fail_version BEFORE UPDATE ON default_item_catalog
      BEGIN SELECT RAISE(ABORT, 'version failed'); END`);
    assert.throws(() => repo.publishDefaultItem('root', publish(product('book', '未保存', 2), 1)), /version failed/);
    assert.deepEqual(repo.pageDefaultItems(), expected);
  } finally { db.close(); }
});

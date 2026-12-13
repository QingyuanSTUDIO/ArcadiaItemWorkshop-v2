import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startLocalApi } from '../scripts/local-api.mjs';
import { createRepository, openDatabase } from '../src/database.js';

const route = '/api/resident-entries';
const intro = {
  id: 'intro', name: '阿卡狄亚终端 · 简介', enabled: true, order: 110, revision: 1,
  content: '阿卡狄亚终端连接不同世界的旅人。旅人可以完成委托赚取狄隆，在万界交易中心收录兑换权，再从兑换中心取得实物。狄隆与当地货币分别结算。目录、兑换权和物品设定不代表当前持有，实物与穿戴状态以本世界剧情及记录为准。',
};
const slots = {
  id: 'slots', name: '装备分类 · 栏位占位', enabled: false, order: 109, revision: 1,
  content: '外层：头部、上装、胸衣、手臂、手部、腰部、下装、内裤、袜子、鞋履、饰品、全身、主手、副手\n私密：头部、颈部、胸部、躯干、左臂、右臂、私处、后庭、左腿、右腿、全身\n其他：无具体部位',
};
const initial = { version: 1, items: [intro, slots] };
const create = { name: '  旅人手记　', content: '  出发\r\n\n【见闻】{山谷}  \n', enabled: false, order: 0, expectedRevision: 0 };
const edit = ({ revision, ...fields }, changes = {}) => ({ ...fields, ...changes, expectedRevision: revision });

test('resident entries start with both terminal defaults and use live roles, account bans and sessions', async t => {
  const { api, admin, alice } = await startLocalApi(t);
  for (const body of [undefined, create]) await api(route, '', body, 401);
  assert.deepEqual(await api(route, admin), initial);
  assert.deepEqual(await api(route, alice), initial);
  await api(route, alice, create, 403);
  await api(route, alice, { role: 'admin' }, 403);
  await api(route, admin, undefined, 404, 'DELETE');
  const { user } = await api('/api/auth/me', alice);
  const userPath = `/api/admin/users/${user.id}`;
  await api(`${userPath}/role`, admin, { role: 'admin' });
  const saved = await api(route, alice, edit(slots, { enabled: true }));
  assert.deepEqual(saved, { version: 2, item: { ...slots, revision: 2, enabled: true } });
  await api(`${userPath}/ban`, admin, { action: 'ban', method: 'account', duration: '1d' });
  for (const body of [undefined, create]) assert.equal((await api(route, alice, body, 403)).method, 'account');
  await api(`${userPath}/ban`, admin, { action: 'unban', method: 'account' });
  await api(`${userPath}/role`, admin, { role: 'user' });
  await api(route, alice, edit(intro), 403);
  assert.deepEqual(await api(route, alice), { version: 2, items: [intro, saved.item] });
  await api('/api/auth/logout', alice, {});
  await api(route, alice, undefined, 401);
});

test('resident UUIDs, trimmed unique names and per-entry revisions survive competing writes', async t => {
  const { api, admin, alice } = await startLocalApi(t);
  const post = (body, status) => api(route, admin, body, status);
  const created = await post(create);
  const { id } = created.item;
  assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual(created, { version: 2, item: { id, name: '旅人手记', content: create.content, enabled: false, order: 0, revision: 1 } });
  await post({ ...create, name: '旅人手记' }, 409);
  await post(edit(intro, { name: ` ${slots.name} ` }), 409);
  await post(edit(intro, { id: randomUUID() }), 409);
  await post({ ...edit(intro), expectedRevision: 2 }, 409);
  assert.deepEqual(await api(route, alice), { version: 2, items: [intro, slots, created.item] });

  const writes = await Promise.all(['甲', '乙'].map(content => post(edit(created.item, {
    name: '新手记', content, enabled: true, order: 9999,
  }), [200, 409])));
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  const winner = writes.find(r => r.status === 200).data;
  assert.ok(['甲', '乙'].includes(winner.item.content));
  assert.deepEqual(winner, { version: 3, item: { id, name: '新手记', content: winner.item.content, enabled: true, order: 9999, revision: 2 } });
  await post(edit(created.item), 409);
  const changed = await post(edit(intro, { order: 109, name: '旅人手记' }));
  assert.deepEqual(changed, { version: 4, item: { ...intro, order: 109, name: '旅人手记', revision: 2 } });
  assert.deepEqual(await api(route, alice), { version: 4, items: [winner.item, changed.item, slots] });
});

test('resident writes require exact fields, preserve body macros, and reject controls and markup', async t => {
  const { api, admin } = await startLocalApi(t);
  const invalid = body => api(route, admin, body, 400);
  for (const bad of [null, [], '条目', {}, { ...create, strategy: {} }, { ...create, position: {} },
    { ...create, revision: 1 }, { ...create, remove: true }, { ...create, id: 'intro' },
    { ...create, id: randomUUID() }, { ...create, expectedRevision: 1 }]) await invalid(bad);
  for (const id of ['', null, 1, ['intro'], 'a/b', '{{id}}']) await invalid({ ...edit(intro), id });
  for (const expectedRevision of [undefined, null, -1, 0.5, '1', 2 ** 53]) await invalid({ ...edit(intro), expectedRevision });
  for (const enabled of [undefined, null, 'false', 1]) await invalid({ ...create, enabled });
  for (const order of [undefined, null, -1, 10000, 0.5, '100']) await invalid({ ...create, order });
  for (const value of [undefined, null, [], 12, '', ' 　', '甲\t乙', '甲\0乙', '甲\u000b', '\x7f', '\x9f', '\ud800',
    '\u2028甲', '甲\u2029', '{{user}}', '{{', '末尾}}', '前{{后', '前}}后', '<script>文本</script>', '<b>', 'JavaScript :x', 'onerror=x']) {
    await invalid({ ...create, name: value });
    if (!value?.includes?.('{{') && !value?.includes?.('}}')) await invalid({ ...create, content: value });
  }
  for (const name of ['甲\n乙', '\r甲', '甲\n', '𠀋'.repeat(81)]) await invalid({ ...create, name });
  for (const content of [' \n\r\n', '字'.repeat(6001)]) await invalid({ ...create, content });
  assert.deepEqual(await api(route, admin), initial);
  const name = '𠀋'.repeat(80), content = '{{user}} · 𠀋'.repeat(500);
  const saved = await api(route, admin, { ...create, name: ` ${name} `, content });
  assert.equal(saved.item.name, name);
  assert.equal(saved.item.content, content);
  assert.deepEqual((await api(route, admin)).items.at(-1), saved.item);
});

test('the 64-entry limit includes both defaults and permits edits when full', async t => {
  const { api, admin } = await startLocalApi(t);
  for (let i = 2; i < 63; i++) await api(route, admin, { ...create, name: `条目${i}` });
  const last = await Promise.all(['甲', '乙'].map(name => api(route, admin, { ...create, name }, [200, 409])));
  assert.deepEqual(last.map(r => r.status).sort(), [200, 409]);
  assert.equal((await api(route, admin, edit(intro, { enabled: false }))).version, 64);
  const page = await api(route, admin);
  assert.equal(page.items.length, 64);
  assert.equal(page.items[0].enabled, false);
  assert.equal(page.version, 64);
});

test('reopening SQLite preserves edits, renamed seeds and new UUIDs independently of books and products', async t => {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(root, 'arcadia-residents-'));
  const file = path.join(dir, 'test.sqlite');
  let db;
  t.after(async () => {
    if (db?.open) db.close();
    assert.equal(path.dirname(await realpath(dir)), root);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  db = openDatabase(file);
  const repo = createRepository(db);
  repo.createUser({ id: 'a', username: 'admin', role: 'admin', passwordHash: 'x', createdAt: 't', updatedAt: 't' });
  // Give unrelated records the same IDs and names in this disposable database.
  db.prepare(`INSERT INTO worldbook_entries(id, module, worldbook_name, uid, name, content, created_at, updated_at)
    VALUES ('intro', 'worldbook', 'test', '1', ?, '本地说明', 't', 't')`).run(intro.name);
  db.prepare(`INSERT INTO default_items(id, name, revision, package_json) VALUES ('slots', ?, 8, '{}')`).run(slots.name);
  const unrelated = () => ['worldbook_entries', 'default_items', 'default_item_catalog', 'items'].map(table =>
    db.prepare(`SELECT * FROM ${table}`).all());
  const before = unrelated();
  assert.deepEqual(repo.getResidentEntries(), initial);
  const changed = repo.saveResidentEntry('a', edit(intro, { name: '新版', enabled: false, content: '更新\n完成' }));
  const added = repo.saveResidentEntry('a', { ...create, name: intro.name });
  assert.equal(changed.version, 2);
  assert.equal(added.version, 3);
  db.close();

  db = openDatabase(file);
  const restarted = createRepository(db);
  assert.deepEqual(restarted.getResidentEntries(), { version: 3, items: [changed.item, slots, added.item] });
  assert.equal(restarted.saveResidentEntry('a', edit(intro, { name: changed.item.name })).kind, 'conflict');
  assert.equal(restarted.saveResidentEntry('a', edit(changed.item)).version, 4);
  assert.deepEqual(unrelated(), before);
});

test('the resident write transaction rechecks permission and rolls back the row if the catalog bump fails', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  repo.createUser({ id: 'a', username: 'a', role: 'user', passwordHash: 'x', createdAt: 't', updatedAt: 't' });
  const ip = '192.0.2.1', until = '9999-12-31T23:59:59.999Z';
  const save = () => repo.saveResidentEntry('a', edit(slots, { enabled: true }), ip);
  assert.equal(save().kind, 'forbidden');
  repo.setUserRole('a', 'admin');
  repo.setUserBan('a', until);
  assert.equal(save().kind, 'forbidden');
  repo.clearUserBan('a');
  repo.setIpBan(ip, until);
  assert.equal(save().kind, 'forbidden');
  repo.clearIpBan(ip);
  db.exec(`CREATE TEMP TRIGGER fail_catalog BEFORE UPDATE ON resident_entry_catalog
    BEGIN SELECT RAISE(ABORT, 'catalog failure'); END`);
  assert.throws(save, /catalog failure/);
  assert.deepEqual(repo.getResidentEntries(), initial);
});

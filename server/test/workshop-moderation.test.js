import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { startLocalApi } from '../scripts/local-api.mjs';
import { createRepository, openDatabase } from '../src/database.js';
import { installWorkshopInteractions } from '../src/workshop.js';

const market = '/api/worldbook/workshop';
const manage = '/api/admin/worldbook';
const content = price => JSON.stringify({ format: 'arcadia-item', version: 2,
  meta: { tags: ['记忆'], point_price: 3, redeem_price: price }, item: { quality: '普通' } });

test('only the 16th live dislike queues a work; approval preserves votes and a new vote can trigger review again', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  for (let i = 0; i <= 17; i++) {
    const id = `user${i}`;
    repo.createUser({ id, username: id, role: 'user', passwordHash: 'test', createdAt: 't', updatedAt: 't' });
  }
  const entry = { module: 'workshop', worldbookName: '', authorId: 'user0', category: '商品', content: content(5),
    strategyJson: '{}', positionJson: '{}', enabled: 1, createdAt: 't', updatedAt: 't' };
  const add = id => repo.saveAdminEntry({ ...entry, id, name: id, uid: id });
  add('voted');
  const vote = (user, type = 'dislike') => repo.reactWorldbook('voted', `user${user}`, type).item;
  for (let i = 1; i <= 15; i++) assert.equal(vote(i).moderationStatus, 'published');
  assert.equal(vote(1).dislikeCount, 14);
  assert.equal(vote(2, 'like').dislikeCount, 13);
  assert.equal(vote(16).dislikeCount, 14);
  assert.equal(vote(1).moderationStatus, 'published');
  const queued = vote(2);
  assert.deepEqual([queued.moderationStatus, queued.dislikeCount, queued.likeCount, queued.myVote], ['review', 16, 0, 'dislike']);
  assert.equal(repo.listWorldbookReactions('voted').length, 16);
  assert.equal(repo.reactWorldbook('voted', 'user17', 'like').kind, 'missing');
  const approved = repo.transferWorldbookEntry('voted', 'workshop').item;
  assert.equal(approved.dislikeCount, 16);
  assert.equal(vote(17, 'like').moderationStatus, 'published');
  assert.equal(vote(17, 'like').moderationStatus, 'published');
  assert.equal(vote(1).moderationStatus, 'published');
  assert.equal(vote(1).moderationStatus, 'review');

  // A historical display count (e.g. copied from a worldbook) has no matching accounts.
  add('legacy');
  db.exec("UPDATE worldbook_entries SET dislike_count = 15 WHERE id = 'legacy'");
  assert.equal(repo.reactWorldbook('legacy', 'user1', 'dislike').item.moderationStatus, 'published');
});

test('the tenth distinct report still queues a work; admins can delist it without mixing the two lists', async t => {
  const { api, admin, alice, bob } = await startLocalApi(t);
  const { item } = await api(market, alice, { name: '待核对', content: content(5) }, 201);
  const report = (token, status) => api(`${market}/${item.id}/report`, token, {}, status);
  await report(bob);
  await report(bob, 409);
  for (let i = 2; i <= 10; i++) {
    const credentials = { username: `reader${i}`, password: 'test-password' };
    await api('/api/auth/register', '', credentials, 201);
    const result = await report((await api('/api/auth/login', '', credentials)).token);
    assert.equal(result.item.reportCount, i);
    assert.equal(result.item.moderationStatus, i === 10 ? 'review' : 'published');
  }
  const ids = async module => (await api(`${manage}?module=${module}`, admin)).items.map(row => row.id);
  const overview = async () => (await api('/api/admin/overview', admin)).entries;
  const transfer = async targetModule => (await api(`${manage}/${item.id}/transfer`, admin, { targetModule })).item;
  assert.deepEqual(await ids('review'), [item.id]);
  assert.deepEqual(await ids('delisted'), []);
  assert.equal((await overview()).pending, 1);
  const down = await transfer('delisted');
  assert.equal(down.moderationStatus, 'delisted');
  assert.deepEqual(await ids('review'), []);
  assert.deepEqual(await ids('delisted'), [item.id]);
  assert.deepEqual(await ids('workshop'), []);
  assert.equal((await overview()).pending, 0);
  assert.equal((await overview()).workshop, 0);
  assert.equal((await transfer('workshop')).reportCount, 10);
  await report(bob, 409);
  assert.deepEqual(await ids('workshop'), [item.id]);
  assert.deepEqual(await ids('delisted'), []);
});

test('delisting preserves ownership, edits, licenses and title history while hiding all public interactions', async t => {
  const { api, admin, alice, bob } = await startLocalApi(t);
  const { item } = await api(market, alice, { name: '回音石', content: content(5) }, 201);
  const route = `${market}/${item.id}`;
  const transfer = `${manage}/${item.id}/transfer`;
  const collect = { free: false, expectedPrice: 3, ifUpdatedAt: item.updatedAt };
  const favorite = { kind: 'favorite', id: item.id, expectedRevision: 0, data: { name: item.name, author: 'alice' } };
  await api('/api/archive', bob, favorite);
  await api('/api/auth/points', bob, { points: 20 });
  const first = await api(`${route}/collect`, bob, collect);
  await api(`${route}/like`, bob, {});
  await api(transfer, alice, { targetModule: 'delisted' }, 401);
  await api(`${manage}?module=delisted`, bob, undefined, 401);
  await api(manage, admin, { name: '直接建档', module: 'delisted' }, 409);
  const { item: down } = await api(transfer, admin, { targetModule: 'delisted' });
  assert.deepEqual([down.id, down.module, down.moderationStatus], [item.id, 'workshop', 'delisted']);
  const mine = async () => (await api('/api/workshop?mine=1&tag=记忆', alice)).items[0];
  assert.equal((await mine()).moderationStatus, 'delisted');
  const { item: edit } = await api(market, alice, { ...down, name: '新回音石', content: content(9),
    ifUpdatedAt: down.updatedAt, moderationStatus: 'published', delisted: 0 }, 201);
  assert.equal(edit.moderationStatus, 'delisted');
  const { item: saved } = await api(manage, admin, { ...edit, module: 'delisted', ifUpdatedAt: edit.updatedAt,
    likeCount: 10, moderationStatus: 'published' });
  assert.equal(saved.moderationStatus, 'delisted');
  assert.equal((await mine()).content, content(9));
  for (const path of [market, '/api/workshop']) {
    assert.equal((await api(`${path}?authorId=${item.authorId}&tag=记忆`, alice)).total, 0);
    assert.equal((await api(`${path}?mine=1&authorId=${item.authorId}`, bob)).total, 0);
  }
  for (const action of ['download', 'like', 'dislike', 'report']) await api(`${route}/${action}`, bob, {}, 404);
  await api(`${route}/collect`, admin, { ...collect, free: true, ifUpdatedAt: saved.updatedAt }, 404);
  await api('/api/archive', admin, favorite, 404);
  assert.equal((await api('/api/archive?kind=favorite', bob)).items[0].offer, null);
  assert.deepEqual(await api(`${route}/collect`, bob, collect), { ...first, alreadyOwned: true });
  assert.deepEqual((await api('/api/archive?kind=license', bob)).items, [first.item]);
  assert.deepEqual(await api('/api/auth/redeem', bob, { operationId: 'a'.repeat(32), offerId: item.id, price: 5 }), { points: 12 });
  const stats = async () => {
    const { creator } = await api(market, alice);
    return [creator.published, creator.likes, creator.downloads, creator.collectors, creator.title];
  };
  assert.deepEqual(await stats(), [0, 0, 0, 0, '位面商人']);
  await api(transfer, admin, { targetModule: 'workshop' });
  const live = (await api(market, bob)).items[0];
  assert.deepEqual([live.id, live.content, live.moderationStatus, live.owned, live.myVote], [item.id, content(9), 'published', true, 'like']);
  assert.deepEqual(await stats(), [1, 10, 1, 1, '人气匠人']);
  assert.deepEqual((await api('/api/archive?kind=license', bob)).items, [first.item]);
});

test('the legacy moderation CHECK and existing queue survive a repeatable delisted migration', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE worldbook_entries(id TEXT PRIMARY KEY, module TEXT, author_id TEXT, like_count INTEGER,
    download_count INTEGER, moderation_status TEXT NOT NULL CHECK(moderation_status IN ('published','review')));
    INSERT INTO worldbook_entries VALUES ('one','workshop','author',3,4,'published'), ('two','workshop','author',5,6,'review')`);
  installWorkshopInteractions(db);
  const rows = () => db.prepare('SELECT id, moderation_status, delisted, like_count, download_count FROM worldbook_entries ORDER BY id').raw().all();
  assert.deepEqual(rows(), [['one', 'published', 0, 3, 4], ['two', 'review', 0, 5, 6]]);
  assert.throws(() => db.exec("UPDATE worldbook_entries SET moderation_status = 'delisted'"), /CHECK/);
  assert.throws(() => db.exec("UPDATE worldbook_entries SET delisted = 1 WHERE id = 'one'"), /CHECK/);
  db.exec("UPDATE worldbook_entries SET delisted = 1 WHERE id = 'two'");
  installWorkshopInteractions(db);
  assert.deepEqual(rows(), [['one', 'published', 0, 3, 4], ['two', 'review', 1, 5, 6]]);
});

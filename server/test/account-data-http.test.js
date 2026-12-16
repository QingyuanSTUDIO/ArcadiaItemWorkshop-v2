import test from 'node:test';
import assert from 'node:assert/strict';
import { startLocalApi as start } from '../scripts/local-api.mjs';
import Database from 'better-sqlite3';
import { createRepository, openDatabase } from '../src/database.js';
import { installAccountData } from '../src/archive.js';
import { MAX_POINTS } from '../src/points.js';

const archive = '/api/archive';
const market = '/api/worldbook/workshop';
const redeem = '/api/auth/redeem';
const operationId = '1234567890abcdef1234567890abcdef';
const questId = 'abcdef0123456789abcdef0123456789';

function privatePackage(id, name, revision = 1) {
  return {
    format: 'arcadia-item', version: 2,
    meta: { id, revision, author: 'client-forged', world: '浮岛', category: '道具', tags: ['魔法'], point_price: 0, redeem_price: 12 },
    item: { item_name: name, item_type: '工具', quantity: 1, unit: '枚', quality: '非凡', effect: ['发出回音'] },
    lore: { keywords: ['回音'], usage: '握在手中' },
    display: { summary: '一件测试私有道具', author_note: '', cover: '' },
  };
}

const workshopContent = price => JSON.stringify({ format: 'arcadia-item', version: 2,
  meta: { tags: ['魔法'], point_price: price }, item: { quality: '普通' } });

test('ranked system quests count, but manual claims and replays only receive reward once', async t => {
  const { api, alice } = await start(t);
  const claim = (rank, expected, completion = 'system', id = questId) => api('/api/quests/claim', alice, { questId: id, reward: 20_000, title: '星海遗迹', rank, completion }, expected);
  await claim('SSSS', 400);
  await claim('SSS', 400, 'unknown');
  const manualId = 'f'.repeat(32);
  const manual = await claim('SSS', 200, 'manual', manualId);
  assert.equal(manual.points, 20_000);
  assert.equal(manual.creator.titles.find(title => title.id === 'quest-sss-first').unlocked, false);
  const retry = await claim('SSS', 200, 'system', manualId);
  assert.equal(retry.alreadyClaimed, true);
  assert.equal(retry.quest.completion, 'manual');
  assert.equal(retry.creator.questStats.total, 0);
  const { creator } = await claim('SSS');
  const rankTitle = creator.titles.find(title => title.id === 'quest-sss-first');
  assert.equal(rankTitle.unlocked, true);
  assert.equal(rankTitle.progress, 1);
  assert.equal((await claim('E')).alreadyClaimed, true);
  assert.equal((await claim('SSS')).creator.titles.find(title => title.id === 'quest-e-20').progress, 0);
  const equipped = await api('/api/auth/title', alice, { titleId: rankTitle.id });
  assert.deepEqual(equipped.user.creator.titleDetails, { id: rankTitle.id, name: '越级接单', quality: '史诗' });
  assert.deepEqual(equipped.user.creator.questStats, { total: 1, unranked: 0, byRank: { E: 0, D: 0, C: 0, B: 0, A: 0, S: 0, SS: 0, SSS: 1 } });
});

test('a full wallet cannot block a system title; concurrent retries only pay the original amount once', async t => {
  const { api, alice, bob } = await start(t);
  const claim = { questId, reward: 12_000, title: '远行', rank: 'SSS', completion: 'system' };
  await api('/api/auth/points', alice, { points: MAX_POINTS });
  const pending = await api('/api/quests/claim', alice, claim, 409);
  assert.equal(pending.rewardPending, true);
  assert.equal(pending.creator.questStats.byRank.SSS, 1);
  assert.equal(pending.creator.titles.find(t => t.id === 'quest-sss-first').unlocked, true);
  assert.equal((await api('/api/auth/me', alice)).user.points, MAX_POINTS);
  assert.equal((await api('/api/auth/me', bob)).user.creator.questStats.total, 0);
  const changed = { ...claim, rank: 'E', reward: 10, completion: 'manual' };
  await api('/api/quests/claim', alice, changed, 409);
  await api('/api/auth/points', alice, { points: 2 });
  const results = await Promise.all([changed, claim].map(body => api('/api/quests/claim', alice, body)));
  assert.deepEqual(results.map(r => r.alreadyClaimed).sort(), [false, true]);
  for (const result of results) {
    assert.equal(result.points, 12_002);
    assert.deepEqual(result.quest, { rank: 'SSS', completion: 'system', reward: 12_000 });
    assert.deepEqual(result.creator.questStats, pending.creator.questStats);
  }
  assert.equal((await api('/api/archive?kind=ledger', alice)).items.filter(r => r.kind === 'quest').length, 1);
});

test('private packages and incomplete drafts are account-isolated, revisioned, removable and restorable', async t => {
  const { api, alice, bob } = await start(t);
  await api(`${archive}?kind=private`, '', undefined, 401);
  const empty = { items: [], total: 0, offset: 0, limit: 50 };
  assert.deepEqual(await api(`${archive}?kind=private`, alice), empty);
  await api(`${archive}?kind=unknown`, alice, undefined, 400);
  await api(`${archive}?kind=draft&limit=0`, alice, undefined, 400);
  await api(archive, '', { kind: 'private', id: 'private.one', expectedRevision: 0, data: privatePackage('private.one', '同名道具') }, 401);

  const saved = await api(archive, alice, { kind: 'private', id: 'private.one', expectedRevision: 0,
    data: privatePackage('private.one', '同名道具') });
  assert.equal(saved.item.revision, 1);
  assert.equal(saved.item.data.meta.author, 'alice');
  assert.equal(saved.item.data.meta.id, 'private.one');
  assert.equal(saved.item.data.meta.point_price, 0);
  await api(archive, alice, { kind: 'private', id: 'private.one', expectedRevision: 0,
    data: privatePackage('private.one', '重放') }, 409);
  await api(archive, bob, { kind: 'private', id: 'private.one', expectedRevision: 1, remove: true }, 409);

  const revised = await api(archive, alice, { kind: 'private', id: 'private.one', expectedRevision: 1,
    data: privatePackage('private.one', '同名道具', 2) });
  assert.equal(revised.item.revision, 2);
  await api(archive, alice, { kind: 'private', id: 'private.stale', expectedRevision: 1,
    data: privatePackage('private.stale', '错号') }, 409);
  // Private entries intentionally do not enforce a name-uniqueness rule.
  const duplicateName = await api(archive, alice, { kind: 'private', id: 'private.two', expectedRevision: 0,
    data: privatePackage('private.two', '同名道具') });
  assert.equal(duplicateName.item.data.item.item_name, '同名道具');

  const draft = { values: { item_name: '', instruction: '请保留这个未完成的创作要求', effect: '第一行\n第二行' }, section: 'offer' };
  const draftSaved = await api(archive, alice, { kind: 'draft', id: 'base.echo-stone', expectedRevision: 0, data: draft });
  assert.deepEqual(draftSaved.item.data, draft);
  await api(archive, alice, { kind: 'draft', id: 'bad', expectedRevision: 0,
    data: { values: { instruction: 10 }, section: 'basic' } }, 400);
  await api(archive, alice, { kind: 'draft', id: 'bad', expectedRevision: 0,
    data: { values: { owner: 'alice' }, section: 'basic' } }, 400);
  await api(archive, alice, { kind: 'draft', id: 'bad', expectedRevision: 0,
    data: { values: {}, section: 'unknown' } }, 400);

  const alicePage = await api(`${archive}?kind=private&limit=1&offset=0`, alice);
  assert.equal(alicePage.total, 2);
  assert.equal(alicePage.items.length, 1);
  assert.deepEqual(await api(`${archive}?kind=private`, bob), empty);
  await api(archive, alice, { kind: 'private', id: 'private.one', expectedRevision: 1, remove: true }, 409);
  assert.deepEqual(await api(archive, alice, { kind: 'private', id: 'private.one', expectedRevision: 2, remove: true }), { ok: true });
  assert.equal((await api(`${archive}?kind=private`, alice)).total, 1);
  const restored = await api(archive, alice, { kind: 'private', id: 'private.one', expectedRevision: 0,
    data: privatePackage('private.one', '恢复道具') });
  assert.equal(restored.item.revision, 1);
  const outdated = { kind: 'private', id: 'private.one', expectedRevision: 1, ifUpdatedAt: saved.item.updatedAt };
  await api(archive, alice, { ...outdated, remove: true }, 409);
  await api(archive, alice, { ...outdated, data: saved.item.data }, 409);
  const current = await api(archive, alice, { ...outdated, ifUpdatedAt: restored.item.updatedAt, data: restored.item.data });
  assert.equal(current.item.revision, 2);
});

test('favorites use canonical published details and include the live offer; license snapshots survive delisting', async t => {
  const { api, admin, alice, bob } = await start(t);
  const published = (await api(market, alice, { name: '公开回音石', content: workshopContent(9) }, 201)).item;
  const favorite = await api(archive, bob, { kind: 'favorite', id: published.id, expectedRevision: 0,
    data: { name: '伪造名称', author: '伪造作者' } });
  assert.deepEqual(favorite.item.data, { name: '公开回音石', author: 'alice' });
  const liveListing = (await api(market, bob)).items.find(item => item.id === published.id);
  const favoritePage = await api(`${archive}?kind=favorite`, bob);
  assert.deepEqual(favoritePage.items[0].offer, liveListing);
  assert.deepEqual(favoritePage.items[0].data, { name: '公开回音石', author: 'alice' });

  await api('/api/auth/points', bob, { points: 20 });
  const collect = await api(`${market}/${published.id}/collect`, bob,
    { free: false, expectedPrice: 9, ifUpdatedAt: published.updatedAt });
  assert.equal(collect.points, 11);
  const license = await api(`${archive}?kind=license`, bob);
  assert.deepEqual(license.items, [{ id: published.id, name: '公开回音石', content: published.content, authorName: 'alice' }]);
  await api(archive, bob, { kind: 'license', id: published.id, expectedRevision: 0, remove: true }, 400);

  await api(`/api/admin/worldbook/${published.id}/transfer`, admin, { targetModule: 'review' });
  const delisted = await api(`${archive}?kind=favorite`, bob);
  assert.equal(delisted.items[0].offer, null);
  await api(archive, bob, { kind: 'favorite', id: published.id, expectedRevision: 1, data: { name: '新名称', author: 'alice' } }, 404);

  const removed = await api(`/api/admin/worldbook/${published.id}`, admin, undefined, 200, 'DELETE');
  assert.deepEqual(removed, { ok: true });
  assert.deepEqual(await api(`${archive}?kind=license`, bob), {
    items: [{ id: published.id, name: '公开回音石', content: published.content, authorName: 'alice' }], total: 1, offset: 0, limit: 50,
  });
});

test('ledger records set, collect, free collect, redeem and refund once; quests are idempotent and bounded', async t => {
  const { api, alice, bob } = await start(t);
  const quest = reward => api('/api/quests/claim', bob, { questId, reward, title: '初次探索' });
  await api('/api/quests/claim', '', { questId, reward: 5, title: '初次探索' }, 401);
  for (const body of [
    { questId: questId.toUpperCase(), reward: 5, title: '初次探索' },
    { questId, reward: 0, title: '初次探索' },
    { questId, reward: 100000, title: '初次探索' },
    { questId, reward: 5, title: '名'.repeat(81) },
  ]) await api('/api/quests/claim', bob, body, 400);

  await api('/api/auth/points', bob, { points: 100 });
  assert.deepEqual(await api('/api/auth/redeem', bob, { operationId, price: 30, label: '兑换回音石' }), { points: 70 });
  assert.deepEqual(await api('/api/auth/redeem', bob, { operationId, price: 30, label: '重试名称' }), { points: 70 });
  await api('/api/auth/redeem', bob, { operationId, price: 31 }, 409);
  assert.deepEqual(await api('/api/auth/refund', bob, { operationId }), { points: 100 });
  assert.deepEqual(await api('/api/auth/refund', bob, { operationId }), { points: 100 });

  const paid = (await api(market, alice, { name: '付费收录品', content: workshopContent(12) }, 201)).item;
  const free = (await api(market, alice, { name: '免费收录品', content: workshopContent(17) }, 201)).item;
  assert.equal((await api(`${market}/${paid.id}/collect`, bob,
    { free: false, expectedPrice: 12, ifUpdatedAt: paid.updatedAt })).points, 88);
  assert.equal((await api(`${market}/${paid.id}/collect`, bob,
    { free: false, expectedPrice: 12, ifUpdatedAt: paid.updatedAt })).alreadyOwned, true);
  assert.equal((await api(`${market}/${free.id}/collect`, bob,
    { free: true, expectedPrice: 17, ifUpdatedAt: free.updatedAt })).points, 88);

  const claims = await Promise.all([quest(5), quest(5)]);
  assert.deepEqual(claims.map(result => result.alreadyClaimed).sort(), [false, true]);
  const { creator, ...retry } = await api('/api/quests/claim', bob, { questId, reward: 999, title: '改写重试' });
  assert.deepEqual(retry, { points: 93, alreadyClaimed: true });
  assert.equal(creator.titles.find(entry => entry.id === 'quest-10').progress, 0);
  // A quest id is scoped by account, not globally.
  assert.deepEqual(await api('/api/quests/claim', alice, { questId, reward: 2, title: 'Alice 探索' }),
    { points: 14, alreadyClaimed: false, creator: (await api('/api/auth/me', alice)).user.creator });

  const maxQuest = 'b'.repeat(32);
  await api('/api/auth/points', bob, { points: MAX_POINTS - 2 });
  await api('/api/quests/claim', bob, { questId: maxQuest, reward: 3, title: '不可溢出' }, 409);
  assert.equal((await api('/api/auth/me', bob)).user.points, MAX_POINTS - 2);
  await api('/api/auth/points', bob, { points: 2 });
  assert.deepEqual(await api('/api/quests/claim', bob, { questId: maxQuest, reward: 3, title: '重试成功' }),
    { points: 5, alreadyClaimed: false, creator: (await api('/api/auth/me', bob)).user.creator });

  const page = await api(`${archive}?kind=ledger&limit=100`, bob);
  assert.equal(page.total, 9);
  assert.deepEqual(page.items.slice(0, 6).map(({ kind, amount, balance, label }) => ({ kind, amount, balance, label })), [
    { kind: 'quest', amount: 3, balance: 5, label: '重试成功' },
    { kind: 'set', amount: -(MAX_POINTS - 4), balance: 2, label: '' },
    { kind: 'set', amount: MAX_POINTS - 95, balance: MAX_POINTS - 2, label: '' },
    { kind: 'quest', amount: 5, balance: 93, label: '初次探索' },
    { kind: 'collect', amount: 0, balance: 88, label: '免费收录品' },
    { kind: 'collect', amount: -12, balance: 88, label: '付费收录品' },
  ]);
  const refund = page.items.find(item => item.kind === 'refund');
  const redeem = page.items.find(item => item.kind === 'redeem');
  assert.deepEqual([redeem.amount, redeem.balance, redeem.label], [-30, 70, '兑换回音石']);
  assert.deepEqual([refund.amount, refund.balance, refund.label], [30, 100, '兑换回音石']);
  assert.deepEqual(await api(`${archive}?kind=ledger&limit=2&offset=0`, alice).then(result => result.items.map(item => item.kind)), ['quest', 'workshop_sale']);
});

test('redeem rejects free and ambiguous sources, checks main item prices, and replays the original operation after repricing', async t => {
  const { api, admin, alice } = await start(t);
  const defaultItemId = 'main.echo';
  const purchase = { operationId, defaultItemId, price: 12 };
  const pay = (body, status) => api(redeem, alice, body, status);
  for (const free of [true, false, 0, null, 'false']) await pay({ operationId, price: 0, free }, 400);
  await pay({ ...purchase, offerId: 'also-present' }, 400);
  for (const key of ['offerId', 'defaultItemId']) {
    for (const id of ['', ' ', 'a/b', 'x'.repeat(97), null, 1, ['a']]) await pay({ operationId, price: 12, [key]: id }, 400);
    await pay({ operationId, price: 0, [key]: 'missing' }, 409);
  }
  const main = privatePackage(defaultItemId, '回音石');
  const publish = (item, expectedRevision) => api('/api/default-items', admin, { item, expectedRevision });
  assert.match((await api('/api/default-items', alice, { item: main, expectedRevision: 0 }, 403)).error, /主线道具/);
  await publish(main, 0);
  await pay(purchase, 402);
  await api('/api/auth/points', alice, { points: 50 });
  for (const price of [0, 11, 13]) await pay({ ...purchase, price }, 409);
  assert.equal((await api(`${archive}?kind=ledger`, alice)).total, 1);
  assert.deepEqual(await Promise.all([pay(purchase), pay(purchase)]), [{ points: 38 }, { points: 38 }]);

  await publish({ ...main, meta: { ...main.meta, revision: 2, redeem_price: 0 } }, 1);
  assert.deepEqual(await pay({ ...purchase, label: '重试' }), { points: 38 });
  await pay({ ...purchase, free: false }, 400);
  await pay({ ...purchase, price: 0 }, 409);
  await pay({ ...purchase, defaultItemId: 'other' }, 409);
  await pay({ operationId, offerId: defaultItemId, price: 12 }, 409);
  const next = { ...purchase, operationId: '2'.repeat(32) };
  await pay(next, 409);
  assert.deepEqual(await pay({ ...next, price: 0 }), { points: 38 });
  assert.deepEqual(await api('/api/auth/refund', alice, { operationId }), { points: 50 });
  assert.deepEqual(await pay(purchase), { points: 50 });
  assert.deepEqual(await pay({ operationId: '3'.repeat(32), price: 2 }), { points: 48 });
  const page = await api(`${archive}?kind=ledger`, alice);
  assert.deepEqual(page.items.map(item => item.amount), [-2, 12, 0, -12, 50]);
});

test('offer redemption uses each owner’s collected redeem_price even after free collection, repricing and deletion', async t => {
  const { api, admin, alice, bob } = await start(t);
  const pack = privatePackage('package.id', '已收录商品');
  pack.meta.point_price = 17;
  const content = JSON.stringify(pack);
  const { item } = await api(market, alice, { name: '快照价', content }, 201);
  const collect = (token, row) => api(`${market}/${row.id}/collect`, token, {
    free: true, expectedPrice: 17, ifUpdatedAt: row.updatedAt,
  });
  const body = { operationId, offerId: item.id, price: 12 };
  await api('/api/auth/points', bob, { points: 30 });
  await api(redeem, bob, body, 409);
  assert.equal((await collect(bob, item)).points, 30);
  await api(redeem, alice, body, 409);
  await api(redeem, bob, { ...body, offerId: pack.meta.id }, 409);
  await api(redeem, bob, { ...body, free: true }, 400);
  for (const price of [0, 17]) await api(redeem, bob, { ...body, price }, 409);

  pack.meta.redeem_price = 0;
  const changed = (await api(market, alice, { ...item, ifUpdatedAt: item.updatedAt, content: JSON.stringify(pack) }, 201)).item;
  await collect(admin, changed);
  await api(`${market}/${item.id}`, alice, undefined, 200, 'DELETE');
  await api(redeem, bob, { ...body, price: 0 }, 409);
  await api(redeem, admin, body, 409);
  assert.deepEqual(await api(redeem, admin, { ...body, price: 0 }), { points: 0 });
  assert.deepEqual(await api(redeem, bob, body), { points: 18 });
  assert.deepEqual(await api(redeem, bob, body), { points: 18 });
  const ledger = await api(`${archive}?kind=ledger`, bob);
  assert.deepEqual(ledger.items.map(item => item.amount), [-12, 0, 30]);
});

test('missing snapshot prices fail closed and a failed redemption ledger rolls back the source and debit', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  repo.createUser({ id: 'u', username: 'u', passwordHash: 'test', role: 'user', createdAt: 't', updatedAt: 't' });
  repo.setPoints('u', 20);
  const add = db.prepare(`INSERT INTO workshop_collections(user_id, entry_id, name, content, author_name)
    VALUES ('u', ?, '旧快照', ?, '作者')`);
  const pay = (offerId, price) => repo.redeemPoints('u', operationId, price, '', { offerId });
  add.run('text', '无商品包');
  add.run('absent', workshopContent(0));
  add.run('invalid', JSON.stringify({ format: 'arcadia-item', version: 2, meta: { redeem_price: '0' } }));
  for (const id of ['text', 'absent', 'invalid']) assert.equal(pay(id, 0).kind, 'priceMismatch');
  add.run('valid', JSON.stringify(privatePackage('echo', '回音石')));
  db.exec(`CREATE TEMP TRIGGER reject_redeem BEFORE INSERT ON point_ledger WHEN NEW.kind = 'redeem'
    BEGIN SELECT RAISE(ABORT, 'reject redeem'); END`);
  assert.throws(() => pay('valid', 12), /reject redeem/);
  assert.equal(repo.getUser('u').points, 20);
  assert.equal(db.prepare('SELECT COUNT(*) FROM point_redemptions').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM point_redemption_sources').pluck().get(), 0);
  assert.equal(repo.pagePointLedger('u').total, 1);
});

test('point ledger and quest writes roll back atomically with failed collection or ledger inserts', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  const now = new Date().toISOString();
  for (const id of ['author', 'reader']) repo.createUser({ id, username: id, passwordHash: 'test', role: 'user', createdAt: now, updatedAt: now });
  repo.setPoints('reader', 20);
  repo.saveAdminEntry({ id: 'atomic-collect', name: '原子收录', uid: 'atomic-collect', module: 'workshop', worldbookName: '',
    content: workshopContent(8), category: '商品', strategyJson: '{}', positionJson: '{}', enabled: 1, authorId: 'author', createdAt: now, updatedAt: now });
  const collect = () => repo.collectWorkshopEntry('atomic-collect', 'reader', {
    free: false, expectedPrice: 8, ifUpdatedAt: now,
  });
  const before = repo.pagePointLedger('reader');
  db.exec(`CREATE TEMP TRIGGER reject_snapshot BEFORE INSERT ON workshop_collections
    BEGIN SELECT RAISE(ABORT, 'reject snapshot'); END`);
  assert.throws(collect, /reject snapshot/);
  assert.equal(repo.getUser('reader').points, 20);
  assert.equal(repo.getUser('author').points, 0);
  assert.equal(repo.pagePointLedger('author').total, 0);
  assert.deepEqual(repo.pagePointLedger('reader'), before);
  assert.equal(repo.getWorldbookEntry('atomic-collect').downloadCount, 0);
  db.exec('DROP TRIGGER reject_snapshot');
  assert.equal(collect().points, 12);
  assert.equal(repo.getUser('author').points, 8);
  assert.equal(repo.pagePointLedger('reader').total, 2); // initial set and the successful collection only
  db.exec(`CREATE TEMP TRIGGER reject_quest_ledger BEFORE INSERT ON point_ledger WHEN NEW.kind = 'quest'
    BEGIN SELECT RAISE(ABORT, 'reject quest ledger'); END`);
  assert.throws(() => repo.claimQuest('reader', 'c'.repeat(32), 5, '事务测试'), /reject quest ledger/);
  assert.equal(repo.getUser('reader').points, 12);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM quest_claims WHERE user_id = ?').get('reader').total, 0);
  assert.equal(repo.pagePointLedger('reader').total, 2);
  db.exec('DROP TRIGGER reject_quest_ledger');
  assert.deepEqual(repo.claimQuest('reader', 'c'.repeat(32), 5, '事务测试'), { points: 17, alreadyClaimed: false });
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('account-data migration is additive and repeatable on a legacy SQLite database', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users VALUES ('legacy-user', 'legacy');
    CREATE TABLE workshop_collections(user_id TEXT NOT NULL, entry_id TEXT NOT NULL, name TEXT NOT NULL,
      content TEXT NOT NULL, author_name TEXT NOT NULL, PRIMARY KEY(user_id, entry_id));
    INSERT INTO workshop_collections VALUES ('legacy-user', 'legacy-offer', '旧快照', '旧内容', '旧作者');
    CREATE TABLE point_redemptions(user_id TEXT NOT NULL, operation_id TEXT NOT NULL, price INTEGER NOT NULL,
      refunded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, operation_id));
    INSERT INTO point_redemptions VALUES ('legacy-user', 'legacy-operation', 7, 0);
    CREATE TABLE point_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('set', 'collect', 'redeem', 'refund', 'quest')),
      amount INTEGER NOT NULL, balance INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '',
      reference_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE INDEX idx_point_ledger_page ON point_ledger(user_id, id DESC);
    CREATE UNIQUE INDEX idx_point_ledger_reference ON point_ledger(user_id, kind, reference_id) WHERE reference_id <> '';
    INSERT INTO point_ledger VALUES (7, 'legacy-user', 'redeem', -7, 10, 'Old item', 'legacy-operation', 'old');
    INSERT INTO point_ledger VALUES (20, 'legacy-user', 'set', 9, 19, '', '', 'later');
    DELETE FROM point_ledger WHERE id = 20;`);
  const originalLedger = db.prepare('SELECT * FROM point_ledger').all();
  installAccountData(db);
  installAccountData(db);
  assert.deepEqual(db.prepare('SELECT * FROM point_ledger').all(), originalLedger);
  const addSale = db.prepare(`INSERT INTO point_ledger(user_id, kind, amount, balance, label, reference_id, created_at)
    VALUES ('legacy-user', 'workshop_sale', 4, 14, 'Current item', 'sale', 'now')`);
  assert.equal(addSale.run().lastInsertRowid, 21);
  assert.throws(() => addSale.run(), /UNIQUE constraint/);
  assert.deepEqual(db.prepare('SELECT * FROM workshop_collections').get(), {
    user_id: 'legacy-user', entry_id: 'legacy-offer', name: '旧快照', content: '旧内容', author_name: '旧作者',
  });
  assert.deepEqual(db.prepare('SELECT * FROM point_redemptions').get(), {
    user_id: 'legacy-user', operation_id: 'legacy-operation', price: 7, refunded: 0,
  });
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name IN (\'user_archive\', \'point_ledger\', \'quest_claims\') ORDER BY name').all(), [
    { name: 'point_ledger' }, { name: 'quest_claims' }, { name: 'user_archive' },
  ]);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

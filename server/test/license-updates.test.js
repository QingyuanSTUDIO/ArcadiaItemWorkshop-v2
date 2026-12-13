import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepository, openDatabase } from '../src/database.js';
import { createLicenseUpdates } from '../src/license-updates.js';
import { ValidationError } from '../src/validation.js';

const id = 'offer.1-a_b';
const now = '2026-01-01T00:00:00.000Z';
const product = {
  format: 'arcadia-item', version: 2,
  meta: { id: 'stone.echo', revision: 2, category: '道具', tags: ['记忆'], point_price: 7, redeem_price: 3 },
  item: { item_name: '回音石', item_type: '工具', quantity: 1, unit: '枚', quality: '普通', effect: ['录音'] },
  lore: { keywords: ['回音'], background: '山谷' }, display: { summary: '回放声音' },
};
const pack = (meta = {}, fields = {}) => JSON.stringify({ ...product, meta: { ...product.meta, ...meta }, ...fields });
const confirm = ({ snapshot, latest }) => ({ expectedSnapshot: snapshot, expectedLatest: latest });

function setup(t, content = pack()) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  for (const user of ['author', 'alice', 'bob']) {
    repo.createUser({ id: user, username: user, role: user === 'author' ? 'admin' : 'user',
      passwordHash: 'test', createdAt: now, updatedAt: now });
  }
  db.prepare(`INSERT INTO worldbook_entries(id, module, uid, name, content, author_id, created_at, updated_at)
    VALUES (?, 'workshop', ?, '山谷回音', ?, 'author', ?, ?)`).run(id, id, content, now, now);
  repo.setPoints('alice', 100);
  const collect = (user, free = false) => repo.collectWorkshopEntry(id, user, { free, expectedPrice: 7, ifUpdatedAt: now });
  const original = collect('alice').item;
  const { check, update, restore } = createLicenseUpdates(db, repo.getWorkshopVocabulary);
  const info = (user = 'alice') => check(user, { ids: [id] }).items[0];
  const saved = (user = 'alice') => repo.pageArchive(user, 'license', 0, 50).items[0];
  const edit = (text, name = original.name) => db.prepare('UPDATE worldbook_entries SET name = ?, content = ? WHERE id = ?')
    .run(name, text, id);
  const writes = () => db.prepare('SELECT total_changes()').pluck().get();
  return { db, repo, collect, original, check, update, restore, info, saved, edit, writes };
}

test('validates exact request bodies, string IDs, batch bounds, uniqueness and both fingerprints', t => {
  const { check, update, restore, info, writes } = setup(t);
  const expected = confirm(info());
  const before = writes();
  const ids = Array.from({ length: 50 }, (_, i) => `offer.${50 - i}`);
  ids[7] = 'Z'.repeat(96);
  ids[41] = id;
  const page = check('alice', { ids });
  assert.deepEqual(page.items.map(row => row.id), ids);
  assert.deepEqual(page.items[41], info());
  for (const body of [undefined, null, [], {}, { ids: id }, { ids: [] }, { ids: [...ids, 'extra'] },
    { ids: [id, id] }, { ids: Array(1) }, { ids: [id], userId: 'alice' }]) {
    assert.throws(() => check('bob', body), ValidationError);
  }
  for (const bad of [null, 1, true, {}, [id], '', ' ', 'x\n', 'a/b', 'a b', '中文', 'x'.repeat(97)]) {
    assert.throws(() => check('alice', { ids: [id, bad] }), ValidationError);
    assert.throws(() => update('alice', bad, expected), ValidationError);
    assert.throws(() => restore('alice', bad, { expectedSnapshot: expected.expectedSnapshot }), ValidationError);
  }
  for (const body of [null, undefined, [], {}, { ...expected, userId: 'alice' }, { ...expected, content: pack() }]) {
    assert.throws(() => update('bob', id, body), ValidationError);
  }
  for (const key of ['expectedSnapshot', 'expectedLatest']) {
    for (const value of [undefined, null, 3, [expected[key]], 'a'.repeat(63), 'z'.repeat(64), 'a'.repeat(65)]) {
      assert.throws(() => update('alice', id, { ...expected, [key]: value }), ValidationError);
    }
  }
  for (const body of [null, undefined, [], {}, expected, { expectedSnapshot: 0 }, { expectedSnapshot: 'x'.repeat(64) },
    { expectedSnapshot: expected.expectedSnapshot, userId: 'alice' }]) {
    assert.throws(() => restore('bob', id, body), ValidationError);
  }
  for (const user of [null, '', ' ', 1, ['alice']]) {
    assert.throws(() => restore(user, id, { expectedSnapshot: expected.expectedSnapshot }), ValidationError);
    assert.throws(() => check(user, { ids: [id] }), ValidationError);
    assert.throws(() => update(user, id, expected), ValidationError);
  }
  assert.equal(writes(), before);
});

test('authors, downloaders and unknown IDs reveal no license data and cannot claim another account’s snapshot', t => {
  const { repo, edit, check, info, update, restore, writes } = setup(t);
  repo.incrementWorldbookDownload(id, 'bob');
  edit(pack({ revision: 3 }));
  const expected = confirm(info());
  const before = writes();
  for (const user of ['author', 'bob']) {
    assert.deepEqual(check(user, { ids: [id, 'missing'] }), {
      items: [{ id, status: 'unowned' }, { id: 'missing', status: 'unowned' }],
    });
    assert.deepEqual(update(user, id, expected), { kind: 'missing' });
    assert.deepEqual(restore(user, id, { expectedSnapshot: expected.expectedSnapshot }), { kind: 'missing' });
    assert.equal(repo.pageArchive(user, 'license', 0, 50).total, 0);
  }
  assert.equal(writes(), before);
});

test('same-revision content edits change the digest while votes, downloads, timestamps and enabled do not', t => {
  const { db, repo, edit, info, update, original } = setup(t);
  const first = info();
  assert.match(first.snapshot, /^[0-9a-f]{64}$/);
  assert.deepEqual(first, { id, productId: product.meta.id, status: 'current', snapshot: first.snapshot, latest: first.snapshot,
    revision: 2, latestRevision: 2, redeemPrice: 3, latestRedeemPrice: 3,
    name: original.name, authorName: original.authorName, latestName: original.name });
  assert.deepEqual(update('alice', id, confirm(first)), { item: original, updated: false });
  repo.reactWorldbook(id, 'alice', 'like');
  repo.incrementWorldbookDownload(id, 'bob');
  db.prepare("UPDATE worldbook_entries SET updated_at = 'changed', enabled = 0 WHERE id = ?").run(id);
  assert.deepEqual(info(), first);
  const content = pack({}, { lore: { ...product.lore, background: '森林' } });
  edit(content);
  const next = info();
  assert.match(next.latest, /^[0-9a-f]{64}$/);
  assert.notEqual(next.latest, first.latest);
  assert.deepEqual(next, { ...first, status: 'update', latest: next.latest });
  repo.reactWorldbook(id, 'bob', 'dislike');
  db.prepare("UPDATE worldbook_entries SET updated_at = 'again' WHERE id = ?").run(id);
  assert.deepEqual(update('alice', id, confirm(next)), { item: { ...original, content }, updated: true });
  assert.equal(info().snapshot, next.latest);
});

test('SHA-256 fingerprints canonicalize JSON order, optional empty fields and keyword sets', t => {
  const { db, edit, info } = setup(t);
  const baseline = info();
  const equivalent = {
    display: { cover: '', summary: '回放声音' },
    version: 2,
    lore: { background: '山谷', keywords: [' 回音石 ', '回音', '回音'] },
    item: { effect: ['录音'], quality: '普通', unit: '枚', quantity: 1, item_type: '工具', item_name: '回音石', form: '', slot: '' },
    format: 'arcadia-item',
    meta: { redeem_price: 3, point_price: 7, tags: ['记忆'], category: '道具', revision: 2,
      world: '', author: 'stale package author', id: product.meta.id },
  };
  edit(JSON.stringify(equivalent));
  const stable = info();
  assert.equal(stable.status, 'current');
  assert.equal(stable.snapshot, baseline.snapshot);
  assert.equal(stable.latest, baseline.latest);
  assert.equal(stable.authorName, 'author');

  // Embedded display author is replaced by the linked account username; the actual author remains bound.
  edit(pack({ author: 'another stale display author' }));
  assert.equal(info().status, 'current');
  db.prepare("UPDATE users SET username = 'renamed author' WHERE id = 'author'").run();
  const renamed = info();
  assert.equal(renamed.status, 'update');
  assert.equal(renamed.snapshot, baseline.snapshot);
  assert.notEqual(renamed.latest, baseline.latest);

  // Body changes remain visible at the same revision and both prices.
  db.prepare("UPDATE users SET username = 'author' WHERE id = 'author'").run();
  const changed = pack({}, { item: { ...product.item, effect: ['录音', '回放'] } });
  edit(changed);
  const next = info();
  assert.equal(next.status, 'update');
  assert.equal(next.revision, baseline.revision);
  assert.equal(next.latestRevision, baseline.latestRevision);
  assert.equal(next.redeemPrice, baseline.redeemPrice);
  assert.equal(next.latestRedeemPrice, baseline.latestRedeemPrice);
  assert.notEqual(next.latest, baseline.latest);
});
test('only confirmation changes the buyer’s redeem price and retries never charge, download or vote', t => {
  const { db, repo, collect, edit, info, original, saved, update, writes } = setup(t);
  assert.deepEqual(collect('bob', true).item, original);
  repo.reactWorldbook(id, 'alice', 'like');
  const content = pack({ revision: 3, point_price: 999, redeem_price: 12 });
  edit(content, '新版回音');
  db.prepare("UPDATE users SET username = '新署名' WHERE id = 'author'").run();
  const before = writes();
  const next = info();
  assert.deepEqual(next, { id, productId: product.meta.id, status: 'update', snapshot: next.snapshot, latest: next.latest,
    revision: 2, latestRevision: 3, redeemPrice: 3, latestRedeemPrice: 12,
    name: original.name, authorName: original.authorName, latestName: '新版回音' });
  assert.deepEqual(saved(), original);
  assert.equal(writes(), before);
  const pay = (operation, price) => repo.redeemPoints('alice', operation.repeat(32), price, '', { offerId: id });
  assert.deepEqual(pay('a', 12), { kind: 'priceMismatch' });
  assert.deepEqual(pay('a', 3), { points: 90 });
  const paid = writes();
  const item = { id, name: '新版回音', content, authorName: '新署名' };
  assert.deepEqual(update('alice', id, confirm(next)), { item, updated: true });
  assert.deepEqual(update('alice', id, confirm(next)), { item, updated: false });
  assert.deepEqual(collect('alice'), { item, alreadyOwned: true, points: 90 });
  assert.deepEqual(saved(), item);
  assert.deepEqual(saved('bob'), original);
  assert.equal(info('bob').redeemPrice, 3);
  assert.equal(info().status, 'current');
  assert.equal(writes(), paid + 1);
  assert.equal(repo.getWorldbookEntry(id).downloadCount, 2);
  assert.equal(repo.getWorldbookEntry(id).likeCount, 1);
  assert.deepEqual(pay('a', 3), { points: 90 });
  assert.deepEqual(pay('b', 3), { kind: 'priceMismatch' });
  assert.deepEqual(pay('b', 12), { points: 78 });
  assert.deepEqual(repo.pagePointLedger('alice').items.map(row => row.amount), [-12, -3, -7, 100]);
});

test('review, transfer out of workshop and deletion preserve only the buyer’s existing snapshot', t => {
  const { db, repo, original, edit, info, update, restore, saved, writes } = setup(t);
  edit(pack({ revision: 3, redeem_price: 45 }), '下架的新名称');
  const next = info();
  const unavailable = { id, productId: product.meta.id, status: 'unavailable', snapshot: next.snapshot, latest: null,
    revision: 2, latestRevision: null, redeemPrice: 3, latestRedeemPrice: null,
    name: original.name, authorName: original.authorName, latestName: null };
  for (const change of ["UPDATE worldbook_entries SET moderation_status = 'review'",
    "UPDATE worldbook_entries SET module = 'worldbook', moderation_status = 'published'", 'DELETE FROM worldbook_entries']) {
    db.exec(change);
    const before = writes();
    assert.deepEqual(info(), unavailable);
    assert.deepEqual(info('bob'), { id, status: 'unowned' });
    assert.deepEqual(update('alice', id, confirm(next)), { kind: 'unavailable' });
    assert.deepEqual(restore('alice', id, { expectedSnapshot: next.snapshot }), { item: original });
    assert.deepEqual(saved(), original);
    assert.equal(writes(), before);
  }
  assert.deepEqual(repo.redeemPoints('alice', 'c'.repeat(32), 3, '', { offerId: id }), { points: 90 });
});

test('restore verifies the exact owned bytes across devices and recovers a committed update after a lost reply', t => {
  const { db, repo, original, edit, info, update, writes } = setup(t);
  const { restore } = createLicenseUpdates(db, () => assert.fail('restoring a license needs no current vocabulary'));
  const item = { ...original, name: '新版', content: pack({ revision: 3, redeem_price: 0 }) };
  edit(item.content, item.name);
  const next = info();
  assert.match(next.snapshot, /^[0-9a-f]{64}$/);
  assert.match(next.latest, /^[0-9a-f]{64}$/);
  const oldVersion = { expectedSnapshot: next.snapshot };
  const newVersion = { expectedSnapshot: next.latest };
  const before = writes();
  assert.deepEqual(restore('alice', id, oldVersion), { item: original });
  assert.deepEqual(restore('alice', id, newVersion), { kind: 'conflict' });
  assert.equal(writes(), before);

  update('alice', id, confirm(next)); // The first device never received the response.
  repo.deleteWorldbookEntry(id);
  db.pragma('query_only = ON');
  const current = info();
  assert.equal(current.status, 'unavailable');
  assert.equal(current.snapshot, next.latest);
  assert.equal(current.productId, product.meta.id);
  const after = writes();
  assert.deepEqual(restore('alice', id, oldVersion), { kind: 'conflict' });
  assert.deepEqual(restore('alice', id, newVersion), { item });
  assert.deepEqual(restore('alice', id, { expectedSnapshot: current.snapshot }), { item });
  assert.deepEqual(restore('bob', id, newVersion), { kind: 'missing' });
  assert.equal(writes(), after);
});

test('rechecks both sides when the author or another device moves on, even at one revision', t => {
  const { db, edit, info, update, saved, original } = setup(t);
  const first = pack({ redeem_price: 0 });
  const second = pack({ redeem_price: 5 });
  edit(first);
  const a = confirm(info());
  edit(second);
  const b = confirm(info());
  assert.deepEqual(update('alice', id, a), { kind: 'conflict' });
  assert.deepEqual(saved(), original);
  edit(first);
  assert.equal(update('alice', id, a).updated, true);
  assert.equal(info().redeemPrice, 0);
  edit(second);
  assert.equal(info().latest, b.expectedLatest);
  assert.deepEqual(update('alice', id, b), { kind: 'conflict' });
  assert.deepEqual(update('alice', id, a), { kind: 'conflict' });
  assert.equal(saved().content, first);
  const fresh = confirm(info());
  db.prepare('DELETE FROM workshop_collections WHERE user_id = ? AND entry_id = ?').run('alice', id);
  assert.deepEqual(update('alice', id, fresh), { kind: 'missing' });
  assert.equal(saved(), undefined);
});

test('invalid products, foreign meta IDs, rollbacks and damaged snapshots fail closed', t => {
  const { db, edit, info, check, update, original, saved, writes } = setup(t);
  edit(pack({ revision: 3 }));
  const expected = confirm(info());
  for (const text of ['{', '旧文本', JSON.stringify({ format: 'arcadia-item', version: 2,
    meta: { tags: [], point_price: 1, redeem_price: 3 }, item: { quality: '普通' } }),
    pack({ id: 'other', revision: 8 }), pack({ revision: 1 }), pack({ revision: 2.5 }), pack({ redeem_price: -1 }),
    pack({ redeem_price: undefined }), pack({ point_price: '0' }), pack({ tags: ['旧标签'] }),
    pack({}, { lore: { keywords: [], background: '{{unsafe}}' } }), pack() + ' '.repeat(20000)]) {
    edit(text);
    const before = writes();
    const { items } = check('alice', { ids: [id, 'unknown'] });
    assert.equal(items[0].status, 'invalid');
    assert.equal(items[0].productId, product.meta.id);
    assert.deepEqual(items[1], { id: 'unknown', status: 'unowned' });
    assert.deepEqual(update('alice', id, expected), { kind: 'invalid' });
    assert.deepEqual(saved(), original);
    assert.equal(writes(), before);
  }
  edit(pack({ revision: 3 }));
  db.prepare('UPDATE workshop_collections SET content = ? WHERE user_id = ?').run('broken', 'alice');
  assert.equal(info().status, 'invalid');
  assert.equal(info().productId, null);
  assert.deepEqual(update('alice', id, confirm(info())), { kind: 'invalid' });
  assert.equal(saved().content, 'broken');
});

test('legacy licenses can adopt a complete product checked against the live vocabulary in each transaction', t => {
  const legacy = pack({ category: '商品', tags: ['旧标签'] }, { item: { ...product.item, item_type: '旧式道具' } });
  const { db, repo, edit, saved } = setup(t, legacy);
  const before = repo.getWorkshopVocabulary();
  const after = repo.appendWorkshopVocabulary('author', { kind: 'type', group: '道具', value: '录音石', expectedRevision: 1 });
  const content = pack({ revision: 3 }, { item: { ...product.item, item_type: '录音石' } });
  edit(content);
  let vocabulary = after;
  const { check, update } = createLicenseUpdates(db, () => {
    assert.equal(db.inTransaction, true);
    return vocabulary;
  });
  const [next] = check('alice', { ids: [id] }).items;
  assert.equal(next.status, 'update');
  vocabulary = before;
  assert.deepEqual(update('alice', id, confirm(next)), { kind: 'invalid' });
  assert.equal(saved().content, legacy);
  vocabulary = after;
  assert.equal(update('alice', id, confirm(next)).updated, true);
  assert.equal(saved().content, content);
});

test('a failed SQLite write rolls the snapshot back', t => {
  const { db, edit, info, update, original, saved } = setup(t);
  edit(pack({ revision: 3 }));
  const expected = confirm(info());
  db.exec(`CREATE TEMP TRIGGER fail_update AFTER UPDATE ON workshop_collections BEGIN
    SELECT RAISE(FAIL, 'test write failure'); END`);
  assert.throws(() => update('alice', id, expected), /test write failure/);
  assert.equal(db.inTransaction, false);
  assert.deepEqual(saved(), original);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startLocalApi } from '../scripts/local-api.mjs';
import { createRepository, openDatabase } from '../src/database.js';
import { MAX_POINTS } from '../src/points.js';

const market = '/api/worldbook/workshop';
const redeem = '/api/auth/redeem';
const confirm = `${redeem}/confirm`;
const refund = '/api/auth/refund';
const commission = '/api/admin/workshop/commission';
const content = (price, redeemPrice) => JSON.stringify({ format: 'arcadia-item', version: 2,
  meta: { tags: ['魔法'], point_price: price, redeem_price: redeemPrice, author: 'bob' }, item: { quality: '普通' } });
const purchase = (item, free = false) => ({ free, expectedPrice: JSON.parse(item.content).meta.point_price, ifUpdatedAt: item.updatedAt });
const sales = (api, token) => api('/api/archive?kind=ledger', token).then(page => page.items.filter(row => row.kind === 'workshop_sale'));
const points = (api, token) => api('/api/auth/me', token).then(({ user }) => user.points);
async function publish(api, token, name, price, redeemPrice) {
  return (await api(market, token, { name, content: content(price, redeemPrice) }, 201)).item;
}

test('positive first collections transfer all points once; cap rejection is atomic and set preserves sales', async t => {
  const { api, alice, bob, admin } = await startLocalApi(t);
  const item = await publish(api, alice, 'Paid collection', 12, 8);
  const collect = (buyer, status, free) => api(`${market}/${item.id}/collect`, buyer, purchase(item, free), status);
  await api('/api/auth/points', bob, { points: 30 });
  await api('/api/auth/points', alice, { points: MAX_POINTS - 11 });
  assert.equal((await collect(bob, 409)).code, 'payout_unavailable');
  assert.equal(await points(api, bob), 30);
  assert.equal(await points(api, alice), MAX_POINTS - 11);
  assert.deepEqual(await sales(api, alice), []);
  assert.equal((await api('/api/archive?kind=license', bob)).total, 0);
  assert.equal((await api(market, bob)).items.find(row => row.id === item.id).downloadCount, 0);

  await api('/api/auth/points', alice, { points: MAX_POINTS - 12 });
  const results = await Promise.all([collect(bob), collect(bob)]);
  assert.deepEqual(results.map(row => row.alreadyOwned).sort(), [false, true]);
  assert.ok(results.every(row => row.points === 18 && !Object.hasOwn(row.item, 'authorId')));
  const history = await sales(api, alice);
  assert.deepEqual(history.map(({ amount, balance, label }) => [amount, balance, label]), [[12, MAX_POINTS, item.name]]);
  assert.equal((await collect(admin, 200, true)).points, 0);
  assert.equal((await collect(alice)).points, MAX_POINTS - 12);
  const free = await publish(api, alice, 'Zero price', 0, 0);
  assert.equal((await api(`${market}/${free.id}/collect`, bob, purchase(free))).points, 18);
  await api('/api/auth/points', alice, { points: 7 });
  assert.deepEqual(await sales(api, alice), history);
  const { items: [latest] } = await api('/api/archive?kind=ledger', alice);
  assert.deepEqual([latest.kind, latest.amount, latest.balance], ['set', 7 - (MAX_POINTS - 12), 7]);
});

test('opt-in redemption stays pending through retries and caps, then settles once after source deletion', async t => {
  const { api, alice, bob } = await startLocalApi(t);
  const item = await publish(api, alice, 'Trusted license name', 3, 8);
  await api('/api/auth/points', bob, { points: 30 });
  await api('/api/auth/points', alice, { points: MAX_POINTS - 7 });
  await api(`${market}/${item.id}/collect`, bob, purchase(item, true));
  await api(`${market}/${item.id}`, alice, undefined, 200, 'DELETE');
  const operationId = 'a'.repeat(32);
  const key = { operationId };
  const pay = { ...key, price: 8, offerId: item.id, confirmDelivery: true, label: 'Buyer label' };
  await api(confirm, '', key, 401);
  await api(confirm, bob, { operationId: 'invalid' }, 400);
  await api(confirm, bob, key, 404);
  await api(redeem, bob, { ...pay, confirmDelivery: 'true' }, 400);
  assert.deepEqual(await api(redeem, bob, pay), { points: 22, deliveryPending: true });
  assert.deepEqual(await api(redeem, bob, { ...pay, confirmDelivery: false }), { points: 22, deliveryPending: true });
  await api(redeem, bob, { ...pay, price: 9 }, 409);
  await api(confirm, alice, key, 404);
  assert.equal((await api(confirm, bob, key, 409)).code, 'payout_unavailable');
  assert.deepEqual(await sales(api, alice), []);
  assert.deepEqual(await api(redeem, bob, pay), { points: 22, deliveryPending: true });
  await api('/api/auth/points', alice, { points: MAX_POINTS - 8 });
  assert.deepEqual(await Promise.all([api(confirm, bob, key), api(confirm, bob, { operationId: operationId.toUpperCase() })]),
    [{ points: 22 }, { points: 22 }]);
  assert.deepEqual(await api(redeem, bob, pay), { points: 22 });
  await api(refund, bob, key, 409);
  assert.equal(await points(api, bob), 22);
  assert.deepEqual((await sales(api, alice)).map(({ amount, balance, label }) => [amount, balance, label]), [[8, MAX_POINTS, item.name]]);
});

test('refund voids payout; legacy, self, zero and unbound operations stay refundable', async t => {
  const { api, alice, bob } = await startLocalApi(t);
  const item = await publish(api, alice, 'Redeemable', 0, 5);
  const free = await publish(api, alice, 'Free redemption', 0, 0);
  for (const [offer, buyer] of [[item, bob], [item, alice], [free, bob]]) {
    await api(`${market}/${offer.id}/collect`, buyer, purchase(offer));
  }
  for (const account of [bob, alice]) await api('/api/auth/points', account, { points: 20 });
  const operationId = 'b'.repeat(32);
  const key = { operationId };
  const pay = { ...key, price: 5, offerId: item.id, confirmDelivery: true };
  assert.deepEqual(await api(redeem, bob, pay), { points: 15, deliveryPending: true });
  assert.deepEqual(await api(refund, bob, key), { points: 20 });
  assert.deepEqual(await api(refund, bob, key), { points: 20 });
  assert.deepEqual(await api(redeem, bob, pay), { points: 20 });
  assert.equal((await api(confirm, bob, key, 409)).code, 'redemption_refunded');

  for (const [digit, account, source] of [
    ['1', bob, { price: 5, offerId: item.id }],
    ['2', alice, { price: 5, offerId: item.id, confirmDelivery: true }],
    ['3', bob, { price: 0, offerId: free.id, confirmDelivery: true }],
    ['4', bob, { price: 5, confirmDelivery: true }],
  ]) {
    const key = { operationId: digit.repeat(32) };
    assert.deepEqual(await api(redeem, account, { ...key, ...source }), { points: 20 - source.price });
    assert.deepEqual(await api(redeem, account, { ...key, ...source, confirmDelivery: true }), { points: 20 - source.price });
    assert.deepEqual(await api(confirm, account, key), { points: 20 - source.price });
    assert.deepEqual(await api(refund, account, key), { points: 20 });
  }
  assert.deepEqual(await sales(api, alice), []);
});

test('confirmation and refund racing on the same redemption produce only one outcome', async t => {
  const { api, alice, bob } = await startLocalApi(t);
  const item = await publish(api, alice, 'Refund race', 0, 5);
  await api(`${market}/${item.id}/collect`, bob, purchase(item));
  await api('/api/auth/points', bob, { points: 20 });
  const key = { operationId: 'c'.repeat(32) };
  await api(redeem, bob, { ...key, price: 5, offerId: item.id, confirmDelivery: true });
  const [posted, reversed] = await Promise.all([api(confirm, bob, key, [200, 409]), api(refund, bob, key, [200, 409])]);
  assert.deepEqual([posted.status, reversed.status].sort(), [200, 409]);
  if (posted.status === 200) {
    assert.equal(await points(api, bob), 15);
    assert.deepEqual((await sales(api, alice)).map(row => row.amount), [5]);
  } else {
    assert.equal(posted.data.code, 'redemption_refunded');
    assert.equal(await points(api, bob), 20);
    assert.deepEqual(await sales(api, alice), []);
  }
});

test('legacy resolution uses the trusted entry, not the snapshot display author', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  const now = new Date().toISOString();
  for (const id of ['alice', 'bob', 'other']) {
    repo.createUser({ id, username: id, passwordHash: 'test', role: 'user', createdAt: now, updatedAt: now });
  }
  const pack = content(3, 2);
  const entry = (id, authorId) => repo.saveAdminEntry({ id, name: id, uid: id, module: 'workshop', worldbookName: '', content: pack,
    category: '商品', strategyJson: '{}', positionJson: '{}', enabled: 1, authorId, createdAt: now, updatedAt: now });
  const legacy = db.prepare(`INSERT INTO workshop_collections(user_id, entry_id, name, content, author_name)
    VALUES ('bob', ?, 'Legacy license', ?, 'other')`);
  entry('live', 'alice');
  legacy.run('live', pack);
  db.exec("UPDATE worldbook_entries SET moderation_status = 'review', delisted = 1 WHERE id = 'live'");
  legacy.run('orphan', pack);
  entry('new-authorless', 'no-such-account');
  repo.setPoints('bob', 30);
  assert.equal(repo.collectWorkshopEntry('new-authorless', 'bob', { free: false, expectedPrice: 3, ifUpdatedAt: now }).points, 27);
  db.exec("UPDATE worldbook_entries SET author_id = 'other' WHERE id = 'new-authorless'");

  assert.deepEqual(repo.redeemPoints('bob', '1', 2, '', { offerId: 'live', confirmDelivery: true }), { points: 25, deliveryPending: true });
  db.exec("UPDATE worldbook_entries SET author_id = 'other' WHERE id = 'live'");
  db.exec(`CREATE TEMP TRIGGER reject_sale BEFORE INSERT ON point_ledger WHEN NEW.kind = 'workshop_sale'
    BEGIN SELECT RAISE(ABORT, 'reject workshop sale'); END`);
  assert.throws(() => repo.confirmRedemption('bob', '1'), /reject workshop sale/);
  assert.equal(repo.getUser('alice').points, 0);
  assert.deepEqual(repo.redeemPoints('bob', '1', 2, '', { offerId: 'live' }), { points: 25, deliveryPending: true });
  db.exec('DROP TRIGGER reject_sale');
  assert.deepEqual(repo.confirmRedemption('bob', '1'), { points: 25 });
  assert.deepEqual(repo.redeemPoints('bob', '2', 2, '', { offerId: 'orphan', confirmDelivery: true }), { points: 23 });
  assert.deepEqual(repo.redeemPoints('bob', '3', 2, '', { offerId: 'new-authorless', confirmDelivery: true }), { points: 21 });
  assert.equal(repo.getUser('alice').points, 2);
  assert.equal(repo.getUser('other').points, 0);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('only admins can configure workshop commissions and each rate must be an integer percentage', async t => {
  const { api, admin, alice } = await startLocalApi(t);
  const settings = { collectionPercent: 10, firstRedemptionPercent: 20, repeatRedemptionPercent: 30 };
  assert.deepEqual(await api(commission, admin), { collectionPercent: 0, firstRedemptionPercent: 0, repeatRedemptionPercent: 0, total: 0, recent: [] });
  await api(commission, alice, undefined, 401);
  await api(commission, alice, settings, 401);
  for (const value of [-1, 101, 10.5, '25', null, undefined]) {
    await api(commission, admin, { ...settings, repeatRedemptionPercent: value }, 400);
  }
  assert.deepEqual(await api(commission, admin, settings), { ...settings, total: 0, recent: [] });
  assert.deepEqual(await api(commission, admin), { ...settings, total: 0, recent: [] });
});

test('buyers pay list price while author and platform split each settled workshop sale exactly once', async t => {
  const { api, admin, alice, bob } = await startLocalApi(t);
  const settings = { collectionPercent: 20, firstRedemptionPercent: 10, repeatRedemptionPercent: 50 };
  await api(commission, admin, settings);
  const item = await publish(api, alice, 'Commissioned item', 19, 13);
  const other = await publish(api, alice, 'Another item', 0, 13);
  const collect = (offer, user, free) => api(`${market}/${offer.id}/collect`, user, purchase(offer, free));
  await api('/api/auth/points', bob, { points: 100 });
  const purchases = await Promise.all([collect(item, bob), collect(item, bob)]);
  assert.deepEqual(purchases.map(row => row.points), [81, 81]);
  await collect(other, bob, true);
  await collect(item, admin, true);
  await api('/api/auth/points', admin, { points: 13 });

  const pay = (id, offer = item, buyer = bob) => api(redeem, buyer, { operationId: id.repeat(32), offerId: offer.id, price: 13, confirmDelivery: true });
  const settle = (id, buyer = bob) => api(confirm, buyer, { operationId: id.repeat(32) });
  assert.deepEqual(await pay('1'), { points: 68, deliveryPending: true });
  assert.deepEqual(await pay('2'), { points: 55, deliveryPending: true });
  assert.deepEqual(await api(refund, bob, { operationId: '1'.repeat(32) }), { points: 68 });
  assert.equal((await api(commission, admin)).total, 3);
  assert.equal(await points(api, alice), 16);
  await api(commission, admin, { ...settings, firstRedemptionPercent: 25 });
  await Promise.all([settle('2'), settle('2')]);

  assert.deepEqual(await pay('3'), { points: 55, deliveryPending: true });
  await api(commission, admin, { ...settings, firstRedemptionPercent: 25, repeatRedemptionPercent: 100 });
  assert.deepEqual(await pay('3'), { points: 55, deliveryPending: true });
  await Promise.all([settle('3'), settle('3')]);
  await api(refund, bob, { operationId: '3'.repeat(32) }, 409);
  for (const [id, offer, buyer] of [['4', other, bob], ['5', item, admin], ['6', item, bob]]) {
    await pay(id, offer, buyer);
    await settle(id, buyer);
  }
  assert.equal(await points(api, bob), 29);
  assert.equal(await points(api, admin), 0, 'platform fees are not credited to an editable user wallet');
  assert.equal(await points(api, alice), 55);
  assert.deepEqual((await sales(api, alice)).map(row => row.amount), [0, 10, 10, 7, 12, 16]);
  const { total, recent } = await api(commission, admin);
  assert.equal(total, 29);
  assert.deepEqual(recent.map(({ kind, gross, percent, amount }) => [kind, gross, percent, amount]), [
    ['repeat_redeem', 13, 100, 13], ['redeem', 13, 25, 3], ['redeem', 13, 25, 3],
    ['repeat_redeem', 13, 50, 6], ['redeem', 13, 10, 1], ['collect', 19, 20, 3],
  ]);
});

test('upgrade preserves pending author payouts and persisted rates survive reopening SQLite', t => {
  const path = join(tmpdir(), `arcadia-commission-${randomUUID()}.sqlite`);
  let db = openDatabase(path);
  t.after(() => { db.close(); rmSync(path, { force: true }); });
  let repo = createRepository(db);
  const now = new Date().toISOString();
  for (const id of ['author', 'buyer']) {
    repo.createUser({ id, username: id, passwordHash: 'test', role: 'user', createdAt: now, updatedAt: now });
  }
  repo.setPoints('buyer', 30);
  db.prepare(`INSERT INTO workshop_collections(user_id, entry_id, name, content, author_name, origin_author_id)
    VALUES ('buyer', 'old', 'Legacy item', ?, 'author', 'author')`).run(content(0, 10));
  const options = { offerId: 'old', confirmDelivery: true };
  assert.deepEqual(repo.redeemPoints('buyer', 'before', 10, '', options), { points: 20, deliveryPending: true });
  db.exec('ALTER TABLE point_redemption_payouts DROP COLUMN commission_percent; ALTER TABLE point_redemption_payouts DROP COLUMN repeat_redemption');
  db.close();

  db = openDatabase(path);
  repo = createRepository(db);
  const settings = { collectionPercent: 5, firstRedemptionPercent: 25, repeatRedemptionPercent: 50 };
  repo.setWorkshopCommission(settings);
  assert.deepEqual(repo.confirmRedemption('buyer', 'before'), { points: 20 });
  assert.equal(repo.getUser('author').points, 10);
  assert.equal(repo.readWorkshopCommission().total, 0);
  assert.deepEqual(repo.redeemPoints('buyer', 'after', 10, '', options), { points: 10, deliveryPending: true });
  db.close();

  db = openDatabase(path);
  repo = createRepository(db);
  assert.deepEqual(repo.readWorkshopCommission(), { ...settings, total: 0, recent: [] });
  db.exec(`CREATE TEMP TRIGGER reject_commission BEFORE INSERT ON workshop_commission_ledger
    BEGIN SELECT RAISE(ABORT, 'reject platform commission'); END`);
  assert.throws(() => repo.confirmRedemption('buyer', 'after'), /reject platform commission/);
  assert.equal(repo.getUser('author').points, 10);
  assert.deepEqual(repo.redeemPoints('buyer', 'after', 10, '', options), { points: 10, deliveryPending: true });
  db.exec('DROP TRIGGER reject_commission');
  assert.deepEqual(repo.confirmRedemption('buyer', 'after'), { points: 10 });
  assert.equal(repo.getUser('author').points, 15);
  assert.equal(repo.readWorkshopCommission().total, 5);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

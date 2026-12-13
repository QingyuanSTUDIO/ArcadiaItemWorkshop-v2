import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase, createRepository } from '../src/database.js';
import { WORKSHOP_TAGS, WORKSHOP_QUALITIES, validateWorkshopContent } from '../src/workshop-vocabulary.js';
import { CATEGORIES, ValidationError } from '../src/validation.js';

const now = '2025-01-01T00:00:00.000Z';
const content = (tags, quality) => JSON.stringify({ format: 'arcadia-item', version: 2, meta: { tags }, item: { quality } });
const entry = id => ({ id, name: id, uid: id, module: 'workshop', worldbookName: '', authorId: 'author',
  content: content(['记忆', '魔法'], '普通'), category: '商品', strategyJson: '{}', positionJson: '{}',
  enabled: 1, createdAt: now, updatedAt: now });

function setup(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  const user = id => repo.createUser({ id, username: id, role: 'user', passwordHash: 'test', createdAt: now, updatedAt: now });
  user('author');
  return { db, repo, user };
}

test('v2 packages require unique enumerated tags and one quality; legacy formats and categories are unchanged', () => {
  assert.deepEqual(CATEGORIES, ['商品', '综合商品', '生物', '药品', '改造', '特殊改造', '装备', '武器']);
  assert.equal(new Set(WORKSHOP_TAGS).size, 45);
  assert.ok(WORKSHOP_TAGS.includes('情趣用品'));
  assert.deepEqual(WORKSHOP_QUALITIES, ['劣质', '普通', '非凡', '稀有', '史诗', '传说', '神话', '至高']);
  for (const quality of WORKSHOP_QUALITIES) validateWorkshopContent(content([], quality));
  for (const tag of WORKSHOP_TAGS) validateWorkshopContent(content([tag], '普通'));
  validateWorkshopContent(content(WORKSHOP_TAGS.slice(0, 20), '至高'));
  for (const tags of [undefined, null, '记忆', [42], ['记忆', '记忆'], [' 魔法'], ['其他'], WORKSHOP_TAGS.slice(0, 21)]) {
    assert.throws(() => validateWorkshopContent(content(tags, '普通')), ValidationError);
  }
  for (const quality of [undefined, null, ['普通'], '特殊']) {
    assert.throws(() => validateWorkshopContent(content([], quality)), ValidationError);
  }
  for (const raw of ['旧文本', '{', 'null', JSON.stringify({ format: 'arcadia-item', version: 1 })]) validateWorkshopContent(raw);
});

test('SQL counts and orders the full match set but only maps the requested page', t => {
  const { db, repo } = setup(t);
  for (let i = 0; i < 61; i++) {
    const id = String(i).padStart(2, '0');
    repo.saveAdminEntry(entry(id));
    repo.updateWorldbookStats(id, { downloadCount: i % 4, likeCount: i % 3, reportCount: 0 });
  }
  const filter = { module: 'workshop', viewerId: 'author', productCategory: '道具', tags: ['记忆', '魔法'], query: '魔', quality: '普通' };
  const parse = t.mock.method(JSON, 'parse');
  const page = repo.pageWorldbookEntries({ ...filter, limit: 10, offset: 50 });
  assert.equal(page.total, 61);
  assert.equal(page.items.length, 10);
  assert.equal(page.items[0].id, '10');
  assert.ok(parse.mock.callCount() <= 20);
  assert.ok(parse.mock.calls.every(call => call.arguments[0] !== entry('x').content));
  parse.mock.restore();
  for (const [sort, first] of Object.entries({ newest: '60', oldest: '00', downloads_desc: '59',
    downloads_asc: '00', likes_desc: '59', likes_asc: '00', unknown: '60' })) {
    const a = repo.pageWorldbookEntries({ ...filter, sort, limit: 50 });
    const b = repo.pageWorldbookEntries({ ...filter, sort, limit: 50, offset: 50 });
    assert.equal(a.items[0].id, first);
    assert.equal(new Set([...a.items, ...b.items].map(item => item.id)).size, 61);
  }
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM creator_totals WHERE author_id = ?').all('author');
  assert.ok(plan.some(row => row.detail.includes('idx_workshop_creator') && row.detail.includes('author_id=?')));
});

test('100 distinct collectors across published works unlock once; review/deletion change totals, not history', t => {
  const { db, repo, user } = setup(t);
  const stats = () => repo.getCreator('author');
  repo.saveAdminEntry(entry('one'));
  repo.saveAdminEntry(entry('two'));
  for (let i = 1; i <= 100; i++) user(`u${i}`);
  for (let i = 1; i <= 99; i++) repo.incrementWorldbookDownload('one', `u${i}`);
  repo.incrementWorldbookDownload('two', 'u1');
  repo.incrementWorldbookDownload('one', 'u1');
  assert.equal(stats().collectors, 99);
  assert.equal(stats().downloads, 101);
  assert.equal(stats().title, '位面商人');
  assert.equal(repo.equipTitle('author', '万界供应商'), false);
  repo.incrementWorldbookDownload('two', 'u100');
  assert.equal(stats().title, '万界供应商');
  assert.equal(stats().collectors, 100);
  assert.equal(stats().titles.find(title => title.name === '人气匠人').unlocked, false);
  for (let i = 1; i <= 10; i++) repo.reactWorldbook('two', `u${i}`, 'dislike');
  assert.equal(repo.getWorldbookEntry('two').moderationStatus, 'published');
  for (let i = 1; i <= 10; i++) repo.reactWorldbook('two', `u${i}`, 'report');
  assert.equal(repo.getWorldbookEntry('two').moderationStatus, 'review');
  assert.equal(repo.incrementWorldbookDownload('two', 'u1'), null);
  assert.equal(stats().published, 1);
  assert.equal(stats().collectors, 99);
  repo.deleteWorldbookEntry('one');
  repo.deleteWorldbookEntry('two');
  assert.equal(stats().title, '万界供应商');
  assert.equal(stats().collectors, 0);
  for (const table of ['worldbook_reactions', 'workshop_collectors', 'workshop_facets']) {
    assert.equal(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), 0);
  }
});

test('failed collection rolls back the debit, snapshot, download and collector together', t => {
  const { db, repo, user } = setup(t);
  user('reader');
  repo.setPoints('reader', 12);
  const pack = JSON.stringify({ format: 'arcadia-item', version: 2, meta: { tags: [], point_price: 12 }, item: { quality: '普通' } });
  repo.saveAdminEntry({ ...entry('collect'), content: pack });
  const collect = () => repo.collectWorkshopEntry('collect', 'reader', { free: false, expectedPrice: 12, ifUpdatedAt: now });
  db.exec(`CREATE TEMP TRIGGER reject_collection BEFORE INSERT ON workshop_collectors
    BEGIN SELECT RAISE(ABORT, 'failed collection'); END`);
  assert.throws(collect, /failed collection/);
  assert.equal(repo.getUser('reader').points, 12);
  assert.equal(repo.getCreator('author').collectors, 0);
  assert.equal(repo.getWorldbookEntry('collect').downloadCount, 0);
  assert.equal(repo.pageWorldbookEntries({ module: 'workshop', viewerId: 'reader' }).items[0].owned, false);
  db.exec('DROP TRIGGER reject_collection');
  assert.equal(collect().points, 0);
  assert.equal(collect().alreadyOwned, true);
  assert.equal(repo.getWorldbookEntry('collect').downloadCount, 1);
});

test('2.15 facet upgrade parses each workshop row once, including untyped rows, and leaves old content intact', t => {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(path.join(root, 'arcadia-types-'));
  const filename = path.join(dir, 'test.sqlite');
  let db = openDatabase(filename);
  t.after(() => {
    if (db.open) db.close();
    assert.equal(path.dirname(realpathSync(dir)), root);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const typed = JSON.stringify({ format: 'arcadia-item', version: 2, meta: { category: '综合商品', tags: ['记忆'] },
    item: { item_type: '工具', quality: '普通' } });
  const records = [typed, content([], '普通'), '旧文本', typed.replace('工具', ' 工具 ')];
  const insert = db.prepare(`INSERT INTO worldbook_entries(id, module, worldbook_name, uid, name, content, created_at, updated_at)
    VALUES (@id, 'workshop', '', @id, @id, @content, 't', 't')`);
  records.forEach((content, i) => insert.run({ id: String(i), content }));
  // Model a 2.15 catalog that has all product categories, tags and qualities but no itemType migration yet.
  db.exec("DELETE FROM workshop_facets WHERE kind = 'itemType'; DELETE FROM workshop_facet_migrations");
  assert.equal(db.prepare("SELECT COUNT(*) FROM workshop_facets WHERE kind = 'productCategory'").pluck().get(), records.length);
  db.close();

  const parse = t.mock.method(JSON, 'parse');
  for (let i = 0; i < 2; i++) {
    db = openDatabase(filename);
    const repo = createRepository(db);
    const page = repo.pageWorldbookEntries({ module: 'workshop', itemType: '工具', productCategory: '道具', quality: '普通' });
    assert.equal(page.total, 1);
    assert.equal(page.items[0].content, typed);
    assert.equal(repo.pageWorldbookEntries({ module: 'workshop', itemType: '工具', tags: ['记忆'] }).total, 1);
    assert.deepEqual(db.prepare('SELECT content FROM worldbook_entries ORDER BY id').pluck().all(), records);
    for (const text of records) assert.equal(parse.mock.calls.filter(call => call.arguments[0] === text).length, 1);
    db.close();
  }
});

test('legacy SQLite migrates once, preserving reactions, literal tags, messages, equipped and earned titles on reopen', t => {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(path.join(root, 'arcadia-workshop-'));
  const filename = path.join(dir, 'old.sqlite');
  let db = new Database(filename);
  t.after(() => {
    if (db.open) db.close();
    assert.equal(path.dirname(realpathSync(dir)), root);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT UNIQUE, password_hash TEXT, role TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO users VALUES ('a','author','x','user','t','t'), ('b','reader','x','user','t','t');
    CREATE TABLE worldbook_entries(id TEXT PRIMARY KEY, module TEXT, worldbook_name TEXT, uid TEXT, name TEXT, content TEXT,
      strategy_json TEXT, position_json TEXT, enabled INTEGER, author_id TEXT, like_count INTEGER, download_count INTEGER,
      created_at TEXT, updated_at TEXT, UNIQUE(module,worldbook_name,uid));
    CREATE TABLE worldbook_reactions(entry_id TEXT, user_id TEXT, reaction TEXT CHECK(reaction IN ('like','report')),
      created_at TEXT, PRIMARY KEY(entry_id,user_id,reaction));
    INSERT INTO worldbook_reactions VALUES ('old','b','like','t'), ('old','b','report','t');
    CREATE TABLE chat_messages(id TEXT PRIMARY KEY, user_id TEXT, content TEXT, status TEXT, like_count INTEGER,
      dislike_count INTEGER, created_at TEXT, updated_at TEXT);
    INSERT INTO chat_messages VALUES ('msg','b','旧留言','published',0,0,'t','t');`);
  const insert = db.prepare(`INSERT INTO worldbook_entries VALUES (?, 'workshop','', ?, ?, ?, '{}', '{}', 1, 'a', ?, 1000, 't','t')`);
  insert.run('old', '1', '旧包', content([' Rare_% ', 'RARE_%', null, 1], '传说'), 10);
  insert.run('plain', '2', '纯文本', '{old', 0);
  db.close();
  db = openDatabase(filename);
  let repo = createRepository(db);
  const page = () => repo.pageWorldbookEntries({ module: 'workshop', viewerId: 'b', tags: ['rare_%'], query: '_%' });
  assert.equal(page().total, 1);
  assert.equal(page().items[0].myVote, 'like');
  assert.equal(page().items[0].authorTitle, '人气匠人');
  assert.equal(repo.getCreator('a').collectors, 0);
  assert.equal(repo.listChatMessages()[0].username, 'reader');
  assert.equal(repo.reactWorldbook('old', 'b', 'dislike').item.likeCount, 9);
  assert.equal(repo.reactWorldbook('old', 'b', 'report').kind, 'duplicate');
  assert.equal(repo.equipTitle('a', '万界旅者'), true);
  assert.equal(repo.getUser('b').points, 0);
  const price = 4;
  const operationId = 'd'.repeat(32);
  const snapshot = JSON.stringify({ format: 'arcadia-item', version: 2, meta: { point_price: price }, item: {} });
  db.prepare(`INSERT INTO worldbook_entries(id,module,worldbook_name,uid,name,content,author_id,created_at,updated_at)
    VALUES ('snapshot','workshop','','snapshot','snapshot',?,'a',?,?)`).run(snapshot, now, now);
  repo.setPoints('b', 10);
  const collect = () => repo.collectWorkshopEntry('snapshot', 'b', { free: false, expectedPrice: price, ifUpdatedAt: now });
  assert.equal(collect().points, 6);
  repo.deleteWorldbookEntry('snapshot');
  assert.deepEqual(repo.redeemPoints('b', operationId, 2), { points: 4 });
  // Simulate the 2.14 schema where workshop_facets exists but contains only tags and quality.
  db.exec("DELETE FROM workshop_facets WHERE kind = 'productCategory'; DELETE FROM workshop_facet_migrations");
  db.close();
  db = openDatabase(filename);
  repo = createRepository(db);
  assert.equal(repo.pageWorldbookEntries({ module: 'workshop', productCategory: '道具' }).total, 2);
  assert.deepEqual(repo.redeemPoints('b', operationId, 2), { points: 4 });
  assert.deepEqual(collect(), { points: 4, alreadyOwned: true,
    item: { id: 'snapshot', name: 'snapshot', content: snapshot, authorName: 'author' } });
  assert.deepEqual(repo.refundPoints('b', operationId), { points: 6 });
  assert.equal(page().items[0].myVote, 'dislike');
  assert.equal(page().items[0].authorTitle, '万界旅者');
  assert.equal(repo.equipTitle('a', '人气匠人'), true);
  assert.equal(page().items[0].authorTitle, '人气匠人');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

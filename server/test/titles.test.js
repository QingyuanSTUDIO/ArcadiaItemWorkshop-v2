import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createRepository, openDatabase } from '../src/database.js';
import { installTitleProgress } from '../src/titles.js';

const date = '2024-01-01T00:00:00.000Z';
const idFor = n => n.toString(16).padStart(32, '0');
function fixture(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repo = createRepository(db);
  for (const id of ['first', 'early']) repo.createUser({ id, username: id, passwordHash: '', role: 'user', createdAt: date, updatedAt: date });
  const title = (id, user = 'first') => repo.getCreator(user).titles.find(title => title.id === id);
  const chat = (n, userId = 'first', anonymous = false) => repo.createChatMessage({ id: `${userId}-${n}`, userId, anonymous, content: 'test', createdAt: date, updatedAt: date });
  const claim = (n, rank, user = 'first', completion = 'system') => repo.claimQuest(user, idFor(n), 10, 'test', rank, completion);
  return { db, repo, title, chat, claim };
}

test('quest stats and titles use unique system completions and the originally reported rank', t => {
  const { db, repo, title, claim } = fixture(t);
  assert.equal(claim(1001, 'E', 'first', 'manual').alreadyClaimed, false);
  assert.equal(claim(1002, 'SSS', 'first', 'manual').alreadyClaimed, false);
  assert.equal(claim(1002, 'SSS').alreadyClaimed, true);
  assert.equal(title('quest-10').progress, 0);
  assert.equal(title('quest-e-20').progress, 0);
  assert.equal(title('quest-sss-first').progress, 0);
  const unlocks = new Map([[10, 'quest-10'], [20, 'quest-e-20'], [30, 'quest-30'], [100, 'quest-100'], [300, 'quest-300']]);
  for (let n = 1; n <= 300; n++) {
    const id = unlocks.get(n);
    if (id) assert.equal(title(id).unlocked, false, id);
    assert.equal(claim(n, n <= 20 ? 'E' : undefined).alreadyClaimed, false);
    if (id) assert.equal(title(id).unlocked, true, id);
  }
  assert.equal(title('quest-sss-first').progress, 0);
  assert.equal(claim(21, 'SSS').alreadyClaimed, true);
  assert.equal(title('quest-sss-first').unlocked, false);
  claim(301, 'SSS');
  assert.equal(title('quest-sss-first').unlocked, true);
  const stats = { total: 301, unranked: 280, byRank: { E: 20, D: 0, C: 0, B: 0, A: 0, S: 0, SS: 0, SSS: 1 } };
  assert.deepEqual(repo.getCreator('first').questStats, stats);
  assert.equal(title('quest-300').progress, 300);
  db.prepare('DELETE FROM quest_claims WHERE user_id = ?').run('first');
  installTitleProgress(db);
  assert.deepEqual(repo.getCreator('first').questStats, stats);
  assert.equal(repo.getCreator('early').questStats.total, 0);
  assert.equal(title('quest-300').unlocked, true);
  assert.equal(title('quest-10', 'early').progress, 0);
});

test('chat counts persist through message cleanup and hidden title requires task progress first', t => {
  const { db, repo, title, chat, claim } = fixture(t);
  assert.equal(title('chat-diver'), undefined);
  chat(1, 'early');
  for (let n = 1; n <= 10; n++) { claim(n); claim(n, undefined, 'early'); }
  chat(2, 'early');
  assert.equal(title('chat-diver', 'early'), undefined);
  const unlocks = new Map([[1, 'chat-first'], [100, 'chat-100'], [300, 'chat-300'], [1000, 'chat-1000']]);
  for (let n = 1; n <= 1000; n++) {
    const id = unlocks.get(n);
    if (id) assert.equal(title(id).unlocked, false, id);
    chat(n, 'first', n === 1);
    if (id) assert.equal(title(id).unlocked, true, id);
  }
  assert.equal(title('chat-diver').unlocked, true);
  const sent = { id: 'cooldown', userId: 'first', content: 'test', createdAt: date, updatedAt: date };
  const until = new Date(Date.now() + 60_000).toISOString();
  db.prepare('UPDATE users SET chat_sent_at = ? WHERE id = ?').run(until, 'first');
  assert.equal(repo.sendChatMessage(sent).kind, 'cooldown');
  repo.saveChatCleanupConfig({ enabled: false, retentionDays: 7, maxMessages: 0 });
  const { previewToken } = repo.previewChatCleanup('test');
  assert.equal(repo.runChatCleanup('test', previewToken).deleted, 1002);
  assert.equal(title('chat-1000').unlocked, true);
  assert.equal(db.prepare("SELECT total FROM title_progress WHERE user_id = 'first' AND metric = 'chat'").pluck().get(), 1000);
});

test('all eight system ranks stay separate across retries, users and unranked records', t => {
  const { repo, claim } = fixture(t);
  const byRank = { E:1, D:2, C:3, B:4, A:5, S:6, SS:7, SSS:8 };
  let id = 0;
  for (const [rank, count] of Object.entries(byRank)) {
    for (let i = 0; i < count; i++) {
      claim(++id, rank);
      claim(id, 'E');
    }
    claim(++id, rank, 'first', 'manual');
    claim(id, rank, 'early', '');
  }
  claim(++id);
  assert.deepEqual(repo.getCreator('first').questStats, { total: 37, byRank, unranked: 1 });
  assert.equal(repo.getCreator('early').questStats.total, 0);
});

test('legacy records backfill once without inventing ranks or first-message chronology', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, chat_sent_at TEXT);
    INSERT INTO users VALUES ('old', '2024-01-01');
    CREATE TABLE chat_messages (user_id TEXT); INSERT INTO chat_messages VALUES ('old'), ('old');
    CREATE TABLE quest_claims (user_id TEXT); INSERT INTO quest_claims VALUES ('old'), ('old');`);
  installTitleProgress(db);
  db.exec('DELETE FROM chat_messages');
  installTitleProgress(db);
  const counts = () => Object.fromEntries(db.prepare('SELECT metric, total FROM title_progress').all().map(row => [row.metric, row.total]));
  assert.deepEqual(counts(), { chat: 2 });
  db.prepare('INSERT INTO quest_claims(user_id, rank, completion) VALUES (?, ?, ?)').run('old', 'E', 'system');
  db.prepare('INSERT INTO chat_messages VALUES (?)').run('old');
  assert.deepEqual(counts(), { chat: 3, 'quest:E': 1, quests: 1 });
});

test('2.23 upgrade repairs missing rank counters without double counting or reclassifying old receipts', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, chat_sent_at TEXT);
    INSERT INTO users VALUES ('old', '');
    CREATE TABLE chat_messages (user_id TEXT);
    CREATE TABLE title_progress(user_id TEXT, metric TEXT, total INTEGER, PRIMARY KEY(user_id,metric));
    INSERT INTO title_progress VALUES ('old','quests',4), ('old','quest:E',2);
    CREATE TABLE quest_claims (user_id TEXT, rank TEXT, completion TEXT);
    INSERT INTO quest_claims VALUES ('old','E','system'), ('old','SS','system'), ('old','A','manual'), ('old','B','');`);
  installTitleProgress(db);
  installTitleProgress(db);
  assert.deepEqual(Object.fromEntries(db.prepare('SELECT metric,total FROM title_progress').all().map(r => [r.metric, r.total])),
    { quests: 4, 'quest:E': 2, 'quest:SS': 1 });
  assert.equal(db.prepare('SELECT SUM(reward_pending) FROM quest_claims').pluck().get(), 0);
});

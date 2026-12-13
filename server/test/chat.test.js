import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepository, openDatabase } from '../src/database.js';

function setup(t) {
  const db = openDatabase(':memory:');
  const repo = createRepository(db);
  t.after(() => repo.close());
  const now = new Date().toISOString();
  for (let i = 0; i < 15; i++) repo.createUser({ id: `u${i}`, username: `user${i}`, passwordHash: 'test', role: i === 0 ? 'admin' : 'user', createdAt: now, updatedAt: now });
  const message = (id, userId = 'u1', createdAt = now) => ({ id, userId, content: 'Hello <b>world</b>', createdAt, updatedAt: createdAt });
  return { db, repo, message };
}

test('public chat returns only latest 200, admin retains history and paginates', t => {
  const { repo, message } = setup(t);
  for (let i = 0; i < 205; i++) repo.createChatMessage(message(`m${i}`, 'u0', new Date(100000 + i).toISOString()));
  const rows = repo.listChatMessages();
  assert.equal(rows.length, 200);
  assert.equal(rows[0].id, 'm5');
  assert.equal(rows.at(-1).id, 'm204');
  assert.equal(repo.countAdminChatMessages(), 205);
  assert.equal(repo.listAdminChatMessages({ offset: 200 }).length, 5);
});

test('presence expires at twenty minutes; reading does not renew activity', t => {
  const { repo, message } = setup(t);
  repo.createChatMessage(message('m'));
  repo.touchChatActivity('u1', new Date(Date.now() - 21 * 60000).toISOString());
  assert.equal(repo.listChatMessages()[0].active, false);
  repo.touchChatActivity('u1');
  assert.equal(repo.listChatMessages()[0].active, true);
  assert.equal(repo.listChatMessages()[0].activeMinutes, 0);
});

test('chat pages newest at the bottom, fetches earlier messages without duplicates', t => {
  const {repo,message}=setup(t);
  for(let i=0;i<123;i++)repo.createChatMessage(message(`p${i}`,'u0',new Date(100000+i).toISOString()));
  const latest=repo.pageChatMessages({limit:50});
  assert.equal(latest.messages.length,50);assert.equal(latest.messages[0].id,'p73');assert.equal(latest.messages.at(-1).id,'p122');assert.equal(latest.hasMore,true);
  const older=repo.pageChatMessages({limit:50,before:latest.messages[0].createdAt,beforeId:latest.messages[0].id});
  assert.equal(older.messages[0].id,'p23');assert.equal(older.messages.at(-1).id,'p72');assert.equal(older.hasMore,true);
  const since=repo.pageChatMessages({limit:50,since:latest.messages.at(-1).createdAt});
  assert.deepEqual(since.messages,[]);
});

test('cleanup is opt-in, previews expire and hidden rows and account data are retained', t => {
  const {db,repo,message}=setup(t);
  const now=Date.parse('2026-12-12T18:00:00Z');
  for(let i=0;i<4;i++) repo.createChatMessage(message('c'+i,'u0',new Date(now-(5-i)*86400000).toISOString()));
  repo.createChatMessage(message('hidden','u0',new Date(now-8*86400000).toISOString()));
  repo.setChatMessageStatus('hidden','hidden');
  repo.reactChatMessage('c0','u1','like');
  assert.equal(repo.cleanupIfDue(now),null);
  repo.saveChatCleanupConfig({enabled:false,retentionDays:3,maxMessages:10000},now);
  const preview=repo.previewChatCleanup('u0',now);
  assert.equal(preview.willDelete,2);
  assert.equal(repo.countChatMessages(),4);
  assert.equal(repo.runChatCleanup('u1',preview.previewToken,now),null);
  assert.equal(repo.runChatCleanup('u0',preview.previewToken,now+300000),null);
  const current=repo.previewChatCleanup('u0',now);
  repo.setChatMessageStatus('c0','hidden');
  assert.equal(repo.runChatCleanup('u0',current.previewToken,now),null);
  repo.setChatMessageStatus('c0','published');
  const token=repo.previewChatCleanup('u0',now).previewToken;
  assert.equal(repo.runChatCleanup('u0',token,now).deleted,2);
  assert.equal(repo.runChatCleanup('u0',token,now),null);
  assert.equal(repo.countChatMessages(),2);
  assert.equal(repo.listAdminChatMessages({status:'hidden'}).length,1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_reactions WHERE message_id='c0'").get().n,0);
  assert.equal(repo.getAdminChatConfig().cleanup.lastDeleted,2);
  assert.equal(repo.listUsers().length,15);
});

test('retention by count, automatic runs once at 04:00 Shanghai and catches up after downtime', t => {
  const {repo,message}=setup(t);
  const now=Date.parse('2026-12-12T19:59:00Z');
  for(let i=0;i<1004;i++) repo.createChatMessage(message('same'+i,'u0',new Date(now).toISOString()));
  const config=repo.saveChatCleanupConfig({enabled:true,retentionDays:0,maxMessages:1000},now);
  assert.equal(config.nextRunAt,now+60000);
  assert.equal(repo.cleanupIfDue(now+59999),null);
  assert.equal(repo.cleanupIfDue(now+60000).deleted,4);
  assert.equal(repo.cleanupIfDue(now+60001),null);
  assert.equal(repo.listAdminChatMessages({offset:999})[0].id,'same4');
  assert.equal(repo.cleanupIfDue(now+86400000*3).deleted,0);
  repo.saveChatCleanupConfig({enabled:false,retentionDays:0,maxMessages:0},now);
  assert.equal(repo.previewChatCleanup('u0',now).willDelete,0);
});

test('a draft does not replace the published version, withdrawing retains the draft', t => {
  const {repo}=setup(t);
  const set=(action,title,content)=>repo.setChatAnnouncement({action,title,content,version:'2.14'});
  assert.equal(repo.getChatAnnouncement(),null);
  set('draft','update','draft');
  assert.equal(repo.getChatAnnouncement(),null);
  set('publish','2.14','请更新终端');
  set('draft','2.15','尚未公开');
  assert.equal(repo.getChatAnnouncement().content,'请更新终端');
  assert.throws(()=>set('publish','2.15','  '));
  assert.throws(()=>set('publish','2.15','x'.repeat(1201)));
  assert.equal(set('withdraw').announcement.content,'尚未公开');
  assert.equal(repo.getChatAnnouncement(),null);
});

test('same-time pages do not skip messages and anonymous posts do not renew public activity', t => {
  const {repo,message}=setup(t);
  for(let i=0;i<10;i++)repo.createChatMessage(message('tie'+i));
  const last=repo.pageChatMessages({limit:2});
  const boundary=last.messages[0];
  const page=repo.pageChatMessages({limit:2,before:boundary.createdAt,beforeId:boundary.id});
  assert.deepEqual(page.messages.map(m=>m.id),['tie6','tie7']);
  assert.deepEqual(repo.pageChatMessages({since:boundary.createdAt,sinceId:'tie0',limit:2}).messages.map(m=>m.id),['tie1','tie2']);
  repo.touchChatActivity('u1',new Date(Date.now()-35*60000).toISOString());
  repo.createChatMessage({...message('anon'),anonymous:true});
  const messages=repo.listChatMessages();
  assert.equal(messages[0].activeMinutes,35);
  assert.ok(!Object.hasOwn(messages.at(-1),'activeMinutes'));
});

test('cooldown persists independently of deleted messages; admin exempt', t => {
  const { db, repo, message } = setup(t);
  assert.equal(repo.sendChatMessage(message('first')).kind, 'accepted');
  assert.equal(repo.sendChatMessage(message('second')).kind, 'cooldown');
  repo.deleteChatMessage('first');
  assert.equal(repo.sendChatMessage(message('third')).kind, 'cooldown');
  db.prepare('UPDATE users SET chat_sent_at = ? WHERE id = ?').run(new Date(Date.now() - 10001).toISOString(), 'u1');
  assert.equal(repo.sendChatMessage(message('fourth')).kind, 'accepted');
  assert.equal(repo.sendChatMessage(message('admin1', 'u0')).kind, 'accepted');
  assert.equal(repo.sendChatMessage(message('admin2', 'u0')).kind, 'accepted');
});

test('mute, unmute, expiry and admin visibility', t => {
  const { repo, message } = setup(t);
  repo.setChatMute('u1', '9999-12-31T23:59:59.999Z', 'spam');
  assert.equal(repo.sendChatMessage(message('m')).kind, 'muted');
  assert.equal(repo.listUsers().find(u => u.id === 'u1').chat_muted, true);
  repo.clearChatMute('u1');
  assert.equal(repo.getChatMutedUntil('u1'), null);
  repo.setChatMute('u1', new Date(Date.now() - 1).toISOString(), 'expired');
  assert.equal(repo.sendChatMessage(message('m')).kind, 'accepted');
});

test('eleventh dislike hides message, duplicate votes excluded; moderation and deletion', t => {
  const { db, repo, message } = setup(t);
  repo.createChatMessage(message('m'));
  assert.equal(repo.reactChatMessage('m', 'u0', 'like').kind, 'accepted');
  assert.equal(repo.reactChatMessage('m', 'u0', 'dislike').kind, 'duplicate');
  for (let i = 1; i <= 10; i++) assert.equal(repo.reactChatMessage('m', `u${i}`, 'dislike').hidden, false);
  assert.equal(repo.reactChatMessage('m', 'u11', 'dislike').hidden, true);
  assert.equal(repo.listChatMessages().length, 0);
  assert.equal(repo.listAdminChatMessages({ status: 'hidden' }).length, 1);
  repo.setChatMessageStatus('m', 'published');
  assert.equal(repo.listChatMessages().length, 1);
  repo.deleteChatMessage('m');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_reactions').get().n, 0);
});

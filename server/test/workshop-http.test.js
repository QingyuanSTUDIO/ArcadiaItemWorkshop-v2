import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { WORKSHOP_TAGS } from '../src/workshop-vocabulary.js';

const market = '/api/worldbook/workshop';
const manage = '/api/admin/worldbook';
const chat = '/api/chat/messages';
const adminTitle = '阿卡狄亚管理员';
const pack = (tags = [], quality = '普通') => JSON.stringify({ format: 'arcadia-item', version: 2,
  meta: { tags }, item: { quality, description: '不参与搜索的正文' } });
const priced = price => JSON.stringify({ ...JSON.parse(pack()), meta: { tags: [], point_price: price } });

async function start(t) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const password = randomUUID();
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: ':memory:',
      ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password, SESSION_SECRET: randomUUID(), ALLOWED_ORIGINS: '',
      DIRECT_HOST: '', DIRECT_TLS_CERT: '', DIRECT_TLS_KEY: '', TRUST_PROXY: 'false', DEBUG_ERRORS: 'false' },
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
  });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) });
  assert.match(ready.toString(), /ArcadiaItemWorkshop API:/);
  async function api(route, token, body, expected = 200, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body) });
    const data = await response.json();
    if (Array.isArray(expected) && expected.includes(response.status)) return response.status;
    if (response.status !== expected) assert.fail(`${method} ${route} expected ${expected}, got ${response.status}: ${data.error}\n${errors}`);
    return data;
  }
  async function login(username) {
    if (username !== 'admin') await api('/api/auth/register', '', { username, password }, 201);
    return api('/api/auth/login', '', { username, password });
  }
  const admin = await login('admin');
  const alice = await login('alice');
  const bob = await login('bob');
  return { api, admin: admin.token, owner: alice.token, other: bob.token, alice: alice.user, root: admin.user };
}

test('points are bounded and account-local; redemption and refund are idempotent per account', async t => {
  const { api, owner, other, alice } = await start(t);
  const operationId = '0123456789abcdef'.repeat(2);
  const redeem = { operationId, price: 20 };
  const set = (points, status) => api('/api/auth/points', other, { points, userId: alice.id }, status);
  assert.equal(alice.points, 0);
  for (const route of ['points', 'redeem', 'refund']) await api(`/api/auth/${route}`, '', {}, 401);
  for (const value of [-1, 1_000_000_000, 1.5, '3', null, false]) await set(value, 400);
  for (const price of [-1, 1.5, '3', null]) await api('/api/auth/redeem', other, { operationId, price }, 400);
  for (const bad of ['', 'a'.repeat(31), 'g'.repeat(32), 'a'.repeat(33)]) {
    await api('/api/auth/refund', other, { operationId: bad }, 400);
  }
  await api('/api/auth/redeem', other, redeem, 402);
  assert.equal((await set(25)).user.points, 25);
  assert.equal((await api('/api/auth/me', owner)).user.points, 0);
  assert.equal((await api('/api/auth/title', other, { title: '万界旅者' })).user.points, 25);
  const pay = () => api('/api/auth/redeem', other, redeem);
  assert.deepEqual(await Promise.all([pay(), pay()]), [{ points: 5 }, { points: 5 }]);
  await api('/api/auth/redeem', other, { ...redeem, price: 1 }, 409);
  await api('/api/auth/refund', owner, { operationId }, 404);
  await api('/api/auth/points', owner, { points: 20 });
  assert.deepEqual(await api('/api/auth/redeem', owner, redeem), { points: 0 });
  const undo = () => api('/api/auth/refund', other, { operationId: operationId.toUpperCase() });
  assert.deepEqual(await Promise.all([undo(), undo()]), [{ points: 25 }, { points: 25 }]);
  assert.deepEqual(await pay(), { points: 25 });
  assert.equal((await api('/api/auth/me', owner)).user.points, 0);
  const next = 'b'.repeat(32);
  await api('/api/auth/redeem', other, { operationId: next, price: 1 });
  await set(999_999_999);
  assert.deepEqual(await api('/api/auth/refund', other, { operationId: next }), { points: 999_999_999 });
  assert.equal((await set(0)).user.points, 0);
  assert.deepEqual(await api('/api/auth/redeem', other, { operationId: 'a'.repeat(32), price: 0 }), { points: 0 });
});

test('collect charges and counts only once, returns the original package after edits and deletion', async t => {
  const { api, owner, other, admin } = await start(t);
  const { item } = await api(market, owner, { name: '水晶', content: priced(50) }, 201);
  const route = `${market}/${item.id}/collect`;
  const body = { free: false, expectedPrice: 50, ifUpdatedAt: item.updatedAt };
  const collect = () => api(route, other, body);
  const listed = async token => (await api(market, token)).items[0];
  await api(route, '', body, 401);
  for (const change of [{ free: 'false' }, { expectedPrice: '50' }, { ifUpdatedAt: null }]) {
    await api(route, other, { ...body, ...change }, 400);
  }
  await api(route, other, body, 402);
  await api('/api/auth/points', other, { points: 75 });
  await api(route, other, { ...body, expectedPrice: 40 }, 409);
  await api(route, other, { ...body, ifUpdatedAt: 'stale' }, 409);
  assert.equal((await listed(other)).owned, false);
  assert.equal((await listed(other)).downloadCount, 0);
  const results = await Promise.all([collect(), collect()]);
  assert.deepEqual(results.map(result => result.alreadyOwned).sort(), [false, true]);
  const snapshot = { id: item.id, name: item.name, content: item.content, authorName: 'alice' };
  for (const result of results) {
    assert.deepEqual(result, { points: 25, alreadyOwned: result.alreadyOwned, item: snapshot });
  }
  assert.equal((await listed(other)).owned, true);
  assert.equal((await listed(owner)).owned, false);
  assert.equal((await listed(owner)).downloadCount, 1);
  assert.equal((await api(market, owner)).creator.collectors, 1);
  const changed = (await api(market, owner, { ...item, name: '新版', ifUpdatedAt: item.updatedAt, content: priced(65) }, 201)).item;
  await api('/api/auth/points', other, { points: 2 });
  assert.deepEqual(await collect(), { points: 2, alreadyOwned: true, item: snapshot });
  assert.equal((await listed(other)).downloadCount, 1);
  const free = { free: true, expectedPrice: 65, ifUpdatedAt: changed.updatedAt };
  await api(route, admin, { ...free, expectedPrice: 0 }, 409);
  const firstFree = await api(route, admin, free);
  assert.equal(firstFree.points, 0);
  assert.equal(firstFree.alreadyOwned, false);
  assert.equal(firstFree.item.content, changed.content);
  assert.equal((await listed(owner)).downloadCount, 2);
  await api(`${market}/${item.id}`, owner, undefined, 200, 'DELETE');
  assert.deepEqual(await collect(), { points: 2, alreadyOwned: true, item: snapshot });
  assert.deepEqual(await api(route, admin, free), { ...firstFree, alreadyOwned: true });
  await api(route, owner, free, 404);
});

test('first collection requires a published workshop entry with one priced v2 item', async t => {
  const { api, owner, other, admin } = await start(t);
  const malformed = JSON.stringify({ format: 'arcadia-item', version: 2, meta: { point_price: 1 }, item: [] });
  await api(manage, admin, { module: 'workshop', name: '无效物品', content: malformed }, 400);
  for (const [i, content] of ['text', priced(-1), priced(2.5), priced('1'), pack()].entries()) {
    const { item } = await api(manage, admin, { module: 'workshop', name: `无效${i}`, content });
    await api(`${market}/${item.id}/collect`, other, { free: true, expectedPrice: 1, ifUpdatedAt: item.updatedAt }, 400);
  }
  const main = (await api(manage, admin, { name: '世界书', content: priced(0) })).item;
  const review = (await api(market, owner, { name: '审核', content: priced(0) }, 201)).item;
  await api(`${manage}/${review.id}/transfer`, admin, { targetModule: 'review' });
  for (const item of [main, review]) {
    await api(`${market}/${item.id}/collect`, other, { free: true, expectedPrice: 0, ifUpdatedAt: item.updatedAt }, 404);
  }
  assert.ok((await api(market, other)).items.every(row => !row.owned && !row.downloadCount));
});

test('workshop filters before counting and paging: all/any, quality, literal q, author, category and mine', async t => {
  const { api, owner, other, admin, alice } = await start(t);
  await api(market, '', undefined, 401);
  for (let i = 0; i < 24; i++) {
    const tags = i < 12 ? ['魔法', '记忆'] : i < 20 ? ['魔法'] : ['记忆'];
    await api(market, owner, { name: `作品_${i}`, worldbookName: '图鉴', content: pack(tags, i % 2 ? '普通' : '稀有'),
      category: '装备', createdAt: '2024-01-01T00:00:00.000Z' }, 201);
  }
  await api(market, other, { name: '旧条目', content: '不是 JSON' }, 201);
  const get = query => api(`${market}?${query}`, owner);
  const page = await get('tag=魔法&tag=记忆&tag=魔法&tag=&offset=10');
  assert.equal(page.total, 12);
  assert.equal(page.items.length, 2);
  assert.equal(page.limit, 10);
  assert.equal(page.offset, 10);
  assert.ok(page.multiTag && page.tagFilter && page.qualityFilter);
  const first = await get('tag=魔法&tag=记忆&match=all');
  assert.equal(new Set([...first.items, ...page.items].map(item => item.id)).size, 12);
  const any = await get('tag=魔法&tag=记忆&match=any&limit=20');
  assert.equal(any.total, 24);
  assert.equal(any.items.length, 20);
  assert.equal((await get('tag=魔法&tag=记忆&quality=稀有&category=装备&q=ALI')).total, 6);
  assert.equal((await get('tag=魔&match=any')).total, 0);
  assert.equal((await get('tag=魔法&q=忆')).total, 12);
  assert.equal((await get('q=旧条目')).total, 1);
  assert.equal((await get('q=正文')).total, 0);
  assert.equal((await get('q=%25')).total, 0);
  assert.equal((await get('worldbook=图鉴&author=ALICE&limit=50')).items.length, 24);
  assert.equal((await get(`authorId=${alice.id}`)).total, 24);
  assert.equal((await get('limit=30&offset=-1')).limit, 10);
  assert.equal((await get('limit=50&offset=99')).items.length, 0);
  const allTags = WORKSHOP_TAGS.map(tag => `tag=${tag}`).join('&');
  assert.equal((await get(`${allTags}&tag=魔法&match=any`)).total, 24);
  await api(`${market}?${allTags}&tag=额外`, owner, undefined, 400);
  const entry = first.items[0];
  await api(`${manage}/${entry.id}/transfer`, admin, { targetModule: 'review' });
  assert.equal((await get('tag=记忆&tag=魔法')).total, 11);
  assert.equal((await get('mine=1&tag=记忆&tag=魔法')).total, 12);
  assert.equal((await api(`${market}?mine=1&authorId=${alice.id}`, other)).total, 1);
  await api(`${market}/${entry.id}/download`, owner, {}, 404);
  assert.equal((await api(`${manage}?module=review`, admin)).items.length, 1);
  assert.equal((await api(`${manage}?module=workshop`, admin)).items.length, 24);
});

test('workshop edits require the original owner, identity and version; admin edits and module boundaries', async t => {
  const { api, owner, other, admin } = await start(t);
  const original = { name: '铃', uid: 'one', worldbookName: 'book', content: pack(['魔法']), createOnly: true };
  const { item } = await api(market, owner, original, 201);
  const second = (await api(market, owner, { ...original, name: '笛', uid: 'two' }, 201)).item;
  await api(market, owner, { ...original, uid: 'three' }, 409);
  await api(market, other, { ...original, name: '不同名' }, 409);
  await api(market, owner, { ...original, name: '不同名' }, 409);
  const edit = { ...item, name: '新铃', ifUpdatedAt: item.updatedAt };
  for (const token of [other, admin]) {
    await api(market, token, edit, 403);
    await api(`${market}/${item.id}`, token, undefined, 403, 'DELETE');
  }
  for (const change of [{ uid: second.uid }, { name: second.name }, { worldbookName: 'new' }, { ifUpdatedAt: undefined },
    { id: second.id }, { id: undefined }, { uid: undefined }, { createOnly: true }]) {
    await api(market, owner, { ...edit, ...change }, 409);
  }
  await api(market, owner, { ...edit, content: pack(['非法']) }, 400);
  await api(market, owner, { ...edit, content: pack(['魔法'], '无') }, 400);
  const updated = (await api(market, owner, { ...edit, content: pack(['记忆'], '史诗') }, 201)).item;
  assert.equal(updated.id, item.id);
  assert.equal(updated.createdAt, item.createdAt);
  assert.notEqual(updated.updatedAt, item.updatedAt);
  await api(market, owner, edit, 409);
  assert.equal((await api(`${market}?tag=记忆&quality=史诗`, owner)).total, 1);
  await api(manage, admin, { ...updated, content: pack(['OldTag', 'OLDTAG'], '稀有') }, 400);
  await api(manage, admin, { ...updated, content: pack(['情趣用品'], '稀有') });
  await api(market, owner, { ...updated, ifUpdatedAt: updated.updatedAt }, 409);
  assert.equal((await api(`${market}?tag=记忆`, owner)).total, 0);
  assert.equal((await api(`${market}?tag=情趣用品&q=用品&quality=稀有`, owner)).total, 1);
  const main = (await api(manage, admin, { module: 'worldbook', name: '主书', uid: 'one', worldbookName: 'book' })).item;
  await api(market, owner, { name: main.name }, 409);
  await api(market, admin, { ...main, ifUpdatedAt: main.updatedAt }, 404);
  await api(`${market}/${main.id}`, admin, undefined, 404, 'DELETE');
  await api(`${market}/${main.id}/download`, admin, {}, 404);
  await api(`${market}/${main.id}/like`, owner, {}, 404);
  const legacy = await api('/api/worldbook', owner);
  assert.equal(legacy.items[0].downloadCount, 0);
  assert.equal(legacy.tagFilter, undefined);
  await api(`${market}/${item.id}`, owner, undefined, 200, 'DELETE');
  await api(market, owner, edit, 404);
  assert.equal((await api(`${market}?tag=情趣用品`, owner)).total, 0);
  const oldUpload = { name: '旧格式', content: 'plain' };
  const old = await api(market, owner, oldUpload, 201);
  assert.equal((await api(market, owner, { ...oldUpload, content: 'changed' }, 201)).item.id, old.item.id);
});

test('concurrent edits admit one writer; admin saves keep large packages and transfers retain counters', async t => {
  const { api, owner, other, admin } = await start(t);
  const { item } = await api(market, owner, { name: '初稿', content: pack() }, 201);
  const edits = ['新稿甲', '新稿乙'].map(name => api(market, owner,
    { ...item, name, ifUpdatedAt: item.updatedAt }, [201, 409]));
  assert.deepEqual((await Promise.all(edits)).sort(), [201, 409]);
  const content = JSON.stringify({ ...JSON.parse(pack(['魔法'])), more: 'x'.repeat(22000) });
  const saved = await api(manage, admin, { ...item, content });
  assert.equal(saved.item.content, content);
  assert.equal((await api(`${market}?tag=魔法`, other)).total, 1);
  await api(`${market}/${item.id}/dislike`, other, {});
  await api(`${manage}/${item.id}/transfer`, admin, { targetModule: 'worldbook' });
  assert.equal((await api('/api/worldbook', admin)).items[0].dislikeCount, 1);
});

test('workshop votes toggle, switch and coexist with reports; downloads count separately from collectors', async t => {
  const { api, owner, other, admin } = await start(t);
  const { item } = await api(market, owner, { name: '草药', content: pack() }, 201);
  assert.equal(item.authorTitle, '位面商人');
  const action = async type => (await api(`${market}/${item.id}/${type}`, other, {})).item;
  for (const [type, vote, likes, dislikes, reports] of [
    ['like', 'like', 1, 0, 0], ['like', '', 0, 0, 0], ['dislike', 'dislike', 0, 1, 0],
    ['dislike', '', 0, 0, 0], ['like', 'like', 1, 0, 0], ['report', 'like', 1, 0, 1],
    ['dislike', 'dislike', 0, 1, 1], ['like', 'like', 1, 0, 1],
  ]) {
    const row = await action(type);
    assert.deepEqual([row.myVote, row.likeCount, row.dislikeCount, row.reportCount], [vote, likes, dislikes, reports]);
    assert.equal(row.updatedAt, item.updatedAt);
  }
  await api(`${market}/${item.id}/report`, other, {}, 409);
  assert.equal((await api(market, other)).items[0].myVote, 'like');
  assert.equal((await api(market, owner)).items[0].myVote, '');
  assert.equal((await action('download')).downloadCount, 1);
  assert.equal((await action('download')).myVote, 'like');
  const { creator } = await api(market, owner);
  assert.deepEqual([creator.published, creator.likes, creator.downloads, creator.collectors], [1, 1, 2, 1]);
  const { reactions } = await api(`${manage}/${item.id}/reactions`, admin);
  assert.deepEqual(reactions.map(row => row.reaction).sort(), ['like', 'report']);
  await api(manage, admin, { ...item, likeCount: 10, downloadCount: 321 });
  assert.equal((await action('like')).likeCount, 9);
  const current = (await api('/api/auth/me', owner)).user.creator;
  assert.equal(current.title, '人气匠人');
  assert.equal(current.downloads, 321);
  assert.equal(current.collectors, 1);
});

test('account titles, administrator-only role changes, public identity snapshots and anonymous allowlist', async t => {
  const { api, owner, other, admin, alice, root } = await start(t);
  const titleRoute = '/api/auth/title';
  assert.equal(alice.creator.title, '万界旅者');
  assert.equal(root.creator.title, adminTitle);
  assert.equal(root.creator.titles.find(title => title.name === adminTitle).quality, '至高');
  await api(titleRoute, '', { title: adminTitle }, 401);
  await api(titleRoute, owner, { title: adminTitle }, 403);
  await api(titleRoute, owner, { title: '位面商人' }, 403);
  await api(market, owner, { name: '怀表', content: pack(['记忆']) }, 201);
  const publicPost = await api(chat, owner, { content: '测试', persona: ' 钟表匠 ', world: '星城', title: adminTitle }, 201);
  const message = publicPost.message;
  assert.equal(message.username, 'alice');
  assert.equal(message.title, '位面商人');
  assert.equal(message.persona, '钟表匠');
  assert.equal(message.world, '星城');
  assert.match(message.terminal, /^\d{6}$/);
  const { user } = await api(titleRoute, owner, { title: '万界旅者' });
  assert.equal(user.creator.title, '万界旅者');
  assert.equal((await api(market, other)).items[0].authorTitle, '万界旅者');
  const list = await api(chat, owner);
  assert.equal(list.chatIdentity, true);
  assert.deepEqual(list.creator, user.creator);
  assert.equal(list.messages[0].title, '位面商人');
  const role = `/api/admin/users/${alice.id}/role`;
  await api(role, admin, { role: 'admin' });
  assert.equal((await api('/api/auth/me', owner)).user.creator.title, adminTitle);
  await api(titleRoute, owner, { title: adminTitle });
  await api(role, admin, { role: 'user' });
  assert.equal((await api('/api/auth/me', owner)).user.creator.title, '位面商人');
  await api(titleRoute, owner, { title: adminTitle }, 403);

  await api(chat, other, { content: '测试', anonymous: 'true' }, 400);
  await api(chat, other, { content: '测试', world: 'a'.repeat(81) }, 400);
  const anon = (await api(chat, other, { content: '匿名测试', anonymous: true, world: '私密世界', persona: '私密角色' }, 201)).message;
  assert.match(anon.username, /^匿名旅者 #\d{3}$/);
  await api(chat, other, { content: '匿名冷却', anonymous: true }, 429);
  for (const row of [anon, (await api(chat, owner)).messages.find(row => row.id === anon.id),
    (await api(`${chat}/${anon.id}/like`, owner, {})).message,
    (await api(`${chat}/${anon.id}/dislike`, admin, {})).message]) {
    assert.deepEqual(Object.keys(row).sort(), ['anonymous', 'content', 'createdAt', 'dislikeCount', 'id', 'likeCount', 'username']);
    assert.equal(row.username, anon.username);
    assert.equal(row.anonymous, true);
  }
  const moderated = (await api('/api/admin/chat/messages?q=bob', admin)).messages[0];
  assert.equal(moderated.username, 'bob');
  assert.ok(moderated.userId);
  assert.equal(moderated.id, anon.id);
  await api(`/api/admin/chat/messages/${anon.id}`, admin, { status: 'hidden' });
  assert.equal((await api(chat, owner)).messages.some(row => row.id === anon.id), false);
});

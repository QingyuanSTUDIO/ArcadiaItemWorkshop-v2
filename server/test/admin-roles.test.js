import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';

const users = '/api/admin/users';
const book = '/api/admin/worldbook';
const ban = { action: 'ban', method: 'account', duration: '1d' };

// Each test has its own in-memory server. Client addresses are local proxy fixtures only.
async function start(t, configuredName) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const password = randomUUID();
  const env = { ...process.env, NODE_TEST_CONTEXT: 'local', DATABASE_PATH: ':memory:', HOST: '127.0.0.1', PORT: String(port),
    ADMIN_PASSWORD: password, SESSION_SECRET: randomUUID(), TRUST_PROXY: 'true', ALLOWED_ORIGINS: '',
    DIRECT_HOST: '', DIRECT_TLS_CERT: '', DIRECT_TLS_KEY: '', DEBUG_ERRORS: 'false' };
  if (configuredName) env.ADMIN_USERNAME = configuredName;
  else delete env.ADMIN_USERNAME;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url), env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) });
  assert.match(ready.toString(), /ArcadiaItemWorkshop API:/);

  async function api(route, actor, body, expected = 200) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': actor.ip,
        ...(actor.token && { Authorization: `Bearer ${actor.token}` }) },
    });
    const data = await response.json();
    assert.equal(response.status, expected, `${route} ${data.error || ''}`);
    return data;
  }
  async function login(username, ip, expected) {
    const { user, token } = await api('/api/admin/login', { ip }, { username, password }, expected);
    return { id: user?.id, token, ip };
  }
  async function register(username, ip) {
    const { user } = await api('/api/auth/register', { ip }, { username, password }, 201);
    return { id: user.id, ip };
  }
  const owner = await login(configuredName || 'admin', '192.0.2.1');
  const role = (actor, target, role, status) => api(`${users}/${target.id}/role`, actor, { role }, status);
  async function appoint(username, ip) {
    const user = await register(username, ip);
    await role(owner, user, 'admin');
    return login(username, ip);
  }
  return { api, owner, register, login, role, appoint };
}

test('only the primary admin can assign one custom title per account and revoke it everywhere', async t => {
  const { api, owner, appoint } = await start(t);
  const editor = await appoint('editor', '192.0.2.2');
  const manage = '/api/admin/titles';
  const setFor = `${manage}/${editor.id}`;
  const playerTitle = '/api/auth/title';
  const chat = '/api/chat/messages';
  const first = { name: '裂隙指挥官', quality: '史诗' };
  assert.equal((await api('/api/auth/me', owner)).user.canManageTitles, true);
  assert.equal((await api('/api/auth/me', editor)).user.canManageTitles, undefined);
  await api(manage, editor, undefined, 403);
  await api(setFor, editor, first, 403);
  await api(setFor, owner, { name: '阿卡狄亚管理员', quality: '至高' }, 400);
  await api(setFor, owner, { name: 'x'.repeat(25), quality: '至高' }, 400);
  await api(setFor, owner, { name: '测试\u202e', quality: '至高' }, 400);
  await api(setFor, owner, { name: '测试', quality: '错误品级' }, 400);
  const { customTitle } = await api(setFor, owner, first);
  const mine = await api(`${manage}/${owner.id}`, owner, { name: '星轨监察者', quality: '至高' });
  assert.equal(mine.customTitle.name, '星轨监察者');
  assert.deepEqual((await api(`${manage}?q=${encodeURIComponent('裂隙')}`, owner)).users.map(user => user.customTitle), [customTitle]);
  await api(playerTitle, owner, { titleId: customTitle.id }, 403);
  await api(playerTitle, editor, { titleId: 'quest-300' }, 403);
  await api(playerTitle, editor, { titleId: customTitle.id });
  const posted = (await api(chat, editor, { content: '频道签到' }, 201)).message;
  const anonymous = (await api(chat, editor, { content: '匿名签到', anonymous: true }, 201)).message;
  assert.deepEqual(posted.titleDetails, customTitle);
  assert.equal(anonymous.titleDetails, undefined);
  assert.equal(anonymous.userId, undefined);
  const renamed = (await api(setFor, owner, { name: '裂隙守望者', quality: '传说' })).customTitle;
  assert.equal(renamed.id, customTitle.id);
  const holdings = await api(`${users}/${editor.id}/titles`, editor);
  assert.deepEqual(holdings.titleDetails, renamed);
  assert.equal(holdings.titles.filter(title => title.category === 'custom').length, 1);
  assert.ok(holdings.titles.every(title => title.unlocked));
  const readPost = async () => (await api(chat, owner)).messages.find(message => message.id === posted.id);
  assert.deepEqual((await readPost()).titleDetails, renamed);
  await api(setFor, editor, { remove: true }, 403);
  assert.equal((await api(setFor, owner, { remove: true })).customTitle, null);
  assert.notEqual((await api('/api/auth/me', editor)).user.creator.titleDetails.id, customTitle.id);
  assert.equal((await readPost()).titleDetails.id, 'traveler');
  const reissued = (await api(setFor, owner, first)).customTitle;
  assert.notEqual(reissued.id, customTitle.id);
  assert.equal((await readPost()).titleDetails.id, 'traveler');
});

test('the default primary account appoints and removes admins without losing self protection', async t => {
  const { api, owner, register, login, role } = await start(t);
  const player = await register('editor', '192.0.2.2');
  await login('editor', player.ip, 403);
  assert.equal((await api(users, owner)).canManageRoles, true);
  await role(owner, owner, 'user', 403);
  await api(`${users}/${owner.id}/ban`, owner, ban, 403);
  assert.equal((await role(owner, player, 'admin')).user.role, 'admin');
  const editor = await login('editor', player.ip);
  assert.equal((await api(users, editor)).canManageRoles, false);
  await role(editor, editor, 'user', 403);
  assert.equal((await role(owner, editor, 'user')).user.role, 'user');
  await api(users, editor, undefined, 401);
  await login('editor', player.ip, 403);
});

test('with a custom primary account even an admin named admin can only moderate content and manage players', async t => {
  const { api, owner, register, role, appoint } = await start(t, 'curator');
  const editor = await appoint('admin', '192.0.2.2');
  const peer = await appoint('reviewer', '192.0.2.3');
  const player = await register('player', '192.0.2.4');
  const page = await api(users, editor);
  assert.equal(page.canManageRoles, false);
  await role(editor, player, 'admin', 403);
  for (const target of [owner, peer]) {
    await role(editor, target, 'user', 403);
    for (const method of ['account', 'ip']) await api(`${users}/${target.id}/ban`, editor, { ...ban, method }, 403);
    const row = page.users.find(user => user.id === target.id);
    assert.equal(row.account_bannable, false);
    assert.equal(row.ip_bannable, false);
  }
  await api(`${users}/${peer.id}/ban`, owner, ban);
  await api(`${users}/${peer.id}/ban`, editor, { ...ban, action: 'unban' }, 403);
  await api(users, peer, undefined, 403);
  await api(`${users}/${peer.id}/ban`, owner, { ...ban, action: 'unban' });
  await api(users, peer);
  for (const method of ['account', 'ip']) {
    const route = `${users}/${player.id}/ban`;
    await api(route, editor, { ...ban, method });
    assert.equal((await api(users, editor)).users.find(row => row.id === player.id)[`${method}_banned`], true);
    await api(route, editor, { action: 'unban', method });
  }
  const { item } = await api(book, owner, { name: '潮汐', module: 'workshop', content: '原文' });
  const transfer = targetModule => api(`${book}/${item.id}/transfer`, editor, { targetModule });
  const pending = (await transfer('review')).item;
  const edited = await api(book, editor, { ...pending, module: 'review', content: '修订', ifUpdatedAt: pending.updatedAt });
  assert.equal(edited.item.moderationStatus, 'review');
  assert.equal((await transfer('workshop')).item.content, '修订');
  assert.equal((await api(`${book}?module=workshop`, editor)).items[0].id, item.id);
});

test('both IP actions protect administrators, including addresses shared with players', async t => {
  const { api, owner, register, appoint } = await start(t, 'curator');
  const editor = await appoint('editor', '192.0.2.2');
  const peer = await appoint('reviewer', '2001:db8::3');
  const shared = await register('neighbor', peer.ip);
  const row = (await api(users, editor)).users.find(user => user.id === shared.id);
  assert.equal(row.account_bannable, true);
  assert.equal(row.ip_bannable, false);
  const route = `${users}/${shared.id}/ban`;
  await api(route, editor, { ...ban, method: 'ip' }, 403);
  await api(route, editor, ban);
  await api(route, editor, { action: 'unban', method: 'account' });
  for (const ip of [owner.ip, `::ffff:${owner.ip}`, '2001:DB8:0::3', editor.ip]) {
    await api('/api/admin/ip-bans', editor, { ip, duration: '1d' }, 403);
  }
  await api(users, owner);
  await api(users, peer);
  const player = await register('visitor', '192.0.2.5');
  await api('/api/admin/ip-bans', editor, { ip: player.ip, duration: '1d' });
  await api(`${users}/${player.id}/ban`, editor, { action: 'unban', method: 'ip' });
  await api(`${users}/${peer.id}/ban`, owner, { ...ban, method: 'ip' });
  await api(users, peer, undefined, 403);
  await api(`${users}/${peer.id}/ban`, owner, { action: 'unban', method: 'ip' });
  await api(users, peer);
});

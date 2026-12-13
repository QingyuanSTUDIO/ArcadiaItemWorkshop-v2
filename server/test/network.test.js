import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/database.js';
import { bannableIp, requestNetwork } from '../src/network.js';

const tavern = 'https://tavern.example';
const adminIp = '192.0.2.10';
const userIp = '198.51.100.7';
const otherIp = '203.0.113.12';
const invalidIps = ['', 'unknown', '127.8.9.10', '::1', '::ffff:127.0.0.2', '::FFFF:7F00:1',
  '0:0:0:0:0:0:0:1', '0.0.0.0', '::', 'fe80::1%eth0', '192.0.2.1:80', '[::1]', 'example.org', '1.1.1.1, 2.2.2.2'];

function network(remoteAddress, headers, trustProxy = true) {
  return requestNetwork({ socket: { remoteAddress }, headers }, { trustProxy, allowedOrigins: new Set([tavern]) });
}

test('only a loopback peer with proxy trust may supply a single client IP', () => {
  const headers = { 'x-real-ip': userIp, 'x-forwarded-for': `${userIp}, ${otherIp}` };
  assert.equal(network(adminIp, headers).clientIp, adminIp);
  assert.equal(network('127.0.0.1', headers, false).clientIp, '');
  for (const peer of ['127.0.0.2', '::1', '::ffff:127.0.0.1']) {
    assert.equal(network(peer, headers).clientIp, userIp);
    assert.equal(network(peer, { ...headers, 'x-real-ip': 'bad, 1.1.1.1' }).clientIp, otherIp);
    assert.equal(network(peer, { 'x-forwarded-for': `${otherIp}, bad` }).clientIp, '');
    assert.equal(network(peer, { 'x-forwarded-for': `${otherIp},` }).clientIp, '');
  }
  for (const ip of invalidIps) assert.equal(bannableIp(ip), '');
  assert.equal(bannableIp('::ffff:c000:020a'), adminIp);
  assert.equal(bannableIp('2001:DB8:0:0::F'), '2001:db8::f');
});

test('admin IP diagnostics distinguish disabled proxy and missing forwarding', () => {
  const headers = { 'x-real-ip': '::1', 'x-forwarded-for': `${otherIp}, ${userIp}:4321` };
  assert.equal(network('127.0.0.1',headers,false).ipStatus,'proxy-off');
  assert.equal(network('127.0.0.1',{}).ipStatus,'missing-header');
  assert.equal(network('127.0.0.1',headers).ipStatus,'forwarded');
  assert.equal(network('127.0.0.1',headers).clientIp,userIp);
  assert.equal(network('::1',{'x-real-ip':'[2001:db8::1]:443'}).clientIp,'2001:db8::1');
  assert.equal(network('::1',{'x-forwarded-for':`${userIp}, ::1`}).clientIp,'');
  assert.equal(network(adminIp,headers).ipStatus,'direct');
  assert.equal(network(adminIp,headers).clientIp,adminIp);
});

test('same-origin matching uses Host, port and trusted scheme, not forwarded host', () => {
  const host = 'admin.example:8443';
  const origin = `https://${host}`;
  const check = headers => network('::1', { host, origin, ...headers });
  assert.ok(check({}).allowCookie);
  assert.ok(check({ 'x-forwarded-proto': 'https' }).allowCookie);
  assert.equal(check({ 'x-forwarded-proto': 'http' }).allowed, false);
  assert.equal(network(otherIp, { host, origin, 'x-forwarded-proto': 'https' }).allowed, false);
  assert.equal(check({ host: 'admin.example', 'x-forwarded-host': host }).allowed, false);
  assert.equal(check({ origin: tavern }).allowCookie, false);
  assert.equal(check({ origin: undefined, referer: `${tavern}/` }).allowCookie, false);
  assert.equal(check({ origin: undefined, 'sec-fetch-site': 'same-site' }).allowCookie, false);
  assert.ok(check({ origin: undefined, 'sec-fetch-site': 'same-origin' }).allowCookie);
  for (const bad of ['null', `${origin}/path`, `${origin}.invalid`, `${origin}, ${tavern}`, 'https://name@admin.example:8443']) {
    assert.equal(check({ origin: bad }).allowed, false);
  }
});

async function start(t, origins = '', trustProxy = true) {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(root, 'arcadia-network-'));
  const filename = path.join(dir, 'test.sqlite');
  const admin = { username: 'netadmin', password: randomUUID() };
  const visitor = { username: 'visitor', password: randomUUID() };
  let child, db;
  t.after(async () => {
    db?.close();
    if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    assert.equal(path.dirname(await realpath(dir)), root);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: filename,
      DIRECT_HOST: '', DIRECT_TLS_CERT: '', DIRECT_TLS_KEY: '',
      ADMIN_USERNAME: admin.username, ADMIN_PASSWORD: admin.password, SESSION_SECRET: randomUUID(),
      ALLOWED_ORIGINS: origins, TRUST_PROXY: String(trustProxy), DEBUG_ERRORS: 'false' },
  });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
  assert.ok(ready.toString().includes('ArcadiaItemWorkshop API:'));
  db = openDatabase(filename);
  const host = `127.0.0.1:${port}`;
  const local = { origin: `https://${host}`, 'x-forwarded-proto': 'https' };
  async function api(route, { body, method = body ? 'POST' : 'GET', headers, token, ip } = {}) {
    const response = await fetch(`http://${host}${route}`, {
      method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }),
        ...(ip && { 'x-real-ip': ip }), ...headers }, body: JSON.stringify(body),
    });
    const data = response.status === 204 ? {} : await response.json();
    return { ...data, status: response.status, headers: response.headers };
  }
  return { admin, visitor, local, api, db };
}

test('open CORS accepts Bearer but does not read, write or clear cross-origin cookies', async t => {
  const { api, admin, visitor, local } = await start(t);
  const preflight = await api('/api/auth/me', { method: 'OPTIONS', headers: { origin: tavern, 'access-control-request-headers': 'authorization' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), tavern);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/i);
  assert.equal(preflight.headers.has('access-control-allow-credentials'), false);
  const login = await api('/api/admin/login', { headers: local, body: admin });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.ok(login.headers.get('set-cookie').includes('Secure'));
  assert.equal((await api('/api/admin/users', { headers: { ...local, cookie } })).status, 200);
  assert.equal((await api('/api/auth/me', { headers: { cookie } })).status, 200);
  const headers = { origin: tavern, cookie };
  for (const route of ['/api/auth/me', '/api/admin/users', '/api/chat/messages']) {
    const blocked = await api(route, { headers });
    assert.equal(blocked.status, 401);
    assert.equal(blocked.headers.has('access-control-allow-credentials'), false);
  }
  assert.equal((await api('/api/admin/users', { headers: { cookie, origin: 'null' } })).status, 401);
  assert.equal((await api('/api/admin/users', { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status, 401);
  assert.equal((await api('/api/auth/register', { headers, body: visitor })).status, 201);
  const user = await api('/api/auth/login', { headers, body: visitor });
  assert.equal(user.status, 200);
  assert.ok(user.token && !user.headers.has('set-cookie') && !('password_hash' in user.user));
  assert.equal((await api('/api/auth/me', { headers, token: user.token })).user.id, user.user.id);
  assert.equal((await api('/api/admin/users', { headers, token: user.token })).status, 401);
  assert.equal((await api('/api/admin/users', { headers, token: login.token })).status, 200);
  assert.equal((await api('/api/admin/login', { headers, body: visitor })).status, 403);
  for (const route of ['/api/auth/logout', '/api/admin/logout']) {
    assert.equal((await api(route, { headers, body: {} })).headers.has('set-cookie'), false);
  }
});

test('resident entries accept same-origin admin cookies, require Bearer across origins and enforce IP bans', async t => {
  const { api, admin, local } = await start(t);
  const route = '/api/resident-entries';
  const login = await api('/api/admin/login', { headers: local, body: admin, ip: adminIp });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { ...local, cookie };
  const body = { name: '常驻说明', content: '跨行\n说明', enabled: false, order: 42, expectedRevision: 0 };
  for (const payload of [undefined, body]) {
    assert.equal((await api(route, { headers: { origin: tavern, cookie }, body: payload })).status, 401);
  }
  assert.equal((await api(route, { headers })).version, 1);
  const saved = await api(route, { headers, body });
  assert.equal(saved.status, 200);
  const page = await api(route, { token: login.token, headers: { origin: tavern } });
  assert.equal(page.version, 2);
  assert.deepEqual(page.items.at(-1), saved.item);
  assert.equal((await api('/api/admin/ip-bans', { headers, ip: adminIp, body: { ip: userIp, duration: '1d' } })).status, 200);
  for (const payload of [undefined, body]) {
    const denied = await api(route, { headers, ip: userIp, body: payload });
    assert.equal(denied.status, 403);
    assert.equal(denied.method, 'ip');
  }
});

test('allowlist rejects before writes; same-origin admin still works over HTTPS', async t => {
  const { api, admin, visitor, local, db } = await start(t, `http://localhost:8000, ${tavern}`);
  const login = await api('/api/admin/login', { body: admin, headers: local, ip: adminIp });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { origin: 'https://blocked.example', cookie };
  const before = db.pragma('data_version', { simple: true });
  for (const [route, body, method] of [
    ['/api/auth/register', visitor], ['/api/auth/login', admin], ['/api/auth/me'],
    ['/api/admin/ip-bans', { ip: userIp, duration: '1d' }], ['/api/health', undefined, 'OPTIONS'],
  ]) {
    const result = await api(route, { headers, token: login.token, ip: otherIp, body, method });
    assert.equal(result.status, 403);
    assert.ok(!result.headers.has('access-control-allow-origin') && !result.headers.has('set-cookie'));
  }
  assert.equal(db.pragma('data_version', { simple: true }), before);
  assert.equal((await api('/api/auth/register', { body: visitor, headers: { origin: tavern } })).status, 201);
  assert.equal((await api('/api/admin/users', { headers: { origin: tavern, cookie } })).status, 401);
  assert.equal((await api('/api/admin/users', { headers: { ...local, cookie } })).status, 200);
});

test('registration, login, me, authorization and report deduplication use the same trusted hop', async t => {
  const { api, admin, visitor, db } = await start(t);
  const headers = { 'x-forwarded-for': `${adminIp}, ${userIp}` };
  const registered = await api('/api/auth/register', { headers, body: visitor });
  assert.equal(registered.user.last_ip, userIp);
  const user = await api('/api/auth/login', { headers, ip: otherIp, body: visitor });
  assert.equal(user.user.last_ip, otherIp);
  const { token } = user;
  const lastIp = () => db.prepare('SELECT last_ip FROM users WHERE id = ?').get(user.user.id).last_ip;
  assert.equal((await api('/api/auth/me', { token, ip: '2001:DB8::1' })).user.last_ip, '2001:db8::1');
  assert.equal(lastIp(), '2001:db8::1');
  assert.equal((await api('/api/worldbook', { headers, token })).status, 200);
  assert.equal(lastIp(), userIp);
  assert.equal((await api('/api/chat/messages', { token, ip: otherIp })).status, 200);
  assert.equal(lastIp(), otherIp);
  await api('/api/auth/login', { body: visitor });
  await api('/api/auth/me', { token, headers: { 'x-forwarded-for': `${adminIp}, invalid` } });
  await api('/api/chat/messages', { token, ip: '::ffff:127.0.0.1' });
  assert.equal(lastIp(), otherIp);
  const login = await api('/api/admin/login', { body: admin, ip: adminIp });
  assert.equal(login.user.last_ip, adminIp);
  const list = await api('/api/admin/users', { token: login.token, ip: userIp });
  assert.equal(list.ipStatus, 'forwarded');
  assert.equal(list.users.find(row => row.id === login.user.id).last_ip, userIp);
  assert.equal(list.users.find(row => row.id === user.user.id).ip_bannable, true);
  const body = JSON.parse(await readFile(new URL('./example-item.json', import.meta.url), 'utf8'));
  const created = await api('/api/items', { body });
  assert.equal(created.status, 201);
  const report = h => api(`/api/items/${created.item.id}/report`, { headers: h, body: { reason: 'duplicate' } });
  assert.equal((await report(headers)).status, 200);
  assert.equal((await report({ 'x-forwarded-for': `${otherIp}, ${userIp}` })).status, 409);
  assert.equal((await report({ 'x-real-ip': `::ffff:${userIp}` })).status, 409);
  assert.equal((await report({ 'x-real-ip': otherIp })).status, 200);
});

test('an authenticated archive read updates a pending IP only when the local proxy supplies a usable address', async t => {
  const { api, admin, visitor } = await start(t);
  const { token } = await api('/api/admin/login', { body: admin });
  const { user } = await api('/api/auth/register', { body: visitor });
  const player = await api('/api/auth/login', { body: visitor });
  async function userRow() {
    const page = await api('/api/admin/users', { token });
    assert.equal(page.ipStatus, 'missing-header');
    return page.users.find(row => row.id === user.id);
  }
  const visit = async headers => {
    const page = await api('/api/archive?kind=private', { token: player.token, headers });
    assert.equal(page.status, 200);
    assert.equal(Object.hasOwn(page, 'ipStatus'), false);
  };
  assert.equal((await userRow()).last_ip, '');
  await visit({ 'x-real-ip': '::1', 'x-forwarded-for': `${otherIp}, ${userIp}:4321` });
  assert.equal((await userRow()).last_ip, userIp);
  await visit({ 'x-real-ip': '[2001:DB8::F]:443' });
  await visit({ 'x-real-ip': `${otherIp}:65536`, 'x-forwarded-for': `${otherIp}, 127.0.0.1` });
  await visit({});
  assert.equal((await userRow()).last_ip, '2001:db8::f');
});

test('loopback cannot replace a real IP or enforce legacy IP bans with proxy trust off', async t => {
  const { api, admin, visitor, db } = await start(t, '', false);
  db.prepare('INSERT INTO ip_bans (ip, ban_until, created_at) VALUES (?, ?, ?)')
    .run('127.0.0.1', '9999-12-31T23:59:59.999Z', new Date().toISOString());
  const login = await api('/api/admin/login', { body: admin, ip: adminIp });
  assert.equal(login.status, 200);
  const registered = await api('/api/auth/register', { body: visitor, ip: userIp });
  assert.equal(registered.user.last_ip, '');
  const update = db.prepare('UPDATE users SET last_ip = ? WHERE id = ?');
  const id = registered.user.id;
  update.run(userIp, id);
  const user = await api('/api/auth/login', { body: visitor, ip: otherIp });
  assert.equal(user.user.last_ip, userIp);
  assert.equal((await api('/api/auth/me', { token: user.token, ip: otherIp })).user.last_ip, userIp);
  for (const ip of ['127.0.0.1', 'unknown', '::ffff:127.0.0.1', '::FFFF:7F00:1', '0:0:0:0:0:0:0:1']) {
    update.run(ip, id);
    const list = await api('/api/admin/users', { token: login.token });
    assert.equal(list.ipStatus, 'proxy-off');
    const row = list.users.find(row => row.id === id);
    assert.equal(row.last_ip, '');
    assert.equal(db.prepare('SELECT last_ip FROM users WHERE id = ?').pluck().get(id), ip);
    assert.equal(row.ip_bannable, false);
    assert.equal(row.ip_banned, false);
    const ban = { action: 'ban', method: 'ip', duration: '1d' };
    assert.equal((await api(`/api/admin/users/${id}/ban`, { token: login.token, body: ban })).status, 400);
  }
});

test('admin cannot ban or demote self, ban a shared IP, or bypass account and IP bans', async t => {
  const { api, admin, visitor } = await start(t);
  const login = await api('/api/admin/login', { body: admin, ip: adminIp });
  const manage = (route, body) => api(`/api/admin/${route}`, { token: login.token, ip: adminIp, body });
  const own = `users/${login.user.id}`;
  const ban = { action: 'ban', method: 'ip', duration: '1d' };
  assert.equal((await manage(`${own}/role`, { role: 'user' })).status, 403);
  assert.equal((await manage(`${own}/ban`, { ...ban, method: 'account' })).status, 403);
  assert.equal((await manage(`${own}/ban`, ban)).status, 403);
  for (const ip of invalidIps) assert.equal((await manage('ip-bans', { ip, duration: '1d' })).status, 400);
  assert.equal((await manage('ip-bans', { ip: '::ffff:c000:020a', duration: '1d' })).status, 403);
  const { user } = await api('/api/auth/register', { body: visitor, ip: adminIp });
  const route = `users/${user.id}/ban`;
  assert.equal((await manage('users')).users.every(row => row.ip_bannable === false), true);
  assert.equal((await manage(route, ban)).status, 403);
  const { token } = await api('/api/auth/login', { body: visitor, ip: userIp });
  assert.equal((await api(`/api/admin/${route}`, { token, ip: userIp, body: ban })).status, 401);
  assert.equal((await manage(route, { ...ban, ip: adminIp })).status, 400);
  assert.equal((await manage(route, ban)).status, 200);
  assert.equal((await manage('users')).users.find(row => row.id === user.id).ip_banned, true);
  const headers = { 'x-forwarded-for': `${otherIp}, ::ffff:${userIp}` };
  for (const url of ['/api/admin/login', '/api/auth/login', '/api/auth/register']) {
    assert.equal((await api(url, { headers, body: visitor })).method, 'ip');
  }
  for (const url of ['/api/auth/me', '/api/worldbook', '/api/chat/messages']) {
    assert.equal((await api(url, { headers, token })).status, 403);
  }
  assert.equal((await api('/api/admin/users', { headers, token: login.token })).status, 403);
  assert.equal((await manage(route, { ...ban, action: 'unban' })).status, 200);
  assert.equal((await api('/api/auth/me', { token, headers })).status, 200);
  assert.equal((await manage(route, { ...ban, method: 'account' })).status, 200);
  assert.equal((await api('/api/auth/me', { token })).method, 'account');
  assert.equal((await api('/api/auth/login', { ip: otherIp, body: visitor })).status, 403);
  assert.equal((await manage(route, { method: 'account', action: 'unban' })).status, 200);
  assert.equal((await api('/api/auth/me', { token, ip: userIp })).status, 200);
});

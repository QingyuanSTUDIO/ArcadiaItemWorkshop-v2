import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';

test('separate TLS listener serves player accounts and drafts without cookies or admin routes', async t => {
  const gitSsl = 'C:/Program Files/Git/usr/bin/openssl.exe';
  const openssl = process.platform === 'win32' && existsSync(gitSsl) ? gitSsl : 'openssl';
  if (spawnSync(openssl,['version']).error?.code === 'ENOENT') return t.skip('OpenSSL required for ephemeral TLS test');
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(root,'arcadia-local-tls-'));
  const cert = path.join(dir,'cert.pem'), key = path.join(dir,'key.pem');
  let child;
  t.after(async () => {
    if (child?.exitCode === null) {
      const exited = once(child,'exit'); child.kill(); await exited;
    }
    assert.equal(path.dirname(await realpath(dir)), root);
    await rm(dir, {recursive:true,force:true,maxRetries:3});
  });
  const host = '127.0.0.2';
  const generated = spawnSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=local-only','-addext',`subjectAltName=IP:${host}`,'-keyout',key,'-out',cert]);
  assert.equal(generated.status,0, generated.stderr?.toString().slice(0,300));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe,'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  child = spawn(process.execPath,['src/server.js'], {cwd:new URL('..',import.meta.url),windowsHide:true,stdio:['ignore','pipe','inherit'],
    env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATABASE_PATH:':memory:',SESSION_SECRET:randomUUID(),ADMIN_PASSWORD:randomUUID(),
      ALLOWED_ORIGINS:'',TRUST_PROXY:'true',DIRECT_HOST:host,DIRECT_TLS_CERT:cert,DIRECT_TLS_KEY:key}});
  await once(child.stdout,'data',{signal:AbortSignal.timeout(6000)});
  const ca = readFileSync(cert);
  function call(route, body, token, method = body ? 'POST' : 'GET') {
    return new Promise((resolve,reject) => {
      const request = https.request({host,port,ca,path:route,method,headers:{'Content-Type':'application/json',Origin:'https://tavern.example',
        ...(token && {Authorization:`Bearer ${token}`})}}, response => {
        let data = '';
        response.on('data',chunk => { data += chunk; });
        response.on('end',() => resolve({status:response.statusCode,headers:response.headers, ...JSON.parse(data || '{}')}));
      });
      request.on('error', reject); request.end(JSON.stringify(body));
    });
  }
  const player = { username:'local_only',password:randomUUID() };
  assert.equal((await call('/api/health')).service,'arcadia-item-workshop-v2');
  assert.equal((await call('/api/auth/login',undefined,undefined,'OPTIONS')).status,204);
  assert.equal((await call('/api/auth/register',player)).status,201);
  const login = await call('/api/auth/login', player);
  assert.equal(login.status,200);
  assert.ok(login.token && !login.headers['set-cookie']);
  assert.equal((await call('/api/auth/me',undefined,login.token)).user.username, player.username);
  const data = { section: 'lore', values: { keywords: '回音，山谷', mechanism_usage: '轻敲\n回放',
    scenarios: '山谷\n林间', safety_override: '天亮\n启用', ai_directive: '只描述\n听到的声音' } };
  const saved = await call('/api/archive', { kind: 'draft', id: 'echo', expectedRevision: 0, data }, login.token);
  assert.equal(saved.status, 200);
  assert.deepEqual((await call('/api/archive?kind=draft', undefined, login.token)).items[0].data, data);
  assert.equal((await call('/api/auth/redeem/confirm', { operationId: 'a'.repeat(32) }, login.token)).status, 404);
  assert.equal((await call('/api/auth/redeem/confirm', undefined, undefined, 'OPTIONS')).status, 204);
  assert.equal((await call('/api/auth/logout',{},login.token)).status,200);
  for (const route of ['/admin','/api/admin/users','/api/admin/login','/api/chat/messages','/api/default-items','/api/worldbook/workshop']) {
    assert.equal((await call(route)).status, 404);
  }
  const response = await fetch(`http://127.0.0.1:${port}/admin`);
  assert.equal(response.status,200);
  assert.match(await response.text(),/工坊 v2/);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';

export async function startLocalApi(t) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const password = randomUUID();
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_TEST_CONTEXT: 'local', HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: ':memory:',
      ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password, SESSION_SECRET: randomUUID(), ALLOWED_ORIGINS: '',
      DIRECT_HOST: '', DIRECT_TLS_CERT: '', DIRECT_TLS_KEY: '', TRUST_PROXY: 'false', DEBUG_ERRORS: 'false' },
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit'); child.kill(); await stopped;
    }
  });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) });
  assert.match(ready.toString(), /ArcadiaItemWorkshop API:/);

  async function api(route, token = '', body, expected = 200, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (Array.isArray(expected) && expected.includes(response.status)) return { status: response.status, data };
    if (response.status !== expected) assert.fail(`${method} ${route} expected ${expected}, got ${response.status}: ${data.error}\n${errors}`);
    return data;
  }
  async function login(username) {
    const credentials = { username, password };
    if (username !== 'admin') await api('/api/auth/register', '', credentials, 201);
    return api('/api/auth/login', '', credentials);
  }
  const [admin, alice, bob] = await Promise.all([login('admin'), login('alice'), login('bob')]);
  return { api, admin: admin.token, alice: alice.token, bob: bob.token };
}

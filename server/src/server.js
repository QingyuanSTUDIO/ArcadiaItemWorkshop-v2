import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, ValidationError, validateItem, validateReport } from './validation.js';
import { validateArchiveRequest, validateQuestClaim } from './archive.js';
import { isSystemTitleName } from './creator.js';
import { titleQualities } from './titles.js';
import { createRepository, openDatabase } from './database.js';
import { entryTimestamp, isWorkshopQueue } from './workshop.js';
import { MAX_POINTS } from './points.js';
import { BUILTIN_VOCABULARY, WORKSHOP_TAGS } from './workshop-vocabulary.js';
import { bannableIp, requestNetwork } from './network.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
// HTTP tests supply their own configuration and must not read local service settings.
if (!process.env.NODE_TEST_CONTEXT) loadEnvFile(path.join(ROOT, '.env'));
const PORT = parseInteger(process.env.PORT, 9191, 1, 65535);
// v2 默认仅供本机和 HTTPS 反向代理访问。
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY_BYTES = 128 * 1024;
const allowedOrigins = new Set((process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean));
const trustProxy = /^(true|1)$/i.test(process.env.TRUST_PROXY?.trim() || '');
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL_MS = parseInteger(process.env.SESSION_TTL_HOURS, 24 * 30, 1, 24 * 365) * 60 * 60 * 1000;
const DEBUG_ERRORS = process.env.DEBUG_ERRORS === 'true';
const repository = createRepository(openDatabase(process.env.DATABASE_PATH || path.join(ROOT, 'data', 'workshop-v2.sqlite')));
const hashPassword = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const primaryAdminId = initializeAdmin();

function initializeAdmin() {
  if (!ADMIN_PASSWORD) return null;
  if (repository.listUsers().length === 0) {
    const now = new Date().toISOString();
    return repository.createUser({ id: crypto.randomUUID(), username: ADMIN_USERNAME, passwordHash: hashPassword(ADMIN_PASSWORD), role: 'admin', createdAt: now, updatedAt: now }).id;
  }
  const configuredAdmin = repository.findUser(ADMIN_USERNAME);
  if (configuredAdmin && configuredAdmin.role !== 'admin') repository.setUserRole(configuredAdmin.id, 'admin');
  return configuredAdmin?.id ?? null;
}

function loadEnvFile(filename) {
  try {
    const lines = fs.readFileSync(filename, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || match[1] in process.env) continue;
      const value = match[2].replace(/^(['"])(.*)\1$/, '$2');
      process.env[match[1]] = value;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('无法读取 .env：', error.message);
  }
}

function parseInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}

function archivePageValue(params, key, fallback, min, max) {
  const raw = params.get(key);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) throw new ValidationError(`${key} 必须是 ${min} 至 ${max} 的整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ValidationError(`${key} 必须是 ${min} 至 ${max} 的整数`);
  }
  return value;
}

function banUntil(value) {
  const duration = String(value || '').trim().toLowerCase();
  if (duration === 'permanent' || duration === 'forever' || duration === '永久') return '9999-12-31T23:59:59.999Z';
  const match = duration.match(/^(\d{1,7})(m|h|d|w)$/);
  if (!match) throw new ValidationError('封禁时间格式不合法，应为 30m、12h、7d、2w 或 permanent');
  const amount = Number(match[1]);
  const multipliers = { m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000, w: 7 * 24 * 60 * 60 * 1000 };
  const timestamp = Date.now() + amount * multipliers[match[2]];
  if (!Number.isFinite(timestamp) || timestamp <= Date.now()) throw new ValidationError('封禁时间必须大于 0');
  return new Date(timestamp).toISOString();
}

function nonNegativeInteger(value, fallback = 0) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

function worldbookPage(params, module, userId) {
  const workshop = module === 'workshop';
  const mine = workshop && params.get('mine') === '1';
  const productCategory = workshop ? params.get('productCategory') : null;
  if (productCategory && !Object.hasOwn(BUILTIN_VOCABULARY.types, productCategory)) {
    throw new ValidationError('productCategory 不是允许的商品分类');
  }
  const itemType = workshop ? params.get('itemType') : null;
  const tags = workshop ? [...new Set(params.getAll('tag').map(tag => tag.trim().toLowerCase()).filter(Boolean))] : [];
  if (itemType || tags.length > WORKSHOP_TAGS.length) {
    const vocabulary = repository.getWorkshopVocabulary();
    if (itemType && !Object.values(vocabulary.types).some(types => types.includes(itemType))) {
      throw new ValidationError('itemType 不是当前词库中的物品类型');
    }
    const limit = Object.values(vocabulary.tagGroups).flat().length;
    if (tags.length > limit) throw new ValidationError(`最多筛选 ${limit} 个标签`);
  }
  const requestedLimit = Number(params.get('limit'));
  const page = repository.pageWorldbookEntries({
    module, viewerId: userId, worldbookName: params.get('worldbook'), category: params.get('category'), productCategory, itemType,
    query: (params.get('q') || '').trim().slice(0, 100), sort: params.get('sort'),
    authorId: mine ? userId : params.get('authorId'), author: params.get('author')?.trim(), includeReview: mine,
    tags, match: params.get('match'), quality: workshop ? params.get('quality')?.trim() : '',
    limit: workshop && [10, 20, 50].includes(requestedLimit) ? requestedLimit : 10,
    offset: parseInteger(params.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER),
  });
  return workshop ? { ...page, tagFilter: true, multiTag: true, qualityFilter: true } : page;
}

function saveWorkshop(req, res, body, authorId) {
  const name = String(body.name || '').trim();
  if (!name || name.length > 200) throw new ValidationError('条目名称需为 1 至 200 个字符');
  if (body.createOnly !== undefined && typeof body.createOnly !== 'boolean') throw new ValidationError('createOnly 必须为布尔值');
  if (body.content != null && typeof body.content !== 'string') throw new ValidationError('content 必须为字符串');
  const content = body.content || '';
  const result = repository.saveWorkshopEntry({
    id: body.id ? String(body.id) : '', uid: body.uid == null ? undefined : String(body.uid),
    worldbookName: body.worldbookName == null ? undefined : String(body.worldbookName),
    createOnly: body.createOnly === true, ifUpdatedAt: body.ifUpdatedAt, name, content,
    category: body.category || '商品', authorId, enabled: body.enabled === false ? 0 : 1,
    strategyJson: JSON.stringify(body.strategy || {}), positionJson: JSON.stringify(body.position || {}),
    createdAt: String(body.createdAt || new Date().toISOString()),
  });
  if (result.kind === 'missing') return send(req, res, 404, { error: '创意工坊条目不存在，请刷新' });
  if (result.kind === 'forbidden') return send(req, res, 403, { error: '只能修改自己发布的创意工坊条目' });
  if (result.kind === 'reserved') return send(req, res, 409, { error: '主世界书中已有同名条目，不允许上传' });
  if (result.kind === 'duplicate') return send(req, res, 409, { error: '已有同名条目，请更换名称' });
  if (result.kind === 'conflict') return send(req, res, 409, { error: '条目版本或标识不一致，请刷新后重试' });
  return send(req, res, 201, { item: result.item });
}

function validateChatContent(value) {
  if (typeof value !== 'string') throw new ValidationError('留言内容必须是字符串');
  const content = value.trim();
  if (!content) throw new ValidationError('留言内容不能为空');
  if (content.length > 1000) throw new ValidationError('留言内容不能超过 1000 个字符');
  if (/<\s*script\b|javascript\s*:|\bon(?:error|load|click|mouseover)\s*=/i.test(content)) {
    throw new ValidationError('留言内容包含不允许的可执行内容');
  }
  return content;
}

function chatIdentity(body) {
  if (body.anonymous !== undefined && typeof body.anonymous !== 'boolean') throw new ValidationError('anonymous 必须为布尔值');
  if (body.anonymous) return { anonymous: true };
  const field = value => {
    if (value === undefined || (typeof value === 'string' && !value.trim())) return '';
    const text = validateChatContent(value);
    if (text.length > 80 || /[\r\n]/.test(text)) throw new ValidationError('角色和世界须为不超过 80 个字符的单行文本');
    return text;
  };
  return { anonymous: false, persona: field(body.persona), world: field(body.world) };
}

function chatMuteUntil(value) {
  const duration = String(value || '').trim().toLowerCase();
  if (duration === 'permanent' || duration === 'forever' || duration === '永久') return '9999-12-31T23:59:59.999Z';
  const match = duration.match(/^(\d{1,7})(m|h|d|w)$/);
  if (!match) throw new ValidationError('禁言时间格式不合法，应为 30m、12h、7d、2w 或 permanent');
  const multipliers = { m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000, w: 7 * 24 * 60 * 60 * 1000 };
  const timestamp = Date.now() + Number(match[1]) * multipliers[match[2]];
  if (timestamp <= Date.now() || !Number.isFinite(new Date(timestamp).getTime())) throw new ValidationError('禁言时间必须大于 0');
  return new Date(timestamp).toISOString();
}

function decodePathPart(value) {
  try { return decodeURIComponent(value); }
  catch { const error = new Error('URL 中的条目 ID 不合法'); error.statusCode = 400; throw error; }
}

function send(req, res, status, value, headers = {}) {
  if (req.network.allowed && req.headers.origin) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.network.allowCookie) res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(status === 204 ? undefined : JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let stopped = false;
    req.on('data', chunk => {
      if (stopped) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        stopped = true;
        const error = new Error('请求体不能超过 128 KB');
        error.statusCode = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (stopped) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { const error = new Error('请求体不是合法 JSON'); error.statusCode = 400; reject(error); }
    });
    req.on('error', reject);
  });
}

function reporterHash(req) {
  const agent = String(req.headers['user-agent'] || 'unknown');
  return crypto.createHash('sha256').update(`${req.network.address}\n${agent}`).digest('hex');
}

function recordClientIp(req, user) {
  const { clientIp } = req.network;
  if (!clientIp) return;
  repository.touchUserIp(user.id, clientIp);
  user.last_ip = clientIp;
}

function publicSummary(item) {
  const { entry, reportCount, ...summary } = item;
  return summary;
}

function cookieValue(req, name) {
  if (!req.network.allowCookie) return '';
  const pair = String(req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`));
  try { return pair ? decodeURIComponent(pair.slice(name.length + 1)) : ''; }
  catch { return ''; }
}
function sessionCookie(req, token = '') {
  if (!req.network.allowCookie) return {};
  const secure = req.network.secure ? '; Secure' : '';
  const age = token ? Math.floor(SESSION_TTL_MS / 1000) : 0;
  return { 'Set-Cookie': `arcadia_admin=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${secure}` };
}
function authToken(req) {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : cookieValue(req, 'arcadia_admin');
}
function issueSession(user) {
  repository.touchChatActivity(user.id);
  const payload = Buffer.from(JSON.stringify({ userId: user.id, nonce: crypto.randomUUID(), expiry: Date.now() + SESSION_TTL_MS })).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function endSession(token) {
  const session = sessionForToken(token);
  if (session) repository.revokeSession(crypto.createHash('sha256').update(token).digest('hex'), session.expiry);
}
function sessionForToken(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  const [payload, signature] = parts;
  if (parts.length !== 2 || !payload || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!data.userId || !Number.isFinite(data.expiry) || data.expiry <= Date.now()) return null;
    if (repository.sessionRevoked(crypto.createHash('sha256').update(token).digest('hex'))) return null;
    return { userId: data.userId, expiry: data.expiry };
  } catch (_) { return null; }
}
function requireAdmin(req, res, recordIp = true) {
  if (!ADMIN_PASSWORD) { send(req, res, 503, { error: '服务端尚未设置 ADMIN_PASSWORD' }); return false; }
  const user = currentUser(req);
  if (!user || !isAdminUser(user)) { send(req, res, 401, { error: '需要管理员登录' }); return false; }
  const ban = banError(req, user);
  if (ban) { send(req, res, 403, ban); return false; }
  if (recordIp) recordClientIp(req, user);
  return user;
}
function currentUser(req) { const session = sessionForToken(authToken(req)); return session ? repository.getUser(session.userId) : null; }
function requireUser(req, res) { const user = currentUser(req); if (!user) { send(req, res, 401, { error: '需要登录' }); return null; } return user; }
function banError(req, user) {
  const { clientIp } = req.network;
  const ipUntil = clientIp && repository.getActiveIpBan(clientIp);
  const accountUntil = user ? repository.getActiveUserBan(user.id) : null;
  if (ipUntil) return { error: '当前 IP 已被封禁', method: 'ip', until: ipUntil };
  if (accountUntil) return { error: '账号已被封禁', method: 'account', until: accountUntil };
  return null;
}
function requireUserWithBan(req, res) {
  const user = requireUser(req, res);
  if (!user) return null;
  const ban = banError(req, user);
  if (ban) { send(req, res, 403, ban); return null; }
  recordClientIp(req, user);
  return user;
}
function isAdminUser(user) { return user?.role === 'admin'; }
function canManageRoles(admin) { return admin.id === primaryAdminId; }
function canManageAccount(admin, target) {
  return admin.id !== target.id && (canManageRoles(admin) || (target.id !== primaryAdminId && !isAdminUser(target)));
}
function protectedAdminIps(admin, users) {
  // A player's last IP may also be an administrator's address.
  const ips = new Set([bannableIp(admin.last_ip)]);
  if (!canManageRoles(admin)) {
    for (const user of users ?? repository.listUsers()) {
      if (!canManageAccount(admin, user)) ips.add(bannableIp(user.last_ip));
    }
  }
  return ips;
}
function sendFile(res, filename, contentType, render) {
  try {
    const file = render ? render(fs.readFileSync(filename, 'utf8')) : fs.readFileSync(filename);
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(file);
  }
  catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); }
}

const adminVersion = version.replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);
const adminFiles = new Map([
  ...['shell', 'overview', 'users', 'content', 'default-editor', 'chat', 'commission', 'titles'].map(name => [`${name}.js`, 'text/javascript; charset=utf-8']),
  ['admin.css', 'text/css; charset=utf-8'], ['icons.svg', 'image/svg+xml'],
  ['landscape.png', 'image/png'], ['crest.png', 'image/png'], ['portraits.png', 'image/png'],
]);

const accountProfile = user => ({ ...user, ...(isAdminUser(user) && canManageRoles(user) ? { canManageTitles: true } : {}), creator: repository.getCreator(user.id) });

function validateCustomTitle(body) {
  if (body?.remove === true && Object.keys(body).length === 1) return null;
  if (!body || typeof body.name !== 'string' || !titleQualities.includes(body.quality) ||
      Object.keys(body).some(key => key !== 'name' && key !== 'quality')) throw new ValidationError('请填写称号名称并选择品级');
  const name = body.name.trim().normalize('NFC');
  if (!name || [...name].length > 24 || /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069<>]/u.test(name) || /\{\{|\}\}/.test(name)) {
    throw new ValidationError('称号须为 1 至 24 个可显示字符，不允许控制字符或标记');
  }
  if (isSystemTitleName(name.normalize('NFKC'))) throw new ValidationError('不能使用系统称号名称');
  return { name, quality: body.quality };
}
const licenseRoutes = new Set(['/api/license-updates/check', '/api/license-updates/update', '/api/license-updates/restore']);
const redemptionRoutes = new Set(['/api/auth/redeem', '/api/auth/redeem/confirm', '/api/auth/refund']);
const playerRoutes = new Set(['/api/health', '/api/auth/login', '/api/auth/register', '/api/auth/me', '/api/auth/title',
  '/api/auth/points', ...redemptionRoutes, '/api/auth/logout', '/api/archive', '/api/quests/claim', ...licenseRoutes]);
async function handle(req, res, direct = false) {
  req.network = requestNetwork(req, { allowedOrigins, trustProxy: !direct && trustProxy });
  if (direct) req.network.allowCookie = false;
  if (!req.network.allowed) return send(req, res, 403, { error: '当前来源未获准访问' });
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); }
  catch { return send(req, res, 400, { error: '请求地址不合法' }); }
  if (direct && !playerRoutes.has(url.pathname)) return send(req, res, 404, { error: '接口不存在' });
  const parts = url.pathname.split('/').filter(Boolean);
  const requestId = crypto.randomBytes(6).toString('hex');
  try {
    if (req.method === 'OPTIONS') return send(req, res, 204, null);
    if (req.method === 'GET' && parts[0] === 'admin' && parts.length <= 2) {
      const name = parts[1] || 'index';
      if (['index', 'users', 'content', 'chat', 'commission', 'titles'].includes(name)) {
        res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
        return sendFile(res, path.join(ROOT, 'admin', 'console.html'), 'text/html; charset=utf-8',
          html => html.replaceAll('__ARCADIA_VERSION__', () => adminVersion));
      }
      if (adminFiles.has(name)) return sendFile(res, path.join(ROOT, 'admin', name), adminFiles.get(name));
    }
    if (req.method === 'POST' && (url.pathname === '/api/admin/login' || url.pathname === '/api/auth/login')) {
      const adminLogin = url.pathname === '/api/admin/login';
      const ipBan = banError(req); if (ipBan) return send(req, res, 403, ipBan);
      const body = await readBody(req);
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      const account = repository.findUser(username);
      if (!account || hashPassword(body.password) !== account.password_hash) return send(req, res, 401, { error: '账号或密码错误' });
      const accountBan = repository.getActiveUserBan(account.id); if (accountBan) return send(req, res, 403, { error: '账号已被封禁', until: accountBan });
      if (adminLogin && !isAdminUser(account)) return send(req, res, 403, { error: '该账号不是管理员' });
      const token = issueSession(account);
      recordClientIp(req, account);
      const user = repository.getUser(account.id);
      return send(req, res, 200, { ...(adminLogin ? { ok: true } : {}), token, user: adminLogin ? user : accountProfile(user) }, sessionCookie(req, token));
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/register') {
      const ipBan = banError(req); if (ipBan) return send(req, res, 403, ipBan);
      const body = await readBody(req); const username = typeof body.username === 'string' ? body.username.trim() : '';
      if (!/^[\w-]{3,32}$/.test(username) || typeof body.password !== 'string' || body.password.length < 8) throw new ValidationError('用户名需为 3-32 位字母、数字、下划线或短横线，密码至少 8 位');
      if (repository.findUser(username)) return send(req, res, 409, { error: '用户名已存在' });
      const now = new Date().toISOString(); const user = repository.createUser({ id: crypto.randomUUID(), username, passwordHash: hashPassword(body.password), role: 'user', createdAt: now, updatedAt: now });
      recordClientIp(req, user);
      return send(req, res, 201, { user });
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      const user = currentUser(req);
      const ban = user && banError(req, user); if (ban) return send(req, res, 403, ban);
      if (user) recordClientIp(req, user);
      return user ? send(req, res, 200, { user: accountProfile(user) }) : send(req, res, 401, { error: '未登录' });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/title') {
      const user = requireUserWithBan(req, res); if (!user) return;
      const body = await readBody(req);
      const byId = body?.titleId !== undefined;
      const value = byId ? body.titleId : body?.title;
      if (typeof value !== 'string' || !value.trim() || value.length > 100) throw new ValidationError('请选择称号');
      if (!repository.equipTitle(user.id, value.trim(), byId)) return send(req, res, 403, { error: '该称号尚未解锁或不可佩戴' });
      return send(req, res, 200, { user: accountProfile(repository.getUser(user.id)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/points') {
      const user = requireUserWithBan(req, res); if (!user) return;
      const points = (await readBody(req))?.points;
      if (!Number.isSafeInteger(points) || points < 0 || points > MAX_POINTS) {
        throw new ValidationError(`积分必须为 0 至 ${MAX_POINTS} 的整数`);
      }
      repository.setPoints(user.id, points);
      return send(req, res, 200, { user: accountProfile(repository.getUser(user.id)) });
    }
    if (req.method === 'POST' && redemptionRoutes.has(url.pathname)) {
      const user = requireUserWithBan(req, res); if (!user) return;
      const body = await readBody(req);
      if (typeof body?.operationId !== 'string' || !/^[a-f0-9]{32}$/i.test(body.operationId)) {
        throw new ValidationError('operationId 必须是 32 位十六进制字符串');
      }
      const operationId = body.operationId.toLowerCase();
      const redeem = url.pathname === '/api/auth/redeem';
      const confirm = url.pathname === '/api/auth/redeem/confirm';
      if (redeem) {
        if (Object.hasOwn(body, 'free')) throw new ValidationError('兑换不接受 free 字段，请传实际兑换价');
        if (body.confirmDelivery !== undefined && typeof body.confirmDelivery !== 'boolean') {
          throw new ValidationError('confirmDelivery 必须是布尔值');
        }
        if (!Number.isSafeInteger(body.price) || body.price < 0) throw new ValidationError('price 必须为非负整数');
        if (body.defaultItemId !== undefined && body.offerId !== undefined) {
          throw new ValidationError('defaultItemId 和 offerId 只能传一个');
        }
        for (const key of ['defaultItemId', 'offerId']) {
          if (body[key] !== undefined && (typeof body[key] !== 'string' || !/^[\w.-]{1,96}$/.test(body[key]))) {
            throw new ValidationError(`${key} 必须是 1 至 96 位字母、数字、点、下划线或短横线`);
          }
        }
      }
      let label = '';
      if (redeem && body.label !== undefined) {
        if (typeof body.label !== 'string' || [...body.label].length > 80 || /[\u0000-\u001f<>]|\{\{|\}\}/u.test(body.label)) {
          throw new ValidationError('label 必须是不超过 80 个字符的纯文本');
        }
        label = body.label;
      }
      const result = redeem ? repository.redeemPoints(user.id, operationId, body.price, label, body)
        : confirm ? repository.confirmRedemption(user.id, operationId) : repository.refundPoints(user.id, operationId);
      if (result.kind === 'missing') return send(req, res, 404, { error: '找不到本人的兑换记录' });
      if (result.kind === 'conflict') return send(req, res, 409, { error: '操作编号对应的兑换来源或价格不一致' });
      if (result.kind === 'priceMismatch') return send(req, res, 409, { error: '找不到主线道具或本人的兑换权，或兑换价不一致，请同步后重试' });
      if (result.kind === 'refunded') return send(req, res, 409, { error: '兑换已退款，不能确认交付', code: 'redemption_refunded' });
      if (result.kind === 'confirmed') return send(req, res, 409, { error: '兑换已确认交付，不能退款' });
      if (result.kind === 'payoutUnavailable') return send(req, res, 409, { error: '作者暂时无法收取收益，兑换仍待确认', code: 'payout_unavailable' });
      if (result.kind === 'insufficient') return send(req, res, 402, { error: '积分不足' });
      return send(req, res, 200, result);
    }
    if (req.method === 'POST' && licenseRoutes.has(url.pathname)) {
      const user = requireUserWithBan(req, res); if (!user) return;
      const body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('请求体必须是对象');
      if (parts[2] === 'check') return send(req, res, 200, repository.licenseUpdates.check(user.id, body));
      const { id, ...expected } = body;
      const result = repository.licenseUpdates[parts[2]](user.id, id, expected);
      if (result.kind === 'missing') return send(req, res, 404, { error: '未找到当前账号的兑换权' });
      if (result.kind === 'conflict') return send(req, res, 409, { error: '兑换权或原作已变化，请刷新后重新核对' });
      if (result.kind === 'unavailable') return send(req, res, 409, { error: '原作暂未公开，仍保留已收录版本' });
      if (result.kind === 'invalid') return send(req, res, 409, { error: '原作与收录版本不兼容，已保留原版本' });
      return send(req, res, 200, result);
    }
    if (url.pathname === '/api/archive' && (req.method === 'GET' || req.method === 'POST')) {
      const user = requireUserWithBan(req, res); if (!user) return;
      if (req.method === 'GET') {
        const kind = url.searchParams.get('kind');
        if (!['private', 'draft', 'favorite', 'license', 'ledger'].includes(kind)) {
          throw new ValidationError('kind 必须是 private、draft、favorite、license 或 ledger');
        }
        const offset = archivePageValue(url.searchParams, 'offset', 0, 0, 1_000_000_000);
        const limit = archivePageValue(url.searchParams, 'limit', 50, 1, 100);
        const page = kind === 'ledger'
          ? repository.pagePointLedger(user.id, offset, limit)
          : repository.pageArchive(user.id, kind, offset, limit);
        return send(req, res, 200, page);
      }
      const body = await readBody(req);
      const command = validateArchiveRequest(body, user.username, body?.kind === 'private' ? repository.getWorkshopVocabulary() : undefined);
      const result = command.remove
        ? repository.removeArchiveItem(user.id, command)
        : repository.saveArchiveItem(user.id, command);
      if (result.kind === 'missingOffer') return send(req, res, 404, { error: '作品不存在或已下架，不能收藏' });
      if (result.kind === 'missing') return send(req, res, 404, { error: '归档条目不存在' });
      if (result.kind === 'conflict') return send(req, res, 409, { error: '归档修订号冲突，请刷新后重试' });
      return send(req, res, 200, command.remove ? { ok: true } : { item: result.item });
    }
    if (req.method === 'POST' && url.pathname === '/api/quests/claim') {
      const user = requireUserWithBan(req, res); if (!user) return;
      const { questId, reward, title, rank, completion } = validateQuestClaim(await readBody(req));
      const result = repository.claimQuest(user.id, questId, reward, title, rank, completion);
      if (result.kind === 'overflow') return send(req, res, 409, { error: '奖励超过积分余额上限，未领取',
        ...(result.rewardPending ? { rewardPending: true, quest: result.quest, creator: repository.getCreator(user.id) } : {}) });
      return send(req, res, 200, { ...result, creator: repository.getCreator(user.id) });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      endSession(authToken(req));
      return send(req, res, 200, { ok: true }, sessionCookie(req));
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/logout') {
      endSession(cookieValue(req, 'arcadia_admin'));
      return send(req, res, 200, { ok: true }, sessionCookie(req));
    }
    if (req.method === 'GET' && url.pathname === '/api/workshop/vocabulary') {
      return send(req, res, 200, repository.getWorkshopVocabulary());
    }
    if (req.method === 'GET' && url.pathname === '/api/workshop') {
      const user = requireUserWithBan(req, res); if (!user) return;
      return send(req, res, 200, worldbookPage(url.searchParams, 'workshop', user.id));
    }
    if (url.pathname.startsWith('/api/admin/')) {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      if (parts[2] === 'titles') {
        if (!canManageRoles(admin)) return send(req, res, 403, { error: '只有主账号可以管理定制称号' });
        if (req.method === 'GET' && parts.length === 3) {
          const query = (url.searchParams.get('q') || '').trim().slice(0, 100);
          return send(req, res, 200, { users: repository.searchCustomTitleUsers(query), qualities: titleQualities });
        }
        if (req.method === 'POST' && parts.length === 4) {
          const id = decodePathPart(parts[3]);
          const title = validateCustomTitle(await readBody(req));
          if (!repository.saveCustomTitle(id, title)) return send(req, res, 404, { error: '用户不存在' });
          return send(req, res, 200, { customTitle: repository.getCustomTitle(id) });
        }
      }
      if (url.pathname === '/api/admin/workshop/commission') {
        if (req.method === 'GET') return send(req, res, 200, repository.readWorkshopCommission());
        if (req.method === 'POST') {
          const body = await readBody(req);
          const settings = {};
          for (const key of ['collectionPercent', 'firstRedemptionPercent', 'repeatRedemptionPercent']) {
            const value = body?.[key];
            if (!Number.isInteger(value) || value < 0 || value > 100) {
              throw new ValidationError(`${key} 必须是 0 至 100 的整数`);
            }
            settings[key] = value;
          }
          return send(req, res, 200, repository.setWorkshopCommission(settings));
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/workshop/vocabulary') {
        const result = repository.appendWorkshopVocabulary(admin.id, await readBody(req));
        if (result.kind === 'forbidden') return send(req, res, 403, { error: '仅管理员可追加词库' });
        if (result.kind === 'conflict') return send(req, res, 409, { error: '词库版本已变化，请刷新后重试' });
        return send(req, res, 200, result);
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/overview') {
        const days = url.searchParams.get('days') === '30' ? 30 : 7;
        return send(req, res, 200, repository.adminOverview(days));
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/chat/config') {
        return send(req, res, 200, repository.getAdminChatConfig());
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/chat/config') {
        return send(req, res, 200, { cleanup: repository.saveChatCleanupConfig(await readBody(req)) });
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/chat/announcement') {
        return send(req, res, 200, repository.setChatAnnouncement(await readBody(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/chat/cleanup/preview') {
        return send(req, res, 200, repository.previewChatCleanup(admin.id));
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/chat/cleanup') {
        const { previewToken } = await readBody(req) || {};
        const result = repository.runChatCleanup(admin.id, previewToken);
        if (!result) return send(req, res, 409, { error: '清理预览已过期或记录已变化，请重新预览' });
        return send(req, res, 200, { result });
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/chat/messages') {
        const status = ['all', 'published', 'hidden'].includes(url.searchParams.get('status')) ? url.searchParams.get('status') : 'all';
        const query = (url.searchParams.get('q') || '').trim().slice(0, 100);
        const filter = { query, status, limit: parseInteger(url.searchParams.get('limit'), 50, 1, 200), offset: parseInteger(url.searchParams.get('offset'), 0, 0, 10000000) };
        return send(req, res, 200, { messages: repository.listAdminChatMessages(filter), total: repository.countAdminChatMessages(filter) });
      }
      if (parts.length === 5 && parts[2] === 'chat' && parts[3] === 'messages') {
        const id = decodePathPart(parts[4]);
        if (req.method === 'DELETE') {
          const ok = repository.deleteChatMessage(id);
          return send(req, res, ok ? 200 : 404, ok ? { ok } : { error: '留言不存在' });
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          if (!['published', 'hidden'].includes(body.status)) throw new ValidationError('留言状态不合法');
          const ok = repository.setChatMessageStatus(id, body.status);
          return send(req, res, ok ? 200 : 404, ok ? { ok } : { error: '留言不存在' });
        }
      }
      if (req.method === 'POST' && parts.length === 6 && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'chat' && parts[3] === 'users' && parts[5] === 'mute') {
        const target = repository.getUser(decodePathPart(parts[4]));
        if (!target) return send(req, res, 404, { error: '用户不存在' });
        const body = await readBody(req);
        if (!['mute', 'unmute'].includes(body.action)) throw new ValidationError('禁言操作必须是 mute 或 unmute');
        if (body.action === 'unmute') return send(req, res, 200, { user: repository.clearChatMute(target.id), action: 'unmute' });
        if (target.role === 'admin') return send(req, res, 403, { error: '不能禁言管理员账号' });
        const until = chatMuteUntil(body.duration);
        return send(req, res, 200, { user: repository.setChatMute(target.id, until, String(body.reason || '').slice(0, 200)), action: 'mute', until });
      }
      if (req.method === 'GET' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'items') {
        const item = repository.adminGet(parts[3]);
        return item ? send(req, res, 200, { item }) : send(req, res, 404, { error: '条目不存在' });
      }
      if (req.method === 'GET' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'worldbook' && parts[4] === 'reactions') {
        const reactions = repository.listWorldbookReactions(decodePathPart(parts[3]));
        return send(req, res, 200, { reactions });
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/items') {
        const filter = { query: (url.searchParams.get('q') || '').trim().slice(0, 100), status: url.searchParams.get('status') || '', limit: parseInteger(url.searchParams.get('limit'), 100, 1, 200), offset: parseInteger(url.searchParams.get('offset'), 0, 0, 1_000_000) };
        return send(req, res, 200, { total: repository.adminCount(filter), items: repository.adminList(filter) });
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/users') {
        const accounts = repository.listUsers();
        const protectedIps = protectedAdminIps(admin, accounts);
        const users = accounts.map(user => {
          const ip = bannableIp(user.last_ip);
          const account_bannable = canManageAccount(admin, user);
          const ip_bannable = Boolean(account_bannable && ip && !protectedIps.has(ip));
          return { ...user, last_ip: ip, account_bannable, ip_bannable, ...(!ip ? { ip_banned: false, ip_ban_until: null } : {}) };
        });
        return send(req, res, 200, { users, ipStatus: req.network.ipStatus, canManageRoles: canManageRoles(admin) });
      }
      const userAction = parts.length === 5 && parts[2] === 'users' ? parts[4] : '';
      if (req.method === 'GET' && userAction === 'titles') {
        const id = decodePathPart(parts[3]);
        if (!repository.getUser(id)) return send(req, res, 404, { error: '用户不存在' });
        const { titleDetails, titles } = repository.getCreator(id);
        return send(req, res, 200, { titleDetails, titles: titles.filter(title => title.unlocked) });
      }
      if (req.method === 'POST' && (userAction === 'role' || userAction === 'ban' || url.pathname === '/api/admin/ip-bans')) {
        const body = await readBody(req);
        // Roles and bans can change while the request body is in flight. Read the target after it too.
        if (!requireAdmin(req, res, false)) return;
        if (userAction === 'role') {
          if (!canManageRoles(admin)) return send(req, res, 403, { error: '只有主账号可以任免管理员' });
          if (!['user', 'admin'].includes(body?.role)) throw new ValidationError('role 不合法');
          const id = decodePathPart(parts[3]);
          if (id === admin.id && body.role !== 'admin') return send(req, res, 403, { error: '不能降级自己的管理员权限' });
          const user = repository.setUserRole(id, body.role);
          return user ? send(req, res, 200, { user }) : send(req, res, 404, { error: '用户不存在' });
        }
        if (url.pathname === '/api/admin/ip-bans') {
          const ip = bannableIp(body?.ip);
          if (!ip) throw new ValidationError('IP 地址不合法或为回环地址');
          if (protectedAdminIps(admin).has(ip)) return send(req, res, 403, { error: '不能封禁受保护的管理员 IP' });
          const until = banUntil(body.duration);
          repository.setIpBan(ip, until, String(body.reason || '').slice(0, 200));
          return send(req, res, 200, { ip, until });
        }
        const id = decodePathPart(parts[3]);
        const target = repository.getUser(id);
        if (!target) return send(req, res, 404, { error: '用户不存在' });
        if (!canManageAccount(admin, target)) return send(req, res, 403, { error: id === admin.id ? '不能封禁自己' : '只有主账号可以管理其他管理员的封禁' });
        if (!['ban', 'unban'].includes(body?.action)) throw new ValidationError('封禁操作必须是 ban 或 unban');
        if (!['account', 'ip'].includes(body.method)) throw new ValidationError('封禁方式必须是 account 或 ip');
        const method = body.method;
        const ip = bannableIp(target.last_ip);
        if (method === 'ip') {
          if (!ip) return send(req, res, 400, { error: '该用户还没有可封禁的连接 IP' });
          if (protectedAdminIps(admin).has(ip)) return send(req, res, 403, { error: '不能封禁受保护的管理员 IP' });
          if (body.ip !== undefined && bannableIp(body.ip) !== ip) return send(req, res, 400, { error: 'IP 与用户最近连接地址不符' });
        }
        if (body.action === 'unban') {
          if (method === 'ip') repository.clearIpBan(ip);
          else repository.clearUserBan(id);
          return send(req, res, 200, { user: repository.getUser(id), method, action: 'unban' });
        }
        const until = banUntil(body.duration);
        if (method === 'ip') repository.setIpBan(ip, until, String(body.reason || '').slice(0, 200));
        else repository.setUserBan(id, until, 'account');
        return send(req, res, 200, { user: repository.getUser(id), method, until });
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/worldbook') {
        const requestedModule = url.searchParams.get('module');
        const module = requestedModule === 'workshop' || isWorkshopQueue(requestedModule) ? requestedModule : 'worldbook';
        return send(req, res, 200, { items: repository.listWorldbookEntries({ module, worldbookName: url.searchParams.get('worldbook') || '' }) });
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/worldbook') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('请求体必须是对象');
        const requestedModule = body.module;
        const module = requestedModule === 'workshop' || isWorkshopQueue(requestedModule) ? 'workshop' : 'worldbook';
        const now = new Date().toISOString();
        const existing = body.id ? repository.getWorldbookEntry(String(body.id)) : null;
        if (body.id && !existing) return send(req, res, 404, { error: '条目已不存在，请刷新' });
        if (existing && body.ifUpdatedAt !== undefined && existing.updatedAt !== body.ifUpdatedAt) {
          return send(req, res, 409, { error: '条目已被更新，请保留当前修改并刷新核对' });
        }
        if ((existing && existing.module !== module) || (!existing && isWorkshopQueue(requestedModule))) {
          return send(req, res, 409, { error: '请通过分区操作调整所属区域' });
        }
        const name = String(body.name || '').trim();
        if (!name || name.length > 200) throw new ValidationError('条目名称需为 1 至 200 个字符');
        if (!CATEGORIES.includes(body.category || '商品')) throw new ValidationError('category 不是允许的分类');
        const sameName = repository.findWorldbookByName(module, name);
        if (sameName && sameName.id !== body.id) return send(req, res, 409, { error: '已有同名条目，请更换名称' });
        const entry = { id: existing?.id || crypto.randomUUID(), module, name,
          worldbookName: String(body.worldbookName || ''), uid: String(body.uid || existing?.uid || crypto.randomUUID()),
          content: module === 'workshop' ? body.content ?? '' : String(body.content || '').slice(0, 20000),
          category: body.category || '商品',
          strategyJson: JSON.stringify(body.strategy || {}), positionJson: JSON.stringify(body.position || {}),
          enabled: body.enabled === false ? 0 : 1, authorId: existing ? existing.authorId : admin.id,
          createdAt: existing?.createdAt || now, updatedAt: entryTimestamp(existing?.updatedAt) };
        let item = repository.saveAdminEntry(entry);
        if (!item) return send(req, res, 409, { error: '该世界书中已存在此 UID' });
        if (item && (body.downloadCount !== undefined || body.likeCount !== undefined || body.reportCount !== undefined)) {
          item = repository.updateWorldbookStats(item.id, { downloadCount: nonNegativeInteger(body.downloadCount, item.downloadCount), likeCount: nonNegativeInteger(body.likeCount, item.likeCount), reportCount: nonNegativeInteger(body.reportCount, item.reportCount) });
        }
        return send(req, res, 200, { item });
      }
      if (req.method === 'DELETE' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'worldbook') {
        const id = decodePathPart(parts[3]);
        return repository.deleteWorldbookEntry(id)
          ? send(req, res, 200, { ok: true })
          : send(req, res, 404, { error: '条目不存在，可能已经被删除' });
      }
      if (req.method === 'POST' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'worldbook' && parts[4] === 'transfer') {
        const body = await readBody(req);
        const result = repository.transferWorldbookEntry(decodePathPart(parts[3]), body.targetModule);
        if (result.kind === 'missing') return send(req, res, 404, { error: '条目不存在' });
        if (result.kind === 'conflict') return send(req, res, 409, { error: '目标区域存在其他上传者的同名条目，无法转移' });
        if (result.kind === 'invalid') return send(req, res, 400, { error: '目标区域不合法' });
        return send(req, res, 200, { item: result.item });
      }
      if (req.method === 'POST' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'items') {
        const id = parts[3];
        if (parts[4] === 'delete') return send(req, res, 200, { ok: repository.delete(id) });
        if (parts[4] === 'status') {
          const body = await readBody(req); if (!['published', 'hidden'].includes(body.status)) throw new ValidationError('status 不合法');
          const item = repository.setStatus(id, body.status); return item ? send(req, res, 200, { item }) : send(req, res, 404, { error: '条目不存在' });
        }
      }
      return send(req, res, 404, { error: '管理员接口不存在' });
    }
    if (url.pathname === '/api/resident-entries' && (req.method === 'GET' || req.method === 'POST')) {
      const user = requireUserWithBan(req, res); if (!user) return;
      if (req.method === 'GET') return send(req, res, 200, repository.getResidentEntries());
      if (!isAdminUser(user)) return send(req, res, 403, { error: '仅管理员可编辑常驻条目' });
      const result = repository.saveResidentEntry(user.id, await readBody(req), req.network.clientIp);
      if (result.kind === 'forbidden') return send(req, res, 403, { error: '当前账号或 IP 无权编辑常驻条目' });
      if (result.kind === 'duplicate') return send(req, res, 409, { error: '已有同名常驻条目，请更换名称' });
      if (result.kind === 'conflict') return send(req, res, 409, { error: '常驻条目修订号不一致，请刷新后重试' });
      if (result.kind === 'full') return send(req, res, 409, { error: '常驻条目最多 64 条' });
      return send(req, res, 200, result);
    }
    if (url.pathname === '/api/default-items' && (req.method === 'GET' || req.method === 'POST')) {
      const user = requireUserWithBan(req, res); if (!user) return;
      if (req.method === 'GET') {
        const offset = parseInteger(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
        const locate = url.searchParams.get('locate');
        if (locate !== null && !/^[\w.-]{1,96}$/.test(locate)) throw new ValidationError('主线道具 ID 不合法');
        return send(req, res, 200, repository.pageDefaultItems(offset, locate));
      }
      if (!isAdminUser(user)) return send(req, res, 403, { error: '仅管理员可发布主线道具' });
      const result = repository.publishDefaultItem(user.id, await readBody(req));
      if (result.kind === 'forbidden') return send(req, res, 403, { error: '仅管理员可发布主线道具' });
      if (result.kind === 'duplicate') return send(req, res, 409, { error: '主线道具已有同名商品，请更换名称' });
      if (result.kind === 'conflict') return send(req, res, 409, { error: '主线道具修订号不一致，请刷新后重试' });
      return send(req, res, 200, result);
    }
    if (parts[0] === 'api' && parts[1] === 'worldbook') {
      const user = requireUserWithBan(req, res); if (!user) return;
      const module = parts[2] === 'workshop' ? 'workshop' : 'worldbook';
      if (req.method === 'GET') {
        return send(req, res, 200, worldbookPage(url.searchParams, module, user.id));
      }
      if (req.method === 'POST' && module === 'workshop' && parts.length === 5) {
        const id = decodePathPart(parts[3]);
        if (parts[4] === 'collect') {
          const body = await readBody(req);
          if (typeof body?.free !== 'boolean' || !Number.isSafeInteger(body.expectedPrice) || body.expectedPrice < 0 ||
              typeof body.ifUpdatedAt !== 'string' || !body.ifUpdatedAt) {
            throw new ValidationError('收录需要布尔值 free、非负整数 expectedPrice 和版本 ifUpdatedAt');
          }
          const result = repository.collectWorkshopEntry(id, user.id, body);
          if (result.kind === 'missing') return send(req, res, 404, { error: '创意工坊条目不存在或未发布' });
          if (result.kind === 'invalid') return send(req, res, 400, { error: '只能收录含有效积分价格的单个 v2 商品' });
          if (result.kind === 'conflict') return send(req, res, 409, { error: '商品价格或版本已变更，请刷新后重试' });
          if (result.kind === 'payoutUnavailable') return send(req, res, 409, { error: '作者余额无法容纳本次收录收益，未扣款或收录', code: 'payout_unavailable' });
          if (result.kind === 'insufficient') return send(req, res, 402, { error: '积分不足' });
          return send(req, res, 200, result);
        }
        if (parts[4] === 'download') {
          const item = repository.incrementWorldbookDownload(id, user.id);
          return item ? send(req, res, 200, { item }) : send(req, res, 404, { error: '创意工坊条目不存在' });
        }
        if (!['like', 'dislike', 'report'].includes(parts[4])) return send(req, res, 404, { error: '工坊接口不存在' });
        const result = repository.reactWorldbook(id, user.id, parts[4]);
        if (result.kind === 'missing') return send(req, res, 404, { error: '创意工坊条目不存在' });
        if (result.kind === 'duplicate') return send(req, res, 409, { error: '你已经举报过这个条目' });
        return send(req, res, 200, { item: result.item });
      }
      if (module === 'worldbook' && !isAdminUser(user)) return send(req, res, 403, { error: '世界书本体仅管理员可修改' });
      if (req.method === 'POST' && (module === 'worldbook' || parts.length === 3)) {
        const body = await readBody(req); const now = new Date().toISOString();
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('请求体必须是对象');
        if (!CATEGORIES.includes(body.category || '商品')) throw new ValidationError('category 不是允许的分类');
        if (module === 'workshop') return saveWorkshop(req, res, body, user.id);
        if (body.id && repository.getWorldbookEntry(String(body.id))?.module === 'workshop') {
          return send(req, res, 409, { error: '条目不属于世界书本体' });
        }
        const sameName = repository.findWorldbookByName(module, String(body.name || '').trim());
        if (sameName && sameName.id !== body.id && sameName.authorId !== user.id) return send(req, res, 409, { error: `条目名称“${body.name}”已存在，上传者不同，不允许覆盖` });
        const entryId = sameName && sameName.id !== body.id && sameName.authorId === user.id ? sameName.id : (body.id || crypto.randomUUID());
        const entry = repository.upsertWorldbookEntry({ id: entryId, module, worldbookName: String(body.worldbookName || ''),
          uid: String(body.uid || sameName?.uid || crypto.randomUUID()), name: String(body.name || '').slice(0, 200),
          content: String(body.content || '').slice(0, 20000), category: body.category || '商品',
          strategyJson: JSON.stringify(body.strategy || {}), positionJson: JSON.stringify(body.position || {}),
          enabled: body.enabled === false ? 0 : 1, authorId: user.id, createdAt: body.createdAt || sameName?.createdAt || now, updatedAt: now });
        return send(req, res, 201, { item: entry });
      }
      if (req.method === 'DELETE' && parts.length === 4) {
        const id = decodePathPart(parts[3]);
        const existing = repository.getWorldbookEntry(id);
        if (!existing || existing.module !== module) return send(req, res, 404, { error: '条目不存在' });
        if (module === 'workshop' && existing.authorId !== user.id) return send(req, res, 403, { error: '只能删除自己上传的创意工坊条目' });
        return send(req, res, 200, { ok: repository.deleteWorldbookEntry(id, module, module === 'workshop' ? user.id : null) });
      }
    }
    if (url.pathname.startsWith('/api/chat')) {
      const user = requireUserWithBan(req, res); if (!user) return;
      if (req.method === 'POST' && url.pathname === '/api/chat/activity') {
        repository.touchChatActivity(user.id);
        return send(req, res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/chat/messages') {
        const since = String(url.searchParams.get('since') || '').slice(0, 40);
        const sinceId = String(url.searchParams.get('sinceId') || '').slice(0, 80);
        const before = String(url.searchParams.get('before') || '').slice(0, 40);
        const beforeId = String(url.searchParams.get('beforeId') || '').slice(0, 80);
        const limit = archivePageValue(url.searchParams, 'limit', 50, 1, 200);
        if ((since && before) || (sinceId && !since) || (beforeId && !before)) throw new ValidationError('留言分页参数冲突');
        const page = repository.pageChatMessages({ since, sinceId, before, beforeId, limit });
        const digest = crypto.createHash('sha256').update(JSON.stringify(page)).digest('base64url');
        const unchanged = url.searchParams.get('snapshot') === digest;
        return send(req, res, 200, { chatIdentity: true, creator: repository.getCreator(user.id),
          ...(unchanged ? { unchanged: true } : page), snapshot: digest,
          announcement: repository.getChatAnnouncement(), mutedUntil: repository.getChatMutedUntil(user.id),
          cooldownUntil: isAdminUser(user) ? null : repository.getChatCooldown(user.id), role: user.role, serverTime: new Date().toISOString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/chat/messages') {
        const body = await readBody(req);
        const now = new Date().toISOString();
        const content = validateChatContent(body?.content);
        const result = repository.sendChatMessage({ id: crypto.randomUUID(), userId: user.id, content,
          ...chatIdentity(body), createdAt: now, updatedAt: now });
        if (result.kind === 'muted') return send(req, res, 403, { error: '你已被禁言', until: result.until });
        if (result.kind === 'cooldown') return send(req, res, 429, { error: '发言冷却中', until: result.until }, { 'Retry-After': '10' });
        return send(req, res, 201, { message: result.message, creator: repository.getCreator(user.id),
          cooldownUntil: isAdminUser(user) ? null : repository.getChatCooldown(user.id), serverTime: new Date().toISOString() });
      }
      if (req.method === 'POST' && parts.length === 5 && parts[0] === 'api' && parts[1] === 'chat' && parts[2] === 'messages' && (parts[4] === 'like' || parts[4] === 'dislike')) {
        const result = repository.reactChatMessage(decodePathPart(parts[3]), user.id, parts[4]);
        if (result.kind === 'missing') return send(req, res, 404, { error: '留言不存在或已隐藏' });
        if (result.kind === 'duplicate') return send(req, res, 409, { error: '你已经对这条留言操作过了' });
        repository.touchChatActivity(user.id);
        return send(req, res, 200, { message: result.message, hidden: result.hidden });
      }
      return send(req, res, 404, { error: '聊天接口不存在' });
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return send(req, res, 200, { ok: true, service: 'arcadia-item-workshop-v2', version });
    }
    if (req.method === 'GET' && url.pathname === '/api/items') {
      const category = url.searchParams.get('category') || '';
      if (category && !CATEGORIES.includes(category)) throw new ValidationError('category 不是允许的分类');
      const query = (url.searchParams.get('q') || '').trim().slice(0, 100);
      const limit = parseInteger(url.searchParams.get('limit'), 30, 1, 100);
      const offset = parseInteger(url.searchParams.get('offset'), 0, 0, 1_000_000);
      const filter = { category, query, limit, offset };
      return send(req, res, 200, { total: repository.count(filter), items: repository.list(filter).map(publicSummary) });
    }
    if (req.method === 'GET' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'items') {
      const item = repository.get(parts[2]);
      return item ? send(req, res, 200, { item }) : send(req, res, 404, { error: '条目不存在' });
    }
    if (req.method === 'POST' && url.pathname === '/api/items') {
      const value = validateItem(await readBody(req));
      const now = new Date().toISOString();
      const item = repository.create({
        id: crypto.randomUUID(), name: value.name, category: value.category,
        formatVersion: value.version, author: value.author,
        tagsJson: JSON.stringify(value.tags), entryJson: JSON.stringify(value.entry),
        itemOrder: value.order, createdAt: now, updatedAt: now,
      });
      return send(req, res, 201, { item });
    }
    if (req.method === 'POST' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'items' && parts[3] === 'report') {
      const { reason } = validateReport(await readBody(req));
      const result = repository.report(parts[2], reporterHash(req), reason, new Date().toISOString());
      if (result.kind === 'missing') return send(req, res, 404, { error: '条目不存在' });
      if (result.kind === 'duplicate') return send(req, res, 409, { error: '你已经举报过这个条目' });
      return send(req, res, 200, { reportCount: result.reportCount, hidden: result.hidden });
    }
    return send(req, res, 404, { error: '接口不存在' });
  } catch (error) {
    console.error(`[${requestId}] ${req.method} ${url.pathname}`, error);
    const status = error.statusCode || 500;
    return send(req, res, status, {
      error: error.statusCode ? error.message : '服务器内部错误',
      requestId,
      ...(DEBUG_ERRORS ? { detail: String(error?.message || error), stack: String(error?.stack || '').split('\n').slice(0, 5).join('\n') } : {}),
    });
  }
}

const server = http.createServer(handle);
const listeners = [server];
const { DIRECT_HOST, DIRECT_TLS_CERT, DIRECT_TLS_KEY } = process.env;
// Bind a separate interface, never a wildcard listener, and never substitute HTTP for TLS.
if (DIRECT_HOST || DIRECT_TLS_CERT || DIRECT_TLS_KEY) {
  if (!isIPv4(DIRECT_HOST || '') || DIRECT_HOST === '0.0.0.0' || DIRECT_HOST === HOST ||
      !DIRECT_TLS_CERT || !DIRECT_TLS_KEY || HOST !== '127.0.0.1') {
    throw Error('直连需要独立的 IPv4 绑定地址和完整的 TLS 证书配置，管理入口须绑定 127.0.0.1');
  }
  const direct = https.createServer({cert:fs.readFileSync(DIRECT_TLS_CERT), key:fs.readFileSync(DIRECT_TLS_KEY)},
    (req, res) => handle(req, res, true));
  listeners.push(direct);
  direct.listen(PORT, DIRECT_HOST, () => console.log('Arcadia player HTTPS enabled'));
}
async function shutdown() {
  clearInterval(chatCleanupTimer);
  await Promise.all(listeners.map(listener => new Promise(resolve => listener.close(resolve))));
  repository.close();
  process.exit(0);
}
function maybeDailyChatCleanup() {
  try {
    const result = repository.cleanupIfDue();
    if (result) console.log('Daily chat cleanup: %d published messages removed', result.deleted);
  } catch (error) { console.error('Daily chat cleanup failed:', error.message); }
}
const chatCleanupTimer = setInterval(maybeDailyChatCleanup, 60_000);
chatCleanupTimer.unref();
maybeDailyChatCleanup();
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
server.listen(PORT, HOST, () => console.log(`ArcadiaItemWorkshop API: http://${HOST}:${PORT}`));

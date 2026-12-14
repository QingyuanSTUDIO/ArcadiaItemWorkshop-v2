export const $ = id => document.getElementById(id);
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
export const icon = name => `<svg class="ico" aria-hidden="true"><use href="/admin/icons.svg#${name}"></use></svg>`;
export const avatar = username => {
  let hash = 0;
  for (const c of username) hash = (31 * hash + c.charCodeAt(0)) >>> 0;
  return `<span class="avatar face${hash % 12}" aria-hidden="true"></span>`;
};
export const badge = (text, kind = '') => `<span class="badge ${kind}">${esc(text)}</span>`;
export const titleLabel = ({name, quality}) => `<span class="title-label" data-quality="${esc(quality)}"><b>${esc(name)}</b><span class="title-grade">${esc(quality)}</span></span>`;
export const empty = text => `<div class="empty">${icon('Inbox')}${esc(text)}</div>`;
export const durationOptions = '<option value="30m">30 分钟</option><option value="12h">12 小时</option><option value="1d" selected>1 天</option><option value="7d">7 天</option><option value="30d">30 天</option><option value="permanent">永久</option>';
export function date(value) {
  if (!value) return '暂无记录';
  if (String(value).startsWith('9999-')) return '永久';
  const d = new Date(value);
  if (Number.isNaN(+d)) return '未知';
  return d.toLocaleString('zh-CN', {year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false});
}
export function problem(error) {
  $('error').textContent = error?.message || '';
  $('error').hidden = !error;
}
let timer;
export function notify(message) {
  clearTimeout(timer);
  $('notice').textContent = message;
  $('notice').hidden = false;
  timer = setTimeout(() => { $('notice').hidden = true; }, 3200);
}
export function confirmAction(title, description, command, danger = true) {
  const dlg = $('confirmDialog');
  $('confirmHeading').textContent = title;
  $('confirmText').textContent = description;
  $('yes').textContent = command;
  $('yes').className = danger ? 'destructive' : 'primary';
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise(resolve => { dlg.onclose = () => resolve(dlg.returnValue === 'yes'); });
}
export async function api(path, data, method = data === undefined ? 'GET' : 'POST') {
  const res = await fetch('/api/' + path, { method, mode:'same-origin', credentials:'same-origin', cache:'no-store', redirect:'error',
    headers: data === undefined ? {} : {'Content-Type':'application/json'}, body: JSON.stringify(data) });
  const result = await res.json().catch(() => null);
  if (res.status === 401 && $('app').hidden === false) {
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    showLogin('登录已过期，请重新登录');
  }
  if (!res.ok || !result) throw Object.assign(Error(result?.error || `请求失败 (${res.status})`), {status:res.status});
  return result;
}
export function pager(offset, size, total) {
  return `<div class="pager"><span>共 ${total} 条</span><div class="spacer"></div>
    <button type="button" class="icon" id="prev" aria-label="上一页" title="上一页" ${offset === 0 ? 'disabled':''}>${icon('ChevronLeft')}</button>
    <span id="page">${Math.floor(offset / size) + 1} / ${Math.max(1, Math.ceil(total / size))}</span>
    <button type="button" class="icon" id="next" aria-label="下一页" title="下一页" ${offset + size >= total ? 'disabled':''}>${icon('ChevronRight')}</button></div>`;
}
export async function busy(button, fn, errorBox) {
  if (button.disabled) return;
  button.disabled = true;
  if (errorBox) errorBox.textContent = '';
  problem(null);
  try { await fn(); }
  catch (e) { if (errorBox?.isConnected) errorBox.textContent = e.message; else problem(e); }
  finally { button.disabled = false; }
}

const routes = {
  overview:['管理总览','总览','LayoutDashboard'], users:['用户管理','用户','Users'],
  titles:['称号管理','称号','ScrollText'],
  content:['内容管理','内容','BookOpen'], vocabulary:['分类词库','词库','Tags','/admin/content?module=vocabulary'],
  chat:['聊天管理','聊天','MessagesSquare'],
  commission:['工坊收益','收益','SlidersHorizontal'],
};
const section = location.pathname.split('/')[2];
const page = section === 'content' && new URLSearchParams(location.search).get('module') === 'vocabulary'
  ? 'vocabulary' : Object.hasOwn(routes, section) ? section : 'overview';
const name = routes[page][0];
const displayVersion = `v${document.body.dataset.version}`;
document.title = `${name} · 阿卡狄亚工坊 ${displayVersion}`;
document.querySelectorAll('.brand').forEach(el => {
  el.innerHTML = '<img src="/admin/crest.png" width="34" height="34" alt="">阿卡狄亚工坊 <span class="version"></span>';
  el.querySelector('.version').textContent = displayVersion;
});
$('title').textContent = name;
$('trail').innerHTML = `管理后台 ${icon('ChevronRight')} <strong>${name}</strong>`;
$('logout').innerHTML = icon('LogOut');
let editorState;
export function guardLogout(state) { editorState = state; }
$('logout').onclick = async () => {
  if (editorState?.saving()) return;
  const dirty = editorState?.dirty();
  const message = dirty ? '当前条目有未保存的修改，退出后将丢失。' : '将结束当前管理会话。';
  if (!await confirmAction('退出登录', message, '退出登录', !!dirty)) return;
  await busy($('logout'), async () => {
    await api('auth/logout', {});
    editorState?.discard();
    location.replace('/admin');
  });
};
$('reload').innerHTML = icon('RefreshCw');
$('loginBtn').innerHTML = `登录 ${icon('ArrowRight')}`;
function togglePassword(show) {
  $('password').type = show ? 'text' : 'password';
  const b = $('showPassword');
  b.title = show ? '隐藏密码' : '显示密码';
  b.setAttribute('aria-label', b.title);
  b.innerHTML = icon(show ? 'EyeOff' : 'Eye');
}
togglePassword(false);
$('showPassword').onclick = () => togglePassword($('password').type === 'password');
function showLogin(message) {
  $('boot').hidden = $('app').hidden = true;
  $('login').hidden = false;
  $('loginError').textContent = message;
  $('password').value = '';
  togglePassword(false);
}
$('loginForm').onsubmit = event => {
  event.preventDefault();
  busy($('loginBtn'), async () => {
    await api('admin/login', {username:$('username').value.trim(), password:$('password').value});
    $('password').value = '';
    const {user} = await api('auth/me');
    if (user?.role !== 'admin') throw Error('未能建立管理员会话');
    location.reload();
  }, $('loginError'));
};
async function start() {
  // Old versions also cached the admin token in localStorage. Only use the HttpOnly session now.
  try { localStorage.removeItem('arcadia_admin_token'); } catch {}
  let me;
  try { me = (await api('auth/me')).user; }
  catch (e) { return showLogin(e.message === '未登录' ? '' : e.message); }
  if (me?.role !== 'admin') return showLogin('请使用管理员账号登录');
  const canManageTitles = me.canManageTitles === true;
  $('nav').innerHTML = Object.entries(routes).filter(([key]) => key !== 'titles' || canManageTitles).map(([key,[title,short,symbol,href]]) =>
    `<a href="${href || (key === 'overview' ? '/admin' : '/admin/' + key)}" ${key === page ? 'aria-current="page"' : ''}>${icon(symbol)}<span>${title}</span><small>${short}</small></a>`).join('');
  $('identity').innerHTML = `${avatar(me.username)}<span>${esc(me.username)}</span>${badge('管理员', 'teal')}`;
  $('app').hidden = false;
  $('boot').hidden = true;
  if (page === 'titles' && !canManageTitles) {
    $('reload').hidden = true;
    problem(Error('只有主账号可以管理定制称号'));
    return;
  }
  const {mount} = await import(`/admin/${page === 'vocabulary' ? 'content' : page}.js`);
  const refresh = mount(me, page);
  $('reload').onclick = () => busy($('reload'), refresh);
  await $('reload').onclick();
}
start().catch(problem);

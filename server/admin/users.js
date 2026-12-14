import { $, api, avatar, badge, busy, confirmAction, date, durationOptions, empty, esc, icon, notify, pager, titleLabel } from './shell.js';

const realIp = user => !user.last_ip || /^(?:unknown$|(?:\:\:ffff\:)?127\.|::1$)/i.test(user.last_ip) ? '' : user.last_ip;
function status(user) {
  return [user.account_banned && badge('账号封禁','red'), user.ip_banned && badge('IP 封禁','red'), user.chat_muted && badge('禁言中','amber')].filter(Boolean).join(' ') || badge('正常','teal');
}
const titleCategories = new Map([['workshop','工坊'], ['chat','聊天'], ['quest','任务'], ['custom','定制']]);
async function readTitles(userId, panel) {
  try {
    const {titleDetails, titles} = await api(`admin/users/${encodeURIComponent(userId)}/titles`);
    if (!panel.isConnected) return;
    panel.innerHTML = `<div class="account-current-title"><span>当前佩戴</span>${titleDetails ? titleLabel(titleDetails) : '<small>未佩戴</small>'}</div>
      <h4>已解锁称号 <small>${titles.length} 个</small></h4>
      ${titles.length ? `<ul class="account-title-list">${titles.map(t => `<li>${titleLabel(t)}<small>${titleCategories.get(t.category) || '其他'}</small></li>`).join('')}</ul>` : '<small>暂无已解锁称号</small>'}`;
  } catch (error) {
    if (!panel.isConnected) return;
    panel.textContent = `无法读取称号：${error.message}`;
    panel.setAttribute('role', 'alert');
  }
}

export function mount(me) {
  let users = [], rows = [], offset = 0, canManageRoles = false;
  const size = 15;
  $('view').innerHTML = `<div class="filters">
    <label class="search">${icon('Search')}<input type="search" aria-label="查找用户" id="query" placeholder="搜索用户名或 IP"></label>
    <select id="role" aria-label="角色"><option value="">全部角色</option><option value="admin">管理员</option><option value="user">玩家</option></select>
    <select id="filter" aria-label="账号状态"><option value="all">全部状态</option><option value="active">最近活跃</option><option value="banned">已封禁</option><option value="muted">禁言中</option><option value="missing">IP 待更新</option></select>
    </div><p id="role-status" class="hint" hidden>你可以管理玩家账号。只有主账号可以任免管理员，或封禁、解封其他管理员及其最近使用的 IP。</p>
    <p id="ip-status" class="hint" role="status" hidden></p><div id="users"></div>
    <dialog id="person" aria-labelledby="personName"></dialog>`;
  $('query').value = new URLSearchParams(location.search).get('q') || '';
  function render() {
    const q = $('query').value.trim().toLowerCase();
    const all = users.filter(u => (!q || `${u.username} ${realIp(u)}`.toLowerCase().includes(q)) && (!$('role').value || $('role').value === u.role) &&
      ({all:true, active:u.active, banned:u.account_banned || u.ip_banned, muted:u.chat_muted, missing:!realIp(u)})[$('filter').value]);
    offset = Math.max(0, Math.min(offset, Math.floor((all.length - 1) / size) * size));
    rows = all.slice(offset, offset+size);
    $('users').innerHTML = `<table class="directory"><thead><tr><th>用户</th><th>角色</th><th>最近 IP</th><th>账号状态</th><th>最后更新</th><th>操作</th></tr></thead><tbody>${rows.map((u,i) => `<tr>
      <td><div class="row person">${avatar(u.username)}<b>${esc(u.username)}</b>${u.id === me.id ? badge('我','blue') : ''}</div></td>
      <td>${u.role === 'admin' ? badge('管理员','iris') : '玩家'}</td><td data-label="最近 IP" class="ip">${esc(realIp(u)) || '<small>暂无记录</small>'}</td>
      <td>${status(u)}</td><td data-label="更新">${date(u.updated_at)}</td>
      <td><button class="plain link" data-user="${i}" aria-label="${u.account_bannable ? '管理' : '查看'} ${esc(u.username)}">${u.account_bannable ? '管理' : '详情'}${icon('ChevronRight')}</button></td></tr>`).join('')}</tbody></table>
      ${rows.length ? '' : empty('没有匹配的用户')}${pager(offset,size,all.length)}`;
    $('prev').onclick = () => { offset -= size; render(); };
    $('next').onclick = () => { offset += size; render(); };
  }
  async function refresh() {
    const result = await api('admin/users');
    users = result.users;
    canManageRoles = result.canManageRoles === true;
    $('role-status').hidden = canManageRoles;
    const hint = $('ip-status');
    hint.textContent = ({
      'proxy-off':'当前请求来自本机，反代信任未开启。如使用同机 Nginx，请核对 TRUST_PROXY=true 和 PM2 进程环境。',
      'missing-header':'当前请求没有可用的客户端地址。请检查同机反代是否覆盖 X-Real-IP 或 X-Forwarded-For。',
      'unknown':'无法识别当前连接地址。',
    })[result.ipStatus] || (users.some(u => !realIp(u)) ? '未记录地址的历史账号将在下次有效访问时更新。' : '');
    hint.hidden = !hint.textContent;
    render();
  }
  function details(u) {
    const self = u.id === me.id, ip = realIp(u), admin = u.role === 'admin';
    const dlg = $('person');
    const banButton = (method, banned, name) => `<button data-method="${method}" class="${banned ? '' : 'danger'}">${icon(banned ? 'ShieldCheck' : 'Ban')}${banned ? '解封' : '封禁'}${name}</button>`;
    dlg.innerHTML = `<div class="row">${avatar(u.username)}<h2 id="personName">${esc(u.username)}</h2>${badge(self ? '当前账号' : admin ? '管理员' : '玩家','iris')}<div class="spacer"></div><button id="close" class="plain icon" aria-label="关闭">${icon('X')}</button></div>
      <dl><dt>账号状态</dt><dd>${status(u)}</dd><dt>最近 IP</dt><dd>${esc(ip) || '暂无记录'}</dd><dt>注册时间</dt><dd>${date(u.created_at)}</dd><dt>最后更新</dt><dd>${date(u.updated_at)}</dd>
      ${u.account_banned ? `<dt>账号封禁至</dt><dd>${date(u.ban_until)}</dd>` : ''}${u.ip_banned ? `<dt>IP 封禁至</dt><dd>${date(u.ip_ban_until)}</dd>` : ''}</dl>
      <section class="account-title-details" aria-labelledby="accountTitlesHeading">
        <h3 id="accountTitlesHeading">称号</h3><div id="accountTitles" aria-live="polite"><small>正在读取称号…</small></div>
      </section>
      ${!u.account_bannable ? `<p class="hint">${self ? '不能降级或封禁自己的账号。' : '只有主账号可以任免管理员或管理其账号和 IP 的封禁。'}</p>` : `
        ${canManageRoles ? `<div class="row separated"><strong>角色权限</strong><div class="spacer"></div><button id="setRole">${icon('UserCog')}设为${admin ? '普通用户' : '管理员'}</button></div>` : ''}
        <div class="row separated"><strong>封禁时长</strong><div class="spacer"></div><select id="duration" aria-label="封禁时长">${durationOptions}</select></div>
        <div class="row">${banButton('account',u.account_banned,'账号')}${u.ip_bannable ? banButton('ip',u.ip_banned,' IP') : ''}</div>
        ${!u.ip_bannable ? `<p class="hint">${ip ? '此地址与管理员共用，无法封禁或解封此 IP。' : '暂无可用的客户端 IP。'}</p>` : ''}
        <div id="manageError" role="alert"></div>`}`;
    $('close').onclick = () => dlg.close();
    dlg.showModal();
    readTitles(u.id, $('accountTitles'));
    if (!u.account_bannable) return;
    const execute = (button, path, data, description, danger) => busy(button, async () => {
      if (!await confirmAction(`${button.textContent}？`, description, button.textContent, danger)) return;
      await api(`admin/users/${encodeURIComponent(u.id)}/${path}`,data);
      dlg.close();
      notify(`${u.username}：${button.textContent}成功`);
      await refresh();
    }, $('manageError'));
    if (canManageRoles) $('setRole').onclick = e => execute(e.currentTarget, 'role', {role:admin ? 'user' : 'admin'},
      `${u.username} 将${admin ? '失去' : '获得'}管理后台的访问和修改权限。`, true);
    dlg.querySelectorAll('[data-method]').forEach(button => {
      button.onclick = () => {
        const method = button.dataset.method;
        const banned = method === 'account' ? u.account_banned : u.ip_banned;
        const target = method === 'ip' ? `${ip}，会影响使用该地址的所有账号` : u.username;
        execute(button,'ban',{method, action:banned ? 'unban' : 'ban', duration:$('duration').value, ...(method === 'ip' && {ip})},
          `${target}。${banned ? '' : `封禁时长：${$('duration').selectedOptions[0].textContent}。`}`, !banned);
      };
    });
  }
  $('users').onclick = e => {
    const button = e.target.closest('[data-user]');
    if (button) details(rows[button.dataset.user]);
  };
  $('filter').onchange = $('role').onchange = $('query').oninput = () => { offset = 0; render(); };
  return refresh;
}

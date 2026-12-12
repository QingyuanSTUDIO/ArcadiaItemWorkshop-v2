import { $, api, avatar, badge, busy, confirmAction, date, durationOptions, empty, esc, icon, notify, pager, problem } from './shell.js';

export function mount() {
  let messages = true, offset = 0, generation = 0, target, timer;
  const size = 25;
  $('view').innerHTML = `<div class="tabs"><button id="messagesTab" aria-pressed="true">留言管理</button><button id="usersTab" aria-pressed="false">禁言与用户</button></div>
    <div class="filters"><label class="search">${icon('Search')}<input id="query" type="search" placeholder="搜索内容或用户名" aria-label="搜索"></label>
      <select id="status" aria-label="留言状态"><option value="all">全部留言</option><option value="published">公开</option><option value="hidden">已隐藏</option></select>
      <select id="userStatus" aria-label="用户状态" hidden><option value="all">全部用户</option><option value="muted">已禁言</option><option value="banned">已封禁</option><option value="active">最近活跃</option></select></div>
    <div id="list"></div>
    <dialog id="muteDialog" aria-labelledby="muteTitle"><form id="muteForm"><h2 id="muteTitle"></h2>
      <label>时长<select id="duration">${durationOptions}</select></label><label>原因<textarea id="reason" maxlength="200" rows="3"></textarea></label>
      <div id="muteError" role="alert"></div><footer><button type="button" id="cancel">取消</button><button type="submit" id="muteSubmit" class="destructive">确认禁言</button></footer></form></dialog>`;
  function card(m) {
    const id = esc(messages ? m.userId : m.id);
    const admin = (messages ? m.authorRole : m.role) === 'admin';
    const hidden = m.status === 'hidden';
    const muted = messages ? m.muted : m.chat_muted;
    const moderation = !admin && (!messages || !muted) ? `<button data-${muted ? 'unmute' : 'mute'}="${id}" data-name="${esc(m.username)}">${icon(muted ? 'Volume2':'VolumeX')}${muted ? '解除禁言':'禁言'}</button>` : '';
    const content = messages ? `<p>${esc(m.content)}</p><small class="row">${icon('ThumbsUp')}${Number(m.likeCount)} ${icon('ThumbsDown')}${Number(m.dislikeCount)}</small>` :
      `<p>${muted ? `禁言至 ${date(m.chat_muted_until)}　${esc(m.chat_muted_reason)}` : '未禁言'} · 账号${m.account_banned ? '已封禁' : '正常'} · IP ${m.ip_banned ? '已封禁' : '正常'}</p>`;
    return `<article>${avatar(m.username)}<div class="post"><div class="row"><b>${esc(m.username)}</b><span class="dot ${m.active ? 'on':''}" title="${m.active ? '20 分钟内活跃':'非活跃'}"></span>
      ${admin ? badge('管理员','iris') : ''}${messages ? (hidden ? badge('已隐藏','amber') : badge('公开','teal')) : ''}${muted ? badge('已禁言','red') : ''}
      <small>${messages ? date(m.createdAt) : '最后活跃：'+date(m.chat_active_at)}</small></div>${content}</div>
      <div class="row actions">${messages ? `<button data-id="${esc(m.id)}" data-status="${hidden ? 'published':'hidden'}">${icon(hidden ? 'Eye':'EyeOff')}${hidden ? '恢复':'隐藏'}</button>` : ''}${moderation}
      ${messages ? `<button class="icon plain danger" title="删除留言" aria-label="删除留言" data-delete="${esc(m.id)}">${icon('Trash2')}</button>` : ''}</div></article>`;
  }
  async function load() {
    const run = ++generation;
    problem(null);
    const q = $('query').value.trim();
    let total, rows;
    if (messages) {
      const data = await api('admin/chat/messages?' + new URLSearchParams({q, status:$('status').value, limit:size, offset}));
      total = data.total; rows = data.messages;
    } else {
      const data = await api('admin/users');
      const all = data.users.filter(u => u.username.toLowerCase().includes(q.toLowerCase()) &&
        ({all:true, muted:u.chat_muted, banned:u.account_banned || u.ip_banned, active:u.active})[$('userStatus').value]);
      total = all.length; rows = all.slice(offset,offset+size);
    }
    if (run !== generation) return;
    if (!rows.length && offset) { offset = Math.max(0, Math.floor((total-1)/size)*size); return load(); }
    $('list').innerHTML = (rows.map(card).join('') || empty('暂无记录')) + pager(offset,size,total);
    $('prev').onclick = () => { offset -= size; load().catch(problem); };
    $('next').onclick = () => { offset += size; load().catch(problem); };
  }
  const mute = (id,data) => api(`admin/chat/users/${encodeURIComponent(id)}/mute`,data);
  $('list').onclick = e => {
    const b = e.target.closest('article button');
    if (!b) return;
    const d = b.dataset;
    if (d.mute) {
      target = d.mute;
      $('muteForm').reset(); $('muteError').textContent = '';
      $('muteTitle').textContent = '禁言 '+d.name; $('muteDialog').showModal(); return;
    }
    busy(b, async () => {
      if (d.unmute) {
        if (!await confirmAction('解除禁言？',d.name,'解除禁言',false)) return;
        await mute(d.unmute,{action:'unmute'});
      } else if (d.delete) {
        if (!await confirmAction('永久删除这条留言？','该留言及互动记录将一同删除。','删除')) return;
        await api('admin/chat/messages/'+encodeURIComponent(d.delete),undefined,'DELETE');
      } else await api('admin/chat/messages/'+encodeURIComponent(d.id),{status:d.status});
      await load();
    });
  };
  $('muteForm').onsubmit = e => {
    e.preventDefault();
    busy($('muteSubmit'), async () => {
      await mute(target,{action:'mute',duration:$('duration').value,reason:$('reason').value});
      $('muteDialog').close(); notify('已禁言'); await load().catch(problem);
    }, $('muteError'));
  };
  $('cancel').onclick = () => $('muteDialog').close();
  function reset() { clearTimeout(timer); offset = 0; load().catch(problem); }
  function tab(value) {
    if (messages === value) return;
    messages = value;
    $('messagesTab').setAttribute('aria-pressed', String(value)); $('usersTab').setAttribute('aria-pressed', String(!value));
    $('userStatus').hidden = value; $('status').hidden = !value;
    $('query').value = ''; $('query').placeholder = value ? '搜索内容或用户名' : '搜索用户名';
    $('list').replaceChildren(); reset();
  }
  $('messagesTab').onclick = () => tab(true); $('usersTab').onclick = () => tab(false);
  $('status').onchange = $('userStatus').onchange = reset;
  $('query').oninput = () => { clearTimeout(timer); timer = setTimeout(reset,250); };
  $('query').onkeydown = e => { if (e.key === 'Enter') reset(); };
  return load;
}

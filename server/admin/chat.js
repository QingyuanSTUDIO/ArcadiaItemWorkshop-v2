import { $, api, avatar, badge, busy, confirmAction, date, durationOptions, empty, esc, icon, notify, pager, problem } from './shell.js';

const count = value => value.toLocaleString('zh-CN');

function bindAnnouncement() {
  const editor = $('announcementFields');
  let draft, published;
  const copy = () => ({ title:$('announcementTitle').value, version:$('announcementVersion').value, content:$('announcementContent').value });
  const sameCopy = (a,b) => a.title === b.title && a.version === b.version && a.content === b.content;
  const changed = () => draft && !sameCopy(copy(), draft);

  // Both the live snapshot and the local preview are plain text, including line breaks.
  function showCopy(prefix, { title, version, content }) {
    $(prefix+'Title').textContent = title || '公告标题';
    $(prefix+'Version').textContent = version;
    $(prefix+'Version').hidden = !version;
    $(prefix+'Content').textContent = content || '输入正文后可在这里预览。';
  }
  function updateEditor() {
    const text = copy(), dirty = !sameCopy(text, draft);
    showCopy('preview', text);
    $('announcementLength').textContent = `${text.content.length} / 1200`;
    $('announcementDiff').hidden = !published || sameCopy(text, published);
    $('announcementUpdated').textContent = dirty ? '草稿未保存' : draft.updated_at ? `草稿已保存 · ${date(draft.updated_at)}` : '填写标题和正文后即可发布';
    $('saveAnnouncement').disabled = !dirty;
    $('publishAnnouncement').disabled = !text.title.trim() || !text.content.trim();
  }
  function setAnnouncement(state, keepText = changed()) {
    draft = state.announcement;
    published = state.published;
    if (!keepText) {
      $('announcementTitle').value = draft.title;
      $('announcementVersion').value = draft.version;
      $('announcementContent').value = draft.content;
    }
    $('announcementState').textContent = published ? '已发布' : '未发布';
    $('announcementState').classList.toggle('teal', !!published);
    $('publishAnnouncement').querySelector('span').textContent = published ? '更新公告' : '发布公告';
    $('clearAnnouncement').disabled = $('publishedAnnouncement').hidden = !published;
    if (published) {
      showCopy('published', published);
      $('publishedUpdated').textContent = date(published.updatedAt);
    } else {
      $('publishedAnnouncement').open = false;
    }
    updateEditor();
  }
  editor.oninput = () => { $('announcementError').textContent = ''; updateEditor(); };
  function announce(action) {
    return busy(editor, async () => {
      if (action === 'withdraw' && !await confirmAction('撤下公告？', '聊天终端将不再显示这条公告。已保存的草稿和当前编辑内容都会保留。', '撤下公告')) return;
      const state = await api('admin/chat/announcement', { action, ...copy() });
      setAnnouncement(state, action === 'withdraw');
      notify({ draft:'公告草稿已保存', publish:'公告已发布', withdraw:'公告已撤下，文案已保留' }[action]);
    }, $('announcementError'));
  }
  $('saveAnnouncement').onclick = () => announce('draft');
  $('publishAnnouncement').onclick = () => announce('publish');
  $('clearAnnouncement').onclick = () => announce('withdraw');
  return { editor, changed, setAnnouncement };
}

function bindCleanup() {
  const rules = $('cleanupFields');
  let saved, preview;
  const config = () => ({ enabled:$('cleanupEnabled').checked, retentionDays:Number($('retentionDays').value), maxMessages:Number($('maxMessages').value) });
  const sameRules = (a,b) => a.enabled === b.enabled && a.retentionDays === b.retentionDays && a.maxMessages === b.maxMessages;
  const changed = () => saved && !sameRules(config(), saved);
  function showCounts({ publishedCount, hiddenCount }) {
    $('publishedCount').textContent = count(publishedCount);
    $('hiddenCount').textContent = count(hiddenCount);
  }
  function showLastRun({ lastRunAt, lastDeleted }) {
    $('cleanupLastRun').textContent = lastRunAt ? `上次执行 ${date(lastRunAt)} · 清理 ${count(lastDeleted)} 条` : '尚未执行过清理';
  }
  function updateRules(status = '') {
    const dirty = changed(), enabled = $('cleanupEnabled').checked;
    $('scheduleState').textContent = (enabled === saved.enabled ? '已' : '待') + (enabled ? '开启' : '关闭');
    $('cleanupChanged').textContent = dirty ? '设置未保存' : '';
    $('saveCleanup').disabled = !dirty;
    $('previewCleanup').disabled = dirty;
    $('runCleanup').disabled = dirty || !preview?.previewToken || !preview.willDelete;
    $('cleanupStatus').textContent = dirty ? '请先保存设置，再预览清理数量。' : status || '请先预览数量，确认后再清理。';
  }
  function setRules(cleanup, keepInputs = changed(), status = '') {
    saved = cleanup;
    if (!keepInputs) {
      $('cleanupEnabled').checked = saved.enabled;
      $('retentionDays').value = String(saved.retentionDays);
      $('maxMessages').value = String(saved.maxMessages);
    }
    showLastRun(saved);
    resetPreview(status);
  }
  function resetPreview(status) {
    preview = null;
    updateRules(status);
  }
  rules.onchange = () => {
    $('cleanupError').textContent = '';
    resetPreview();
  };
  const cleanupAction = fn => busy(rules, fn, $('cleanupError'));
  $('saveCleanup').onclick = () => cleanupAction(async () => {
    const { cleanup } = await api('admin/chat/config', config());
    setRules(cleanup, false);
    notify('清理设置已保存');
  });
  $('previewCleanup').onclick = () => cleanupAction(async () => {
    if (changed()) return;
    resetPreview('正在预览…');
    try {
      const check = await api('admin/chat/cleanup/preview', {});
      showCounts(check);
      // A different admin may have changed the saved policy since this tab opened.
      if (!sameRules(check.config, saved)) {
        setRules(check.config, false, '保留规则已变更，请核对后重新预览。');
        return;
      }
      showLastRun(check.config);
      preview = check;
      updateRules(check.willDelete ? `将清理 ${count(check.willDelete)} 条公开留言，保留 ${count(check.hiddenCount)} 条隐藏留言。` : '没有需要清理的公开留言。');
    } catch (error) {
      updateRules();
      throw error;
    }
  });
  $('runCleanup').onclick = () => cleanupAction(async () => {
    if (changed() || !preview?.previewToken || !preview.willDelete) return;
    const { previewToken, willDelete, hiddenCount } = preview;
    if (!await confirmAction('立即清理公开留言？', `将永久删除 ${count(willDelete)} 条公开留言及其点赞、点踩记录。${count(hiddenCount)} 条隐藏留言会保留。此操作不可撤销。`, '确认清理')) return;
    // Consume the token even on a conflict or a lost response. Never retry a deletion.
    resetPreview('正在清理…');
    let status = '请重新预览后再清理。';
    try {
      const { result } = await api('admin/chat/cleanup', { previewToken });
      showCounts(result);
      status = `清理完成，已删除 ${count(result.deleted)} 条公开留言。`;
    } finally {
      // Refresh counts on 409 and the server's last-run time on success. Leave the editor alone.
      updateRules(status);
      const state = await api('admin/chat/config').catch(() => null);
      if (state) {
        showCounts(state);
        setRules(state.cleanup, false, status);
      } else {
        $('cleanupLastRun').textContent = '执行记录未能同步，请刷新数据。';
      }
    }
  });
  return { rules, changed, setRules, showCounts, resetPreview };
}

function bindSettings() {
  const announcement = bindAnnouncement(), cleanup = bindCleanup();
  const { editor } = announcement, { rules } = cleanup;
  let loaded = false, loading = false;
  window.addEventListener('beforeunload', e => {
    if (announcement.changed() || cleanup.changed()) { e.preventDefault(); e.returnValue = ''; }
  });
  return async function refreshSettings() {
    if (loading || (loaded && (editor.disabled || rules.disabled))) return;
    loading = editor.disabled = rules.disabled = true;
    if (loaded) cleanup.resetPreview();
    try {
      const state = await api('admin/chat/config');
      announcement.setAnnouncement(state);
      cleanup.setRules(state.cleanup);
      cleanup.showCounts(state);
      $('announcementError').textContent = $('cleanupError').textContent = '';
      loaded = true;
    } finally {
      loading = false;
      editor.disabled = rules.disabled = !loaded;
    }
  };
}

export function mount() {
  let messages = true, view = 'messages', offset = 0, generation = 0, target, timer;
  const size = 25;
  $('view').innerHTML = `<div class="tabs" id="chatTabs"><button id="messagesTab" aria-pressed="true">留言管理</button><button id="usersTab" aria-pressed="false">禁言与用户</button><button id="settingsTab" aria-pressed="false">系统公告与清理</button></div>
    <div id="recordsView"><div class="filters"><label class="search">${icon('Search')}<input id="query" type="search" placeholder="搜索内容或用户名" aria-label="搜索"></label>
      <select id="status" aria-label="留言状态"><option value="all">全部留言</option><option value="published">公开</option><option value="hidden">已隐藏</option></select>
      <select id="userStatus" aria-label="用户状态" hidden><option value="all">全部用户</option><option value="muted">已禁言</option><option value="banned">已封禁</option><option value="active">最近活跃</option></select></div>
    <div id="list"></div></div>
    <div id="settingsView" hidden>
      <fieldset id="announcementFields" aria-labelledby="announcementHeading" disabled>
        <div class="row"><h2 id="announcementHeading">${icon('Megaphone')}聊天系统公告</h2><span id="announcementState" class="badge" role="status"></span></div>
        <p class="hint">发布后，所有用户都能在聊天终端顶部看到公告。保存草稿不会改变已发布的内容。</p>
        <div class="fields">
          <label>公告标题<input id="announcementTitle" maxlength="80" placeholder="例如：终端版本更新"></label>
          <label>版本号（选填）<input id="announcementVersion" maxlength="32" placeholder="例如：2.14"></label>
        </div>
        <label><span class="row">公告正文（纯文本）<small id="announcementLength"></small></span>
          <textarea id="announcementContent" maxlength="1200" rows="4" placeholder="请输入公告内容，请勿填写密码、密钥或玩家隐私。"></textarea>
        </label>
        <div id="announcementPreview" class="chat-copy">
          <div class="row">${icon('Eye')}实时预览<span id="previewVersion" class="badge teal"></span></div>
          <strong id="previewTitle"></strong><p id="previewContent"></p>
        </div>
        <div class="row chat-buttons">
          <button id="publishAnnouncement" class="primary">${icon('Send')}<span>发布公告</span></button>
          <button id="saveAnnouncement">${icon('Save')}保存草稿</button>
          <button id="clearAnnouncement" class="danger plain" disabled>撤下公告</button>
        </div>
        <small id="announcementUpdated" role="status"></small><div id="announcementError" role="alert"></div>
        <details id="publishedAnnouncement" hidden>
          <summary>当前发布的公告 <time id="publishedUpdated"></time> <span id="announcementDiff" class="badge amber">与预览不同</span></summary>
          <div class="chat-copy"><span id="publishedVersion" class="badge teal"></span>
            <strong id="publishedTitle"></strong><p id="publishedContent"></p></div>
        </details>
      </fieldset>
      <fieldset id="cleanupFields" aria-labelledby="retentionHeading" disabled>
        <h2 id="retentionHeading">${icon('Database')}公开消息保留</h2>
        <dl class="chat-counts">
          <div><dt>${icon('Eye')}公开留言</dt><dd id="publishedCount">—</dd></div>
          <div><dt>${icon('EyeOff')}已隐藏</dt><dd id="hiddenCount">—</dd></div>
        </dl>
        <div class="fields">
          <label>保留天数<select id="retentionDays">${[1,3,7,15,30,90,0].map(n => `<option value="${n}">${n ? n+' 天' : '不限天数'}</option>`).join('')}</select></label>
          <label>最多保留<select id="maxMessages">${[1000,5000,10000,50000,100000,0].map(n => `<option value="${n}">${n ? count(n)+' 条' : '不限条数'}</option>`).join('')}</select></label>
        </div>
        <p class="hint">超过任一限制时，清理最早的公开留言及其互动记录。隐藏留言始终保留。</p>
        <section class="separated">
          <div class="row"><h2 id="scheduleHeading">${icon('CalendarClock')}自动清理</h2>
            <label class="row chat-switch"><span id="scheduleState"></span><input type="checkbox" role="switch" aria-labelledby="scheduleHeading" aria-describedby="scheduleTime" id="cleanupEnabled"></label>
          </div>
          <p class="hint" id="scheduleTime">默认关闭。开启后每天北京时间 04:00 按上方规则清理。</p>
          <div class="row"><button id="saveCleanup" class="primary">${icon('Save')}保存设置</button><small id="cleanupChanged" role="status"></small></div>
        </section>
        <section class="separated">
          <h2>${icon('Trash2')}手动清理</h2>
          <p class="hint" id="cleanupLastRun"></p>
          <p id="cleanupStatus" role="status"></p>
          <div class="row chat-buttons"><button id="previewCleanup">${icon('Eye')}预览数量</button>
            <button id="runCleanup" class="destructive" disabled>${icon('Trash2')}立即清理</button></div>
        </section>
        <div id="cleanupError" role="alert"></div>
      </fieldset>
    </div>
    <dialog id="muteDialog" aria-labelledby="muteTitle"><form id="muteForm"><h2 id="muteTitle"></h2>
      <label>时长<select id="duration">${durationOptions}</select></label><label>原因<textarea id="reason" maxlength="200" rows="3"></textarea></label>
      <div id="muteError" role="alert"></div><footer><button type="button" id="cancel">取消</button><button type="submit" id="muteSubmit" class="destructive">确认禁言</button></footer></form></dialog>`;
  const refreshSettings = bindSettings();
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
    if (view === 'settings') return refreshSettings();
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
    if (view === value) return;
    view = value;
    messages = view === 'messages';
    for (const key of ['messages','users','settings']) $(key+'Tab').setAttribute('aria-pressed', String(view === key));
    $('recordsView').hidden = view === 'settings';
    $('settingsView').hidden = view !== 'settings';
    $('userStatus').hidden = messages; $('status').hidden = !messages;
    $('query').value = ''; $('query').placeholder = messages ? '搜索内容或用户名' : '搜索用户名';
    $('list').replaceChildren(); reset();
  }
  $('messagesTab').onclick = () => tab('messages');
  $('usersTab').onclick = () => tab('users');
  $('settingsTab').onclick = () => tab('settings');
  $('status').onchange = $('userStatus').onchange = reset;
  $('query').oninput = () => { clearTimeout(timer); timer = setTimeout(reset,250); };
  $('query').onkeydown = e => { if (e.key === 'Enter') reset(); };
  return load;
}

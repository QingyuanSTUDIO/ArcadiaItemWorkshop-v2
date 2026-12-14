import { $, api, avatar, badge, confirmAction, empty, esc, guardLogout, icon, notify, problem, titleLabel } from './shell.js';

const limit = 24;
const accountLabel = (user, self) => `<span class="title-account-name"><b>${esc(user.username)}</b>${user.id === self ? badge('我','blue') : ''}</span>`;

export function mount(me) {
  let users = [], selected = null, request = 0, timer, changing = false;
  $('view').innerHTML = `<div class="title-manager">
    <section class="title-directory" aria-labelledby="titleAccountsHeading">
      <h2 id="titleAccountsHeading">账号</h2>
      <form id="titleSearch" role="search" aria-label="搜索账号">
        <label class="search">${icon('Search')}<input type="search" id="titleQuery" aria-label="搜索用户名或定制称号" placeholder="搜索用户名或定制称号"></label>
      </form>
      <div id="titleResultCount" class="hint title-result-count" role="status"></div>
      <div id="titleResults"></div>
    </section>
    <section class="title-editor" aria-labelledby="titleEditorHeading">
      <h2 id="titleEditorHeading" tabindex="-1">定制称号</h2>
      <div id="titleNoAccount">${empty('请选择账号')}</div>
      <form id="titleForm" hidden>
        <div id="titleTarget" class="title-target"></div>
        <fieldset id="titleFields">
          <div class="title-name-field">
            <label>称号名称<input id="titleName" aria-describedby="titleLength" placeholder="输入称号名称" autocomplete="off" required></label>
            <span id="titleLength" class="hint"></span>
          </div>
          <label>装备品级<select id="titleQuality" required></select></label>
          <div class="title-preview"><small>实时预览</small><div id="titlePreview"></div></div>
          <div id="titleError" role="alert"></div>
          <footer><button type="button" id="titleRevoke" class="danger">${icon('Trash2')}撤销称号</button><button id="titleSave" class="primary"></button></footer>
        </fieldset>
      </form>
    </section>
  </div>`;
  const query = $('titleQuery'), resultCount = $('titleResultCount'), results = $('titleResults');
  const name = $('titleName'), quality = $('titleQuality'), save = $('titleSave'), revoke = $('titleRevoke');
  const errorBox = $('titleError');
  const cleanName = () => name.value.trim().normalize('NFC');
  const changed = () => Boolean(selected && (cleanName() !== (selected.customTitle?.name ?? '') ||
    quality.value !== (selected.customTitle?.quality ?? quality.options[0]?.value)));
  guardLogout({dirty:changed, saving:() => changing, discard:() => { selected = null; }});

  function updateDraft() {
    const chars = [...cleanName()];
    const overLimit = chars.length > limit;
    $('titleLength').textContent = `${chars.length} / ${limit}`;
    $('titleLength').classList.toggle('title-over-limit', overLimit);
    name.setAttribute('aria-invalid', String(overLimit));
    name.setCustomValidity(overLimit ? `称号不能超过 ${limit} 个字符` : '');
    $('titlePreview').innerHTML = `${icon('ScrollText')}${titleLabel({name:chars.slice(0,limit).join('') || '称号名称', quality:quality.value})}`;
    save.disabled = !chars.length || overLimit || !quality.value || !changed();
  }

  function showEditor() {
    const current = selected.customTitle;
    $('titleNoAccount').hidden = true;
    $('titleForm').hidden = false;
    $('titleTarget').innerHTML = `${avatar(selected.username)}${accountLabel(selected, me.id)}${badge(current ? '已有定制称号' : '未设置称号', current ? 'teal' : '')}`;
    name.value = current?.name ?? '';
    quality.value = current?.quality ?? quality.options[0]?.value ?? '';
    save.innerHTML = current ? `${icon('Check')}保存修改` : `${icon('Plus')}创建称号`;
    revoke.hidden = !current;
    errorBox.textContent = '';
    updateDraft();
  }

  function renderResults() {
    results.innerHTML = users.length ? `<ul class="title-account-list">${users.map((user, i) => `<li>
      <button type="button" class="title-account" data-index="${i}" aria-pressed="${user.id === selected?.id}" aria-controls="titleForm">
        ${avatar(user.username)}<span class="title-account-copy">${accountLabel(user, me.id)}
          ${user.customTitle ? titleLabel(user.customTitle) : '<small>未设置称号</small>'}</span>${icon('ChevronRight')}
      </button></li>`).join('')}</ul>` : empty('没有匹配的账号');
  }

  async function refresh() {
    clearTimeout(timer);
    const version = ++request;
    problem(null);
    resultCount.textContent = '正在搜索…';
    try {
      const {users: matches, qualities} = await api(`admin/titles?${new URLSearchParams({q:query.value.trim()})}`);
      if (version !== request) return;
      const currentQuality = quality.value;
      quality.innerHTML = qualities.map(value => `<option>${esc(value)}</option>`).join('');
      if (qualities.includes(currentQuality)) quality.value = currentQuality;
      users = matches;
      const latest = users.find(user => user.id === selected?.id);
      if (latest && !changing && !changed()) {
        selected = latest;
        showEditor();
      }
      renderResults();
      resultCount.textContent = users.length === 50 ? '显示前 50 个账号' : `${users.length} 个账号`;
      results.scrollTop = 0;
    } catch (error) {
      if (version !== request) return;
      resultCount.textContent = '搜索失败';
      problem(error);
    }
  }

  results.onclick = async event => {
    const button = event.target.closest('[data-index]');
    if (!button || changing) return;
    const user = users[button.dataset.index];
    if (user.id === selected?.id) return;
    if (changed() && !await confirmAction('放弃未保存的修改？', '切换账号后，当前修改将丢失。', '放弃修改')) return;
    selected = users.find(match => match.id === user.id) ?? user;
    showEditor();
    results.querySelectorAll('[data-index]').forEach(el => el.setAttribute('aria-pressed', String(users[el.dataset.index].id === user.id)));
    const heading = $('titleEditorHeading');
    heading.focus({preventScroll:true});
    if (matchMedia('(max-width:740px)').matches) heading.scrollIntoView({block:'nearest'});
  };
  query.oninput = () => {
    ++request;
    clearTimeout(timer);
    resultCount.textContent = '正在搜索…';
    timer = setTimeout(refresh, 180);
  };
  $('titleSearch').onsubmit = event => { event.preventDefault(); refresh(); };
  name.oninput = quality.onchange = () => { errorBox.textContent = ''; updateDraft(); };

  async function change(remove) {
    if (changing || !selected || (remove ? !selected.customTitle : save.disabled)) return;
    changing = true;
    const target = selected;
    const command = remove ? '撤销称号' : target.customTitle ? '保存修改' : '创建称号';
    const data = remove ? {remove:true} : {name:cleanName(), quality:quality.value};
    const description = remove ? `将撤销 ${target.username} 的「${target.customTitle.name}」。若正在佩戴，该称号也将被卸下。` :
      `将 ${target.username} 的定制称号设为「${data.name}」（${data.quality}）。`;
    try {
      if (!await confirmAction(`${command}？`, description, command, remove)) return;
      $('titleFields').disabled = true;
      errorBox.textContent = '';
      const {customTitle} = await api(`admin/titles/${encodeURIComponent(target.id)}`, data);
      selected = {...target, customTitle};
      users = users.map(user => user.id === target.id ? selected : user);
      showEditor();
      renderResults();
      notify(`${command}成功`);
      await refresh();
    } catch (error) {
      errorBox.textContent = error.message;
    } finally {
      changing = false;
      $('titleFields').disabled = false;
    }
  }

  $('titleForm').onsubmit = event => { event.preventDefault(); change(false); };
  revoke.onclick = () => change(true);
  return refresh;
}

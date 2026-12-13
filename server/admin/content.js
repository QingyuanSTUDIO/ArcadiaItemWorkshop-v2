import { $, api, badge, busy, confirmAction, date, empty, esc, icon, notify, problem } from './shell.js';

const sections = { worldbook:'世界书本体', workshop:'创意工坊', review:'审核队列' };
const categories = ['商品','综合商品','生物','药品','改造','特殊改造','装备','武器'];
const counts = {downloadCount:'下载',likeCount:'点赞',reportCount:'举报'};
const opts = (pairs,key) => pairs.map(([v,t]) => `<option value="${esc(v)}" ${key === v ? 'selected' : ''}>${esc(t)}</option>`).join('');
const route = id => 'admin/worldbook/' + encodeURIComponent(id);

export function mount(_me, page) {
  if (page === 'vocabulary') return mountVocabulary();
  const query = new URLSearchParams(location.search).get('module');
  let section = Object.hasOwn(sections, query) ? query : 'worldbook';
  let items = [], selected = null, dirty = false, saving = false, generation = 0;
  $('tools').innerHTML = `<button class="primary" id="add">${icon('Plus')}新建条目</button>`;
  $('view').innerHTML = `<div class="tabs" id="modules">${Object.entries(sections).map(([key,label]) => `<button data-section="${key}">${label}</button>`).join('')}</div>
    <div class="library"><div class="catalog"><label class="search">${icon('Search')}<input type="search" id="query" aria-label="搜索条目" placeholder="条目、作者或世界书"></label>
    <div class="row"><strong id="count"></strong><div class="spacer"></div><select id="books" aria-label="世界书筛选"></select></div><div id="entries"></div></div>
    <div id="editor"></div></div>`;
  const canLeave = () => !saving && (!dirty || confirmAction('放弃未保存的更改？','当前条目的编辑内容将丢失。','放弃更改'));
  window.addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
  function renderList() {
    const term = $('query').value.trim().toLowerCase();
    const results = items.filter(i => (!$('books').value || i.worldbookName === $('books').value) &&
      [i.name,i.authorName,i.worldbookName].join(' ').toLowerCase().includes(term));
    $('count').textContent = `${results.length} 个条目`;
    $('entries').innerHTML = results.map((i,index) => `<button data-pick="${index}" aria-pressed="${selected?.id === i.id}">
      <span class="row"><b>${esc(i.name || '未命名')}</b>${!i.enabled ? badge('停用') : i.strategy?.type === 'constant' ? badge('蓝灯','blue') : badge('绿灯','teal')}</span>
      <small>${esc(i.category)} · ${esc(i.authorName || '系统')} · 顺序 ${esc(i.position?.order ?? 0)}</small></button>`).join('') || empty('暂无匹配条目');
    $('entries').onclick = async event => {
      const b = event.target.closest('[data-pick]');
      if (b && await canLeave()) edit(results[b.dataset.pick]);
    };
  }
  function edit(item) {
    selected = item;
    dirty = false;
    renderList();
    if (!item) { $('editor').innerHTML = empty('暂无选中条目'); return; }
    const saved = !!item.id;
    const keys = Array.isArray(item.strategy?.keys) ? item.strategy.keys.join('，') : '';
    const input = (name, title, value, attrs='') => `<label>${title}<input id="${name}" value="${esc(value)}" ${attrs}></label>`;
    $('editor').innerHTML = `<form id="entryForm">
      <div class="row"><h2>${saved ? '编辑条目' : '新建条目'}</h2><small id="changed"></small><div class="spacer"></div><label class="row"><input id="enabled" type="checkbox" ${item.enabled !== false ? 'checked' : ''}>启用</label></div>
      <div class="fields">${input('name','条目名称',item.name,'required maxlength="200"')}<label>分类<select id="category">${opts(categories.map(c => [c,c]),item.category)}</select></label>
      ${input('wb','世界书名称',item.worldbookName)}${input('uid','UID',item.uid, saved ? 'required' : 'placeholder="自动分配"')}
      <label>触发方式<select id="strategy">${opts([['selective','绿灯 · 关键词'],['constant','蓝灯 · 始终启用']],item.strategy?.type)}</select></label>${input('keys','触发关键词',keys,'placeholder="用逗号分隔"')}
      ${input('position','插入位置',item.position?.type)}${input('order','顺序',item.position?.order ?? 0,'type="number" step="1"')}</div>
      <label>条目内容<textarea id="content" rows="7" maxlength="20000">${esc(item.content)}</textarea></label>
      ${saved ? `<details><summary>上传信息与互动数据</summary><p>${esc(item.authorName || '系统')} · ${esc(item.authorId || '无作者 ID')}<br>创建 ${date(item.createdAt)} · 更新 ${date(item.updatedAt)}</p>
      <div class="fields stats">${Object.entries(counts).map(([k,v]) => input(k,v,item[k],'type="number" min="0" step="1" required')).join('')}</div><p id="reactions">加载中…</p></details>
      <div class="row separated"><select id="target" aria-label="目标分区">${opts(Object.entries(sections).filter(([k]) => k !== section))}</select><button type="button" id="transfer">${icon('Layers3')}保存到分区</button></div>` : ''}
      <div id="entryError" role="alert"></div><footer>${saved ? `<button type="button" id="remove" class="danger">${icon('Trash2')}删除</button>` : '<button type="button" id="cancel">取消</button>'}<div class="spacer"></div><button class="primary" id="save">${icon('Save')}保存条目</button></footer></form>`;
    $('strategy').onchange = () => { $('keys').disabled = $('strategy').value === 'constant'; };
    $('strategy').onchange();
    $('entryForm').oninput = e => {
      if (e.target.id === 'target') return;
      dirty = true;
      $('changed').textContent = '未保存';
    };
    const write = (b, fn) => busy(b, async () => {
      if (saving) return;
      saving = true;
      const form = $('entryForm');
      form.inert = true;
      try { await fn(); } finally { form.inert = false; saving = false; }
    }, $('entryError'));
    $('entryForm').onsubmit = e => {
      e.preventDefault();
      write($('save'), async () => {
        const body = { id:item.id, module:section, name:$('name').value.trim(), category:$('category').value,
          uid:$('uid').value.trim(), worldbookName:$('wb').value.trim(), enabled:$('enabled').checked, content:$('content').value,
          strategy:{...item.strategy,type:$('strategy').value,keys:$('keys').value.split(/[,，]/).map(k => k.trim()).filter(Boolean)},
          position:{...item.position,type:$('position').value,order:Number($('order').value)} };
        if (!body.name || (saved && !body.uid)) throw Error('名称和已有 UID 不能为空');
        if (saved) for (const key of Object.keys(counts)) if (Number($(key).value) !== item[key]) body[key] = Number($(key).value);
        const result = await api('admin/worldbook',body);
        items = [result.item,...items.filter(it => it.id !== result.item.id)];
        sync(result.item);
        notify('条目已保存');
      });
    };
    if (!saved) {
      $('cancel').onclick = async () => { if (await canLeave()) edit(items[0]); };
      $('name').focus(); return;
    }
    const reactions = $('reactions');
    api(route(item.id)+'/reactions').then(({reactions:all}) => {
      const list = type => all.filter(r => r.reaction === type).map(r => r.username).join('、') || '无';
      reactions.textContent = `点赞：${list('like')}　举报：${list('report')}`;
    }).catch(e => { reactions.textContent = e.message; });
    $('remove').onclick = async () => {
      if (!await confirmAction('删除条目？', `将永久删除「${item.name}」及其互动记录。`, '删除')) return;
      write($('remove'), async () => {
        await api(route(item.id), undefined, 'DELETE');
        items = items.filter(i => i.id !== item.id);
        sync(items[0]); notify('条目已删除');
      });
    };
    $('transfer').onclick = async () => {
      if (dirty) { $('entryError').textContent = '请先保存当前更改'; return; }
      const targetModule = $('target').value;
      const move = targetModule !== 'worldbook' && section !== 'worldbook';
      if (!await confirmAction(`${move ? '移至' : '复制到'}${sections[targetModule]}？`,
        `「${item.name}」${move ? '将更改审核状态。' : '将保留原条目，可能更新目标分区内的同名条目。'}`, '确认', false)) return;
      write($('transfer'), async () => {
        await api(route(item.id)+'/transfer',{targetModule});
        if (move) { items = items.filter(i => i.id !== item.id); sync(items[0]); }
        notify(`已保存到${sections[targetModule]}`);
      });
    };
  }
  function sync(item) {
    const current = $('books').value;
    const books = [...new Set(items.map(i => i.worldbookName).filter(Boolean))];
    $('books').innerHTML = opts([['','全部世界书'], ...books.map(b => [b,b])], current);
    edit(item);
  }
  async function load(next = section) {
    if (!await canLeave()) return;
    const run = ++generation;
    const data = await api(`admin/worldbook?module=${next}`);
    if (run !== generation || saving) return;
    if (next !== section) { $('query').value = $('books').value = ''; }
    section = next;
    history.replaceState(null,'','/admin/content?module='+section);
    items = data.items;
    $('modules').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.section === section)));
    $('add').hidden = section === 'review';
    sync(items.find(i => i.id === selected?.id) || items[0]);
  }
  $('modules').onclick = e => {
    const next = e.target.closest('[data-section]')?.dataset.section;
    if (next && next !== section) { problem(null); load(next).catch(problem); }
  };
  $('add').onclick = async () => { if (await canLeave()) edit({}); };
  $('query').oninput = $('books').onchange = renderList;
  return () => load();
}

// The API returns each immutable workshop-vocabulary.json list followed by its additions.
const vocabularyKinds = {
  type:{ key:'types', label:'物品类型', icon:'Boxes', base:{道具:10, 装备:13, 饰品:11, 武器:5, 消耗品:8, 材料:9, 纪念品:7, 改造:6, 纹身:6, 生物:6, 特殊:8} },
  tag:{ key:'tagGroups', label:'标签', icon:'Tags', base:{物品:13, 用途:12, 特性:12, 题材:8} },
};
const additionLimit = 20;

function mountVocabulary() {
  let data, kind = 'type', group, stale = false;
  $('tools').innerHTML = '<small id="vocabularyRevision"></small>';
  $('view').innerHTML = `<div class="tabs" id="vocabularyTabs">${Object.entries(vocabularyKinds).map(([key, spec]) =>
    `<button data-kind="${key}" aria-pressed="${key === kind}">${icon(spec.icon)}${spec.label}${badge(Object.keys(spec.base).length)}</button>`).join('')}</div>
    <div class="row" id="vocabularyLegend">${badge('内置')}${badge('已追加','teal')}<small>每组最多追加 ${additionLimit} 个，追加后不可修改或删除。</small></div>
    <div id="vocabularyGroups"></div>
    <dialog id="vocabularyDialog" aria-labelledby="vocabularyTitle"><form id="vocabularyForm">
      <h2 id="vocabularyTitle"></h2>
      <div id="vocabularyCurrent" class="words"></div>
      <label><span class="row"><span id="vocabularyLabel"></span><small id="vocabularyLength"></small></span>
        <input id="vocabularyValue" autocomplete="off" placeholder="1 至 12 个汉字" aria-describedby="vocabularyHint vocabularyError" required autofocus></label>
      <div class="hint" id="vocabularyHint"></div>
      <div id="vocabularyStatus" role="status"></div><div id="vocabularyError" role="alert"></div>
      <footer><button type="button" id="vocabularyCancel">取消</button>
        <button type="button" id="vocabularyRefresh" hidden>${icon('RefreshCw')}刷新词库</button>
        <button class="primary" id="vocabularySubmit">${icon('Plus')}确认追加</button></footer>
    </form></dialog>`;
  const dialog = $('vocabularyDialog'), form = $('vocabularyForm'), input = $('vocabularyValue');
  const words = name => data[vocabularyKinds[kind].key][name];
  const added = name => words(name).length - vocabularyKinds[kind].base[name];
  const quota = name => `已追加 ${added(name)} / ${additionLimit}`;
  const chips = name => words(name).map((value, i) => badge(value, i < vocabularyKinds[kind].base[name] ? '' : 'teal')).join('');

  function render() {
    const spec = vocabularyKinds[kind];
    $('vocabularyRevision').textContent = `词库版本 ${data.revision}`;
    $('vocabularyGroups').innerHTML = Object.keys(spec.base).map(name => {
      const full = added(name) >= additionLimit;
      return `<section class="vocabulary-group"><div class="row"><h2>${name}</h2><small>${quota(name)}</small></div>
        <div class="words">${chips(name)}</div>
        <button data-group="${name}" aria-label="为${name}追加${spec.label}" ${full ? 'disabled' : ''}>${full ? '已满' : icon('Plus')+'追加'}</button></section>`;
    }).join('');
  }
  function accept(result) {
    if (!Number.isSafeInteger(result?.revision) || result.revision < 0) throw Error('词库版本无效，请刷新重试');
    for (const {key, base} of Object.values(vocabularyKinds)) {
      for (const [name, count] of Object.entries(base)) {
        const values = result[key]?.[name];
        if (!Array.isArray(values) || values.length < count || !values.every(value => typeof value === 'string')) {
          throw Error(`「${name}」词库数据不完整，请刷新重试`);
        }
      }
    }
    data = result;
    stale = false;
    render();
  }
  async function refresh() {
    const list = $('vocabularyGroups');
    list.inert = true;
    try { accept(await api('workshop/vocabulary')); }
    finally { list.inert = false; }
  }
  $('vocabularyTabs').onclick = e => {
    const next = e.target.closest('[data-kind]')?.dataset.kind;
    if (!next || next === kind) return;
    kind = next;
    for (const button of $('vocabularyTabs').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.kind === kind));
    if (data) render();
  };

  function validate() {
    const value = input.value;
    const existing = Object.keys(vocabularyKinds[kind].base).find(name => words(name).includes(value));
    const error = stale ? '词库版本已变化，请刷新词库后重新确认。' :
      added(group) >= additionLimit ? '本组已达到追加上限。' :
      value && !/^\p{Unified_Ideograph}{1,12}$/u.test(value) ? '一次只能追加一个名称，限 1 至 12 个汉字。' :
      existing ? `「${existing}」中已有该名称。` : '';
    $('vocabularyLength').textContent = `${[...value].length} / 12`;
    $('vocabularyError').textContent = error;
    $('vocabularySubmit').disabled = !value || !!error;
    $('vocabularySubmit').hidden = stale;
    $('vocabularyRefresh').hidden = !stale;
    return !error && !!value;
  }
  function showGroup() {
    const current = $('vocabularyCurrent');
    current.innerHTML = chips(group);
    $('vocabularyHint').textContent = `${quota(group)}，追加后不可修改或删除。`;
    validate();
    if (!dialog.open) dialog.showModal();
    current.scrollTop = current.scrollHeight;
  }
  $('vocabularyGroups').onclick = e => {
    const button = e.target.closest('[data-group]');
    if (!button || button.disabled) return;
    group = button.dataset.group;
    const label = vocabularyKinds[kind].label;
    $('vocabularyTitle').textContent = `${group} · 追加${label}`;
    $('vocabularyLabel').textContent = `新${label}名称`;
    $('vocabularyStatus').textContent = input.value = '';
    showGroup();
  };
  input.oninput = validate;
  $('vocabularyCancel').onclick = () => dialog.close();
  dialog.oncancel = e => { if (form.inert) e.preventDefault(); };
  async function run(action) {
    if (form.inert) return;
    form.inert = true;
    $('vocabularyStatus').textContent = $('vocabularyError').textContent = '';
    try { await action(); }
    catch (e) {
      if (e.status === 409) { stale = true; validate(); }
      else $('vocabularyError').textContent = e.message;
    } finally { form.inert = false; }
  }
  $('vocabularyRefresh').onclick = () => run(async () => {
    await refresh();
    showGroup();
    $('vocabularyStatus').textContent = `已刷新至词库版本 ${data.revision}。` + ($('vocabularySubmit').disabled ? '' : '请核对后重新确认。');
  });
  form.onsubmit = e => {
    e.preventDefault();
    if (!validate()) return;
    run(async () => {
      const value = input.value;
      accept(await api('admin/workshop/vocabulary', {kind, group, value, expectedRevision:data.revision}));
      dialog.close();
      notify(`已向「${group}」追加「${value}」`);
    });
  };
  return refresh;
}

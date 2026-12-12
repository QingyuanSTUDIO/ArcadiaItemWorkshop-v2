import { $, api, badge, busy, confirmAction, date, empty, esc, icon, notify, problem } from './shell.js';

const sections = { worldbook:'世界书本体', workshop:'创意工坊', review:'审核队列' };
const categories = ['商品','综合商品','生物','药品','改造','特殊改造','装备','武器'];
const counts = {downloadCount:'下载',likeCount:'点赞',reportCount:'举报'};
const opts = (pairs,key) => pairs.map(([v,t]) => `<option value="${esc(v)}" ${key === v ? 'selected' : ''}>${esc(t)}</option>`).join('');
const route = id => 'admin/worldbook/' + encodeURIComponent(id);

export function mount() {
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

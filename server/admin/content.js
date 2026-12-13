import { $, api, badge, busy, confirmAction, date, empty, esc, guardLogout, icon, notify, pager, problem } from './shell.js';
import { editProduct as openProductEditor } from './default-editor.js';

const workshopSections = { workshop:'创意工坊', review:'审核队列' };
const sections = { defaults:'主线道具', resident:'常驻条目', ...workshopSections, delisted:'已下架' };
const categories = ['商品','综合商品','生物','药品','改造','特殊改造','装备','武器'];
const counts = {downloadCount:'下载',likeCount:'点赞',reportCount:'举报'};
const opts = (pairs,key) => pairs.map(([v,t]) => `<option value="${esc(v)}" ${key === v ? 'selected' : ''}>${esc(t)}</option>`).join('');
const route = id => 'admin/worldbook/' + encodeURIComponent(id);
const moderationBadge = status => status === 'delisted' ? badge('已下架','red') : status === 'review' ? badge('待审核','amber') : badge('已发布','teal');
function workshopEntry(entry) {
  try {
    const pack = JSON.parse(entry.content);
    const strings = a => Array.isArray(a) && a.every(s => typeof s === 'string');
    if (pack?.format === 'arcadia-item' && pack.version === 2 && pack.meta?.id && pack.item?.item_type &&
        typeof pack.item.item_name === 'string' && Number.isSafeInteger(pack.meta.revision) &&
        strings(pack.meta.tags) && strings(pack.item.effect) && strings(pack.lore?.keywords) && pack.display &&
        Number.isSafeInteger(pack.meta.point_price) && Number.isSafeInteger(pack.meta.redeem_price)) {
      return {...entry,pack,productLabel:[pack.meta.category, pack.item.item_type, pack.item.quality].join(' · ')};
    }
  } catch { /* Historical workshop entries may be plain text. */ }
  return {...entry,productLabel:entry.category};
}

function workshopBody(entry, pack, module) {
  const old = entry?.pack, {meta,item,lore} = pack;
  const category = categories.includes(meta.category) ? meta.category : meta.category === '饰品' ? '装备' : meta.category === '纹身' ? '改造' : '商品';
  const renamed = old?.item.item_name !== item.item_name;
  const strategy = {type:'selective', ...entry?.strategy};
  if (renamed || JSON.stringify(old?.lore.keywords) !== JSON.stringify(lore.keywords)) {
    strategy.keys = [...new Set([item.item_name,...lore.keywords])];
  }
  return {id:entry?.id, ifUpdatedAt:entry?.updatedAt, module, uid:entry?.uid ?? meta.id,
    worldbookName:entry?.worldbookName ?? '阿卡狄亚网络·万界交易中心', enabled:entry?.enabled ?? false,
    name:renamed || old?.item.item_type !== item.item_type ? `${item.item_type}：${item.item_name}` : entry.name,
    category:old?.meta.category === meta.category ? entry.category : category,
    strategy, position:entry?.position ?? {type:'after_character_definition',order:100}, content:JSON.stringify(pack)};
}

export function mount(me, page) {
  if (page === 'vocabulary') return mountVocabulary();
  const query = new URLSearchParams(location.search).get('module');
  let section = Object.hasOwn(sections, query) ? query : 'defaults';
  let items = [], selected = null, dirty = false, saving = false, generation = 0;
  let defaultOffset = 0, workshopVocabulary;
  $('view').innerHTML = `<div class="tabs" id="modules">${Object.entries(sections).map(([key,label]) => `<button data-section="${key}" aria-pressed="${key === section}">${label}</button>`).join('')}</div><div id="panel"></div>`;
  const canLeave = () => !saving && (!dirty || confirmAction('放弃未保存的更改？','当前条目的编辑内容将丢失。','放弃更改'));
  window.addEventListener('beforeunload', e => { if (dirty || saving) { e.preventDefault(); e.returnValue = ''; } });
  guardLogout({saving:() => saving, dirty:() => dirty, discard:() => { dirty = false; }});
  const write = (b, fn) => busy(b, async () => {
    if (saving) return;
    saving = true;
    const form = $('entryForm');
    form.inert = true;
    try { await fn(); } finally { form.inert = false; saving = false; }
  }, $('entryError'));

  function worldbookPanel() {
    $('panel').innerHTML = `<div class="library workshop"><div class="catalog"><label class="search">${icon('Search')}<input type="search" id="query" aria-label="搜索条目" placeholder="名称、类型、上传者或世界书"></label>
      <div class="row"><strong id="count"></strong><div class="spacer"></div><select id="books" aria-label="世界书筛选"></select></div><div id="entries"></div>
      ${section === 'workshop' ? '<button class="plain" id="addLegacy">新建旧格式条目</button>' : ''}</div>
      <div id="editor"></div></div>`;
    $('query').oninput = $('books').onchange = () => {
      const results = renderList();
      if (!dirty && !saving && !$('editor').querySelector('form') && !results.includes(selected)) edit(results[0]);
    };
    if ($('addLegacy')) $('addLegacy').onclick = async () => { if (await canLeave()) edit({}); };
  }
  function renderList() {
    const term = $('query').value.trim().toLowerCase();
    const results = items.filter(i => (!$('books').value || i.worldbookName === $('books').value) &&
      [i.name,i.authorName,i.worldbookName,i.productLabel,i.pack?.item.item_name,i.pack?.meta.tags.join(' ')].join(' ').toLowerCase().includes(term));
    $('count').textContent = `${results.length} 个条目`;
    $('entries').innerHTML = results.map((i,index) => `<button data-pick="${index}" aria-pressed="${selected?.id === i.id}">
      <span class="row"><b>${esc(i.name || '未命名')}</b>${moderationBadge(i.moderationStatus)}</span>
      <small>${esc(i.productLabel)} · ${esc(i.authorName || '系统')}</small></button>`).join('') || empty('暂无匹配条目');
    $('entries').onclick = async event => {
      const b = event.target.closest('[data-pick]');
      if (b && await canLeave()) {
        edit(results[b.dataset.pick]);
        if (matchMedia('(max-width:740px)').matches) $('editor').scrollIntoView({block:'start'});
      }
    };
    return results;
  }
  function saveResult(result) {
    const item = workshopEntry(result.item);
    items = [item,...items.filter(it => it.id !== item.id)];
    $('query').value = $('books').value = '';
    sync(item);
    notify('条目已保存');
  }
  function editWorkshop(entry) {
    const previous = selected;
    selected = entry;
    dirty = false;
    renderList();
    openProductEditor({pack:entry?.pack,username:me.username,vocabulary:workshopVocabulary,write,
      detail:pack => productDetail(pack,true,entry || {authorName:me.username,moderationStatus:'published'}),
      onChange:() => { dirty = true; },
      onCancel:async () => { if (await canLeave()) edit(previous); },
      saveWorkshop:async pack => saveResult(await api('admin/worldbook',workshopBody(entry,pack,section))),
    });
  }
  function edit(item, advanced=false) {
    selected = item;
    dirty = false;
    renderList();
    if (!item) { $('editor').innerHTML = empty('暂无选中条目'); return; }
    if (item.pack && !advanced) {
      $('editor').innerHTML = `<div id="entryForm">${productDetail(item.pack,false,item)}
        <div id="entryError" role="alert"></div><footer class="workshop-actions">
        <button id="remove" class="danger">${icon('Trash2')}删除</button><div class="spacer"></div>
        ${section !== 'delisted' ? '<button id="delist" class="danger">下架</button>' : ''}
        <button id="transfer">${section === 'workshop' ? '移入审核' : '重新上架'}</button></footer></div>`;
      $('editWorkshop').onclick = () => editWorkshop(item);
      $('advanced').onclick = () => edit(item,true);
      bindManagement(item);
      return;
    }
    const saved = !!item.id;
    const keys = Array.isArray(item.strategy?.keys) ? item.strategy.keys.join('，') : '';
    const input = (name, title, value, attrs='') => `<label>${title}<input id="${name}" value="${esc(value)}" ${attrs}></label>`;
    $('editor').innerHTML = `<form id="entryForm">
      <div class="row"><h2>${saved ? '编辑条目' : '新建条目'}</h2><small id="changed"></small><div class="spacer"></div><label class="row"><input id="enabled" type="checkbox" ${item.enabled !== false ? 'checked' : ''}>世界书默认启用</label></div>
      <div class="fields">${input('name','条目名称',item.name,'required maxlength="200"')}<label>兼容分类<select id="category">${opts(categories.map(c => [c,c]),item.category)}</select></label>
      ${input('wb','世界书名称',item.worldbookName)}${input('uid','UID',item.uid, saved ? 'required' : 'placeholder="自动分配"')}
      <label>触发方式<select id="strategy">${opts([['selective','绿灯 · 关键词'],['constant','蓝灯 · 始终启用']],item.strategy?.type)}</select></label>${input('keys','触发关键词',keys,'placeholder="用逗号分隔"')}
      ${input('position','插入位置',item.position?.type)}${input('order','顺序',item.position?.order ?? 0,'type="number" step="1"')}</div>
      <label>${advanced ? '原始商品包 · 修改后请核对格式' : '条目内容'}<textarea id="content" rows="7" maxlength="20000">${esc(item.content)}</textarea></label>
      ${saved ? `<details><summary>上传信息与互动数据</summary><p>${esc(item.authorName || '系统')} · ${esc(item.authorId || '无作者 ID')}<br>创建 ${date(item.createdAt)} · 更新 ${date(item.updatedAt)}</p>
      <div class="fields stats">${Object.entries(counts).map(([k,v]) => input(k,v,item[k],'type="number" min="0" step="1" required')).join('')}</div><p id="reactions">加载中…</p></details>
      <div class="row separated"><select id="target" aria-label="目标分区">${opts(Object.entries(workshopSections).filter(([k]) => k === (section === 'workshop' ? 'review' : 'workshop')))}</select><button type="button" id="transfer">${icon('Layers3')}保存到分区</button>${section !== 'delisted' ? '<button type="button" class="danger" id="delist">下架</button>' : ''}</div>` : ''}
      <div id="entryError" role="alert"></div><footer>${saved ? `<button type="button" id="remove" class="danger">${icon('Trash2')}删除</button>` : '<button type="button" id="cancel">取消</button>'}<div class="spacer"></div><button class="primary" id="save">${icon('Save')}保存条目</button></footer></form>`;
    $('strategy').onchange = () => { $('keys').disabled = $('strategy').value === 'constant'; };
    $('strategy').onchange();
    $('entryForm').oninput = e => {
      if (e.target.id === 'target') return;
      dirty = true;
      $('changed').textContent = '未保存';
    };
    $('entryForm').onsubmit = e => {
      e.preventDefault();
      write($('save'), async () => {
        const body = { id:item.id, ifUpdatedAt:item.updatedAt, module:section, name:$('name').value.trim(), category:$('category').value,
          uid:$('uid').value.trim(), worldbookName:$('wb').value.trim(), enabled:$('enabled').checked, content:$('content').value,
          strategy:{...item.strategy,type:$('strategy').value,keys:$('keys').value.split(/[,，]/).map(k => k.trim()).filter(Boolean)},
          position:{...item.position,type:$('position').value,order:Number($('order').value)} };
        if (!body.name || (saved && !body.uid)) throw Error('名称和已有 UID 不能为空');
        if (saved) for (const key of Object.keys(counts)) if (Number($(key).value) !== item[key]) body[key] = Number($(key).value);
        saveResult(await api('admin/worldbook',body));
      });
    };
    if (!saved) {
      $('cancel').onclick = async () => { if (await canLeave()) edit(items[0]); };
      $('name').focus(); return;
    }
    if (advanced) {
      $('remove').outerHTML = '<button type="button" id="cancel">返回详情</button>';
      $('cancel').onclick = async () => { if (await canLeave()) edit(item); };
      $('editor').scrollIntoView({block:'start'});
    }
    bindManagement(item);
  }
  function bindManagement(item) {
    const reactions = $('reactions');
    const details = reactions.closest('details');
    details.ontoggle = () => {
      if (!details.open) return;
      details.ontoggle = null;
      api(route(item.id)+'/reactions').then(({reactions:all}) => {
        const list = type => all.filter(r => r.reaction === type).map(r => r.username).join('、') || '无';
        reactions.textContent = `点赞：${list('like')}　点踩：${list('dislike')}　举报：${list('report')}`;
      }).catch(e => { reactions.textContent = e.message; });
    };
    if ($('remove')) $('remove').onclick = async () => {
      if (!await confirmAction('删除条目？', `将永久删除「${item.name}」及其互动记录。`, '删除')) return;
      write($('remove'), async () => {
        await api(route(item.id), undefined, 'DELETE');
        items = items.filter(i => i.id !== item.id);
        sync(items[0]); notify('条目已删除');
      });
    };
    const transfer = async (button,targetModule) => {
      if (dirty) { $('entryError').textContent = '请先保存当前更改'; return; }
      const delist = targetModule === 'delisted';
      if (!await confirmAction(delist ? '下架道具？' : `移至${sections[targetModule]}？`, `「${item.name}」` + (delist ? '将从交易中心隐藏，已收录的兑换权仍可使用。' : '将更改审核状态。'), '确认', delist)) return;
      write(button, async () => {
        await api(route(item.id)+'/transfer',{targetModule});
        items = items.filter(i => i.id !== item.id);
        sync(items[0]);
        notify(`已保存到${sections[targetModule]}`);
      });
    };
    $('transfer').onclick = e => transfer(e.currentTarget, section === 'workshop' ? 'review' : 'workshop');
    if ($('delist')) $('delist').onclick = e => transfer(e.currentTarget,'delisted');
  }
  function sync(item) {
    const current = $('books').value;
    const books = [...new Set(items.map(i => i.worldbookName).filter(Boolean))];
    $('books').innerHTML = opts([['','全部世界书'], ...books.map(b => [b,b])], current);
    const matches = renderList();
    edit(matches.includes(item) ? item : matches[0]);
  }

  function catalogPanel(version, intro, hint, search = '') {
    $('panel').innerHTML = `<p class="catalog-hint" id="catalogHint">${icon('Info')}<span>${intro}<span>${hint}</span></span></p>
      <div class="library ${section}"><div class="catalog">
        ${search ? `<label class="search">${icon('Search')}<input type="search" id="query" aria-label="${search}" placeholder="${search}"></label>` : ''}
        <div class="row"><strong id="count"></strong><small id="catalogVersion">目录版本 ${esc(version)}</small></div>
        <div id="entries"></div><div id="pages"></div>
      </div><div id="editor"></div></div>`;
  }

  function showResidents(data, id, draft) {
    const rows = data.items;
    catalogPanel(data.version, '内置两条脚本种子，更新需玩家手动确认。', '默认开关仅用于新增，更新保留本地开关。',
      rows.length > 5 ? '搜索常驻条目' : '');
    $('count').textContent = `共 ${rows.length} 条`;
    const list = $('entries');
    list.innerHTML = rows.map((item, i) => `<button data-pick="${i}">
      <span class="row"><b>${esc(item.name)}</b>${['intro','slots'].includes(item.id) ? badge('脚本种子','teal') : ''}</span>
      <small>顺序 ${esc(item.order)} · 默认${item.enabled ? '开启' : '关闭'}</small></button>`).join('') || empty('暂无常驻条目');
    if ($('query')) $('query').oninput = () => {
      const term = $('query').value.trim().toLowerCase();
      for (const b of list.children) b.hidden = !rows[b.dataset.pick].name.toLowerCase().includes(term);
      $('count').textContent = term ? `匹配 ${list.querySelectorAll('button:not([hidden])').length} / ${rows.length} 条` : `共 ${rows.length} 条`;
    };
    function pick(item, values) {
      selected = item;
      dirty = !!values;
      for (const button of list.querySelectorAll('button')) button.setAttribute('aria-pressed', String(rows[button.dataset.pick] === item));
      if (!item) { $('editor').innerHTML = empty('请选择或新建条目'); return; }
      editResident(item, values || item, data);
    }
    list.onclick = async e => {
      const b = e.target.closest('[data-pick]');
      if (b && rows[b.dataset.pick] !== selected && await canLeave()) pick(rows[b.dataset.pick]);
    };
    const initial = rows.find(i => i.id === id) || rows[0];
    $('add').onclick = async () => {
      if (!await canLeave()) return;
      const previous = selected?.id ? selected : initial;
      pick({name:'', content:'', enabled:true, order:100});
      $('cancel').onclick = async () => { if (await canLeave()) pick(previous); };
      $('name').focus();
    };
    pick(initial, draft);
    const active = list.querySelector('[aria-pressed=true]');
    if (active) list.scrollTop = active.offsetTop - list.offsetTop + active.offsetHeight - list.clientHeight;
  }

  function editResident(item, values, data) {
    const saved = !!item.id;
    $('editor').innerHTML = `<form id="entryForm" class="resident-form" novalidate>
      <div class="row"><h2>${saved ? '编辑' : '新建'}常驻条目</h2>${saved ? badge('修订 '+item.revision) : ''}
        <label class="row default-switch">默认启用<input id="enabled" type="checkbox" role="switch" aria-describedby="catalogHint" ${values.enabled ? 'checked' : ''}></label></div>
      <div class="fields"><label>条目名称<input id="name" required autocomplete="off" placeholder="单行，最多 80 个字符" value="${esc(values.name)}"></label>
        <label>顺序<input id="order" type="number" inputmode="numeric" min="0" max="9999" step="1" required value="${esc(values.order)}"></label></div>
      <div class="row resident-label"><label for="content">条目内容</label>${badge('蓝灯','blue')}<small>固定在角色定义后</small><small id="contentLength"></small></div>
      <textarea id="content" rows="10" aria-describedby="contentLength entryError" required placeholder="输入纯文本，不支持宏"></textarea>
      <footer><div id="entryError" role="alert"></div>
        ${saved ? '' : '<button type="button" id="cancel">取消</button>'}<small id="changed" role="status"></small><div class="spacer"></div>
        <button type="button" id="reviewResident" hidden>${icon('RefreshCw')}核对新版</button>
        <button id="save" class="primary">${icon('Save')}保存到服务器</button></footer>
    </form>`;
    const form = $('entryForm'), save = $('save'), review = $('reviewResident'), error = $('entryError');
    $('content').value = values.content;
    const read = () => ({name:$('name').value.trim(), content:$('content').value, enabled:$('enabled').checked, order:$('order').valueAsNumber});
    function validate() {
      const values = read();
      const size = [...values.content].length;
      $('contentLength').textContent = `${size} / 6000`;
      $('changed').textContent = dirty ? '未保存' : '';
      const message = residentError(values, size);
      if (review.hidden) error.textContent = dirty ? message : '';
      save.disabled = !!message || !dirty;
      return !message && dirty;
    }
    form.oninput = () => { dirty = true; validate(); };
    validate();
    form.onsubmit = e => {
      e.preventDefault();
      if (!review.hidden || !validate()) return;
      write(save, async () => {
        const body = {...read(), expectedRevision:saved ? item.revision : 0};
        if (saved) body.id = item.id;
        try {
          const result = await api('resident-entries', body);
          const rows = data.items.filter(i => i.id !== result.item.id);
          rows.push(result.item);
          rows.sort((a,b) => b.order - a.order || (a.id < b.id ? -1 : 1));
          showResidents({version:result.version,items:rows}, result.item.id);
          notify('常驻条目已保存到服务器');
        } catch (e) {
          if (saved && e.status === 409 && !/同名|重名/.test(e.message)) {
            save.hidden = true;
            review.hidden = false;
            throw Error('服务器上的条目已更新。草稿已保留，请核对新版。');
          }
          throw e;
        }
      });
    };
    review.onclick = () => write(review, async () => {
      const latest = await api('resident-entries');
      const fresh = latest.items.find(i => i.id === item.id);
      if (!fresh) throw Error('找不到原条目。草稿已保留，请刷新核对。');
      const draft = read();
      const choice = await compareResident(item.revision, draft, fresh);
      if (choice === 'draft' || choice === 'server') showResidents(latest, item.id, choice === 'draft' ? draft : null);
      else error.textContent = '草稿已保留，请核对新版后再保存。';
    });
  }

  function showDefaults({items, total, version, limit, offset}, vocabulary, focusId = selected?.meta?.id) {
    defaultOffset = offset;
    dirty = false;
    let editing = false;
    const paged = items.length < total;
    catalogPanel(version, '主线道具与酒馆终端共用同一目录。', '发布后，玩家可在兑换中心更新已有道具。',
      (paged ? '本页' : '') + '名称、种类、类型、作者或 ID');
    if (paged) {
      $('pages').innerHTML = pager(offset, limit, total);
      $('prev').onclick = () => load('defaults', offset - limit).catch(problem);
      $('next').onclick = () => load('defaults', offset + limit).catch(problem);
    }
    const list = $('entries');
    const editor = $('editor');
    let matches = [];
    function highlight() {
      for (const b of list.querySelectorAll('[data-pick]')) b.setAttribute('aria-pressed',String(matches[b.dataset.pick] === selected));
    }
    function pick(pack) {
      selected = pack;
      editing = dirty = false;
      highlight();
      editor.innerHTML = pack ? productDetail(pack) : empty(total ? '请选择主线道具' : '点击「新建主线道具」开始创作');
      if (pack) $('editDefault').onclick = () => editProduct(pack);
    }
    function editProduct(pack) {
      const previous = selected;
      selected = pack;
      editing = true;
      dirty = false;
      highlight();
      openProductEditor({pack, vocabulary, username:me.username, detail:productDetail, write,
        onChange:() => { dirty = true; },
        onCancel:async () => { if (await canLeave()) pick(matches.includes(previous) ? previous : matches[0]); },
        onPublished:async result => {
          dirty = false;
          const id = result.item.meta.id;
          try {
            let fresh = await readDefaults(0, () => true, total > 500 || (total === 500 && !pack) ? id : null);
            if (fresh.total > 500 && !fresh.items.some(p => p.meta.id === id)) fresh = await readDefaults(0, () => true, id);
            const posted = fresh.items.find(p => p.meta.id === id);
            if (!posted || posted.meta.revision < result.item.meta.revision) throw Error('未能定位新版本');
            showDefaults(fresh, vocabulary, id);
            notify(`已发布「${result.item.item.item_name}」· 修订 ${result.item.meta.revision}`);
          } catch (e) {
            // The POST succeeded. Never invite a duplicate publication on a failed refresh.
            pick(result.item);
            problem(Error(`已发布，但目录刷新失败。请刷新核对，无需重复提交。${e.message}`));
          }
        },
      });
    }
    $('add').onclick = async () => { if (await canLeave()) editProduct(null); };
    list.onclick = async e => {
      const b = e.target.closest('[data-pick]');
      if (b && await canLeave()) pick(matches[b.dataset.pick]);
    };
    function render() {
      const terms = $('query').value.toLowerCase().trim().split(/\s+/);
      matches = items.filter(({meta, item}) => {
        const text = [item.item_name, meta.category, item.item_type, meta.author, meta.id, item.quality].join(' ').toLowerCase();
        return terms.every(term => text.includes(term));
      });
      $('count').textContent = terms[0] ? `匹配 ${matches.length} / ${total} 件` : `共 ${total} 件`;
      list.innerHTML = matches.map(({item,meta}, i) => `<button data-pick="${i}">
        <span class="row"><b>${esc(item.item_name)}</b>${badge(item.quality,'iris')}</span>
        <small>${esc(meta.category)} · ${esc(item.item_type)} · ${esc(meta.redeem_price)} 狄隆 / 次</small></button>`).join('') || empty(total ? '没有匹配的道具' : '暂无已推送的道具');
      if (editing) highlight();
      else pick(matches.find(p => p.meta.id === (focusId || selected?.meta.id)) || matches[0]);
      list.scrollTop = 0;
    }
    $('query').oninput = render;
    render();
    if (focusId) {
      const b = list.querySelector('[aria-pressed=true]');
      if (b) list.scrollTop = b.getBoundingClientRect().top - list.getBoundingClientRect().top;
      focusId = null;
    }
  }

  async function load(next = section, offset = next === section ? defaultOffset : 0) {
    if (!await canLeave()) return;
    const run = ++generation;
    $('panel').inert = $('tools').inert = true;
    try {
      const data = next === 'defaults' ? await Promise.all([readDefaults(offset, () => run === generation), api('workshop/vocabulary')])
        : next === 'resident' ? await api('resident-entries') : await Promise.all([api(`admin/worldbook?module=${next}`),api('workshop/vocabulary')]);
      if (run !== generation) return;
      const changed = next !== section;
      if (changed) selected = null;
      section = next;
      history.replaceState(null,'','/admin/content?module='+section);
      $('modules').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.section === section)));
      $('tools').innerHTML = ['review','delisted'].includes(section) ? '' : `<button class="primary" id="add">${icon('Plus')}${section === 'defaults' ? '新建主线道具' : section === 'workshop' ? '新建工坊道具' : '新建条目'}</button>`;
      if (section === 'defaults') return showDefaults(...data);
      if (section === 'resident') return showResidents(data, selected?.id);
      if (changed || !$('books')) worldbookPanel();
      if ($('add')) $('add').onclick = async () => { if (await canLeave()) editWorkshop(null); };
      workshopVocabulary = data[1];
      items = data[0].items.map(workshopEntry);
      sync(items.find(i => i.id === selected?.id) || items[0]);
    } catch (error) {
      if (run === generation) throw error;
    } finally {
      if (run === generation) $('panel').inert = $('tools').inert = false;
    }
  }
  $('modules').onclick = e => {
    const next = e.target.closest('[data-section]')?.dataset.section;
    if (next && next !== section) { problem(null); load(next).catch(problem); }
  };
  return () => load();
}

function residentError({name, content, order}, size) {
  if (!name || [...name].length > 80 || /[\p{Cc}\u2028\u2029]/u.test(name)) return '名称须为 1 至 80 个字符的单行文本。';
  if (!Number.isInteger(order) || order < 0 || order > 9999) return '顺序须为 0 至 9999 的整数。';
  if (!content.trim() || size > 6000) return '内容不能为空，最多 6000 个字符。';
  if ([name,content].some(text => /\{\{|\}\}/.test(text))) return '名称和内容不支持宏，请移除 {{ 或 }}。';
  if ([name,content].some(text => /[\p{Cs}\u2028\u2029<>]|javascript\s*:|\bon(?:error|load|click|mouseover)\s*=/iu.test(text)) ||
      /\p{Cc}/u.test(content.replace(/\n/g,''))) return '请使用纯文本，不含标签、脚本或控制字符。';
  return '';
}

function compareResident(revision, draft, fresh) {
  const preview = (label, item) => `<section><strong>${esc(label)}</strong><b>${esc(item.name)}</b>
    <small>顺序 ${esc(item.order)} · 默认${item.enabled ? '开启' : '关闭'}</small><p tabindex="0">${esc(item.content)}</p></section>`;
  const dialog = document.createElement('dialog');
  dialog.id = 'residentConflict';
  dialog.setAttribute('aria-labelledby','compareTitle');
  dialog.innerHTML = `<form method="dialog"><h2 id="compareTitle">核对常驻条目</h2>
    <div class="compare">${preview('我的草稿 · 基于修订 '+revision, draft)}${preview('服务器 · 修订 '+fresh.revision, fresh)}</div>
    <p>载入新版会放弃草稿。保留草稿后，需再次保存才会覆盖服务器上的版本。</p>
    <footer><button value="cancel" autofocus>取消</button><button value="server">载入新版</button><button class="primary" value="draft">保留草稿</button></footer></form>`;
  document.body.append(dialog);
  dialog.showModal();
  return new Promise(resolve => { dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue); }; });
}

// Search small catalogs across pages. Larger ones stay browsable without an unbounded download.
async function readDefaults(offset, current, locate = null) {
  const page = start => api(`default-items?limit=50&offset=${start}`);
  const data = locate ? await api('default-items?locate='+encodeURIComponent(locate)) : await page(offset);
  if (data.offset || data.total > 500) return data;
  while (data.items.length < data.total && current()) {
    const next = await page(data.items.length);
    if (next.version !== data.version || next.total !== data.total || next.offset !== data.items.length || !next.items.length) {
      throw Error('主线道具库已变化，请刷新后重试。');
    }
    data.items.push(...next.items);
  }
  return data;
}

function infoRows(pairs) {
  return pairs.filter(([,value]) => value || value === 0).map(([label,value]) =>
    `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('');
}

function workshopInfo(entry, pack) {
  const trigger = entry.strategy?.type === 'constant' ? '蓝灯 · 始终启用' : '绿灯 · 关键词';
  const keys = Array.isArray(entry.strategy?.keys) ? entry.strategy.keys.join('、') : '';
  return `<details id="workshopActivity"><summary>上传与互动记录</summary><dl class="product-copy">${infoRows([
    ['上传账号',entry.authorName || '系统'],['账号 ID',entry.authorId],['创建时间',date(entry.createdAt)],['更新时间',date(entry.updatedAt)],
  ])}</dl><p id="reactions">加载中…</p></details>
  <details id="workshopMeta"><summary>世界书参数</summary><dl class="product-copy">${infoRows([
    ['世界书',entry.worldbookName],['条目',entry.name],['UID',entry.uid],['道具 ID',pack.meta.id],['兼容分类',entry.category],
    ['默认启用',entry.enabled ? '是' : '否'],['触发方式',trigger],['触发关键词',keys],['插入位置',entry.position?.type],['顺序',entry.position?.order],
  ])}</dl></details>
  <details id="workshopRaw"><summary>原始商品包 · JSON</summary>
    <pre tabindex="0">${esc(JSON.stringify(pack,null,2))}</pre><button id="advanced">高级编辑 · 原文、世界书与统计</button></details>`;
}

function productDetail(pack, preview = false, entry = null) {
  const {meta,item,lore,display} = pack;
  const attributes = infoRows([['部位',item.slot],['外观',item.form],['穿戴状态',item.wear_state],['耐久',item.durability],
    ['属性',item.item_attr],['来历',item.origin],['原世界价格',item.price]]);
  const copy = infoRows([['触发词',[...new Set([item.item_name,...lore.keywords])].join('、')],['使用方法',lore.mechanism_usage],['使用场景',lore.scenarios],
    ['安全覆盖',lore.safety_override],['AI 指令',lore.ai_directive],['背景',lore.background],['用法',lore.usage],['机制',lore.mechanism],['限制',lore.limitations]]);
  const publishing = infoRows([['作品署名',entry && meta.author !== entry.authorName ? meta.author : ''],['封面',display.cover],['作者留言',display.author_note]]);
  const prices = entry ? [['兑换权价格',`${meta.point_price} 狄隆`],['单次兑换价',`${meta.redeem_price} 狄隆`]] : [['每次价格',`${meta.redeem_price} 狄隆`]];
  const facts = [['物品种类',meta.category],['物品类型',item.item_type],['数量',`${item.quantity} ${item.unit}`],['来源世界',meta.world || '未指定'],
    ...prices,entry ? ['上传者',entry.authorName || '系统'] : ['作者',meta.author || '未署名'],['修订号',meta.revision]];
  if (!entry) facts.push(['道具 ID',meta.id]);
  return `<section id="${entry ? 'workshopDetail' : 'defaultDetail'}" class="product-detail">
    <div class="row product-title"><h2>${esc(item.item_name)}</h2>${badge(item.quality,'iris')}${entry ? moderationBadge(entry.moderationStatus) : ''}<div class="spacer"></div>${preview ? badge(entry ? '保存预览' : '发布预览','amber') : `<button type="button" id="${entry ? 'editWorkshop' : 'editDefault'}">${icon('Pencil')}编辑道具</button>`}</div>
    ${display.summary ? `<p class="hint">${esc(display.summary)}</p>` : ''}
    <dl class="product-facts">${infoRows(facts)}</dl>
    ${entry?.id ? `<div class="row workshop-stats"><span>下载 ${esc(entry.downloadCount)}</span><span>点赞 ${esc(entry.likeCount)}</span><span>点踩 ${esc(entry.dislikeCount)}</span><span>举报 ${esc(entry.reportCount)}</span></div>` : ''}
    ${meta.tags.length ? `<div class="row product-tags">${meta.tags.map(t => badge(t,'teal')).join('')}</div>` : ''}
    <h3>道具效果</h3>${item.effect.length ? `<ul>${item.effect.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` : '<small>暂无效果</small>'}
    ${attributes ? `<dl class="product-copy">${attributes}</dl>` : ''}
    ${copy ? `<details open><summary>AI 须知</summary><dl class="product-copy">${copy}</dl></details>` : ''}
    ${publishing ? `<details open><summary>发布信息</summary><dl class="product-copy">${publishing}</dl></details>` : ''}
    ${entry && !preview ? workshopInfo(entry,pack) : ''}
  </section>`;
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

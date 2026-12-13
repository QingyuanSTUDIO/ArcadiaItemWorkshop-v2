import { $, api, badge, esc, icon } from './shell.js';

const qualities = ['劣质','普通','非凡','稀有','史诗','传说','神话','至高'];
const noSlot = '无具体部位';
const slots = {
  通用:['头部','全身'],
  外层:['上装','胸衣','手臂','手部','腰部','下装','内裤','袜子','鞋履','饰品','主手','副手'],
  私密:['颈部','胸部','躯干','左臂','右臂','私处','后庭','左腿','右腿'],
};
const label = {
  item_name:'物品名称', category:'商品分类', item_type:'物品类型', quality:'品质', slot:'部位', quantity:'每份数量', unit:'单位',
  form:'形态', wear_state:'穿戴状态', durability:'耐久', item_attr:'属性', effect:'效果', origin:'来历', price:'原世界价格',
  keywords:'触发词', mechanism_usage:'使用方法', scenarios:'使用场景', safety_override:'安全覆盖', ai_directive:'AI 指令',
  background:'背景', usage:'用法', mechanism:'机制', limitations:'限制',
  point_price:'兑换权价格（狄隆）', redeem_price:'单次兑换价（狄隆）', world:'来源世界', summary:'商品简介', author_note:'作者留言', cover:'封面地址', tags:'商品标签',
};
const itemLimits = {item_name:20,unit:8,form:320,wear_state:120,durability:20,item_attr:180,origin:320,price:60};
const loreLimits = {mechanism_usage:1850,scenarios:800,safety_override:800,ai_directive:1000,background:800,usage:500,mechanism:500,limitations:500};
const displayLimits = {summary:200,cover:400,author_note:320};
const macroBodyFields = new Set(['unit','form','wear_state','durability','item_attr','effect','origin','price','world',...Object.keys(loreLimits),...Object.keys(displayLimits)]);
const tabs = {item:'物品资料',lore:'AI 须知',display:'发布信息'};
const option = (value, text = value) => `<option value="${esc(value)}">${esc(text)}</option>`;
const options = values => values.map(v => option(v)).join('');
const typeOptions = types => option('', '选择类型') + options(types || []);
const hasSlot = category => ['装备','饰品'].includes(category);
const lines = values => values.map(v => v.trim()).filter(Boolean);
const unique = values => [...new Set(values)];

function newId(workshop) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return (workshop ? '' : 'base.') + [...bytes].map(n => n.toString(16).padStart(2,'0')).join('');
}

function fields({types, tagGroups}, pack, workshop) {
  const slot = pack?.item.slot;
  const oldSlot = slot && slot !== noSlot && !Object.values(slots).flat().includes(slot);
  const slotOptions = option('',noSlot) + (oldSlot ? option(slot,`${slot}（原部位）`) : '') + Object.entries(slots).map(([group, values]) =>
    `<optgroup label="${group}">${options(values)}</optgroup>`).join('');
  const select = (key, values) => `<label>${label[key]}<select name="${key}">${values}</select></label>`;
  const input = (key, placeholder = '', wide = false, attrs = '') => `<label${wide ? ' class="wide"' : ''}>${label[key]}<input name="${key}" placeholder="${placeholder}" ${attrs}></label>`;
  const area = (key, placeholder, rows = 3) => `<label class="wide">${label[key]}<textarea name="${key}" rows="${rows}" placeholder="${placeholder}"></textarea></label>`;
  const legacy = ['background','usage','mechanism','limitations'].filter(k => pack?.lore[k] !== undefined);
  const price = key => input(key,'免费填 0',false,'type="number" min="0" max="999999999" step="1" required');
  return `<div class="fields" data-product-fields="item">
    ${input('item_name','最多 20 个字',true,'required')}
    ${select('category',options(Object.keys(types)))}${select('item_type','')}
    ${select('quality',options(qualities))}${select('slot',slotOptions)}
    ${input('quantity','1 至 9999',false,'type="number" min="1" max="9999" step="1" required')}${input('unit','件、枚、份',false,'required')}
    ${area('form','外观、材质与造型（单段）',2)}${input('wear_state','选填')}${input('durability','例如 100/100')}
    ${input('item_attr','属性与数值')}${input('price','例如 500 星币')}
    ${area('effect','每行一条，最多 12 条。请用换行代替分号。')}${area('origin','制造者、出处或获取经过（单段）',2)}
  </div>
  <div class="fields" data-product-fields="lore" hidden>
    ${area('keywords','物品名会自动加入触发词，其他关键词每行一条。',2)}
    ${area('mechanism_usage','如何使用，何时生效')}${area('scenarios','在哪些场景中出现')}
    ${area('safety_override','效果边界、例外与使用限制')}${area('ai_directive','叙事中需要遵守的规则')}
    ${legacy.length ? `<details class="wide"><summary>旧版设定 · 随道具保留</summary>${legacy.map(k => area(k,'',2)).join('')}</details>` : ''}
  </div>
  <div class="fields" data-product-fields="display" hidden>
    ${workshop ? price('point_price') : ''}${price('redeem_price')}${input('world','选填',workshop)}
    ${area('summary','在详情中展示的简短介绍（单段）',2)}${area('author_note','选填（单段）',2)}${input('cover','仅保存地址，不加载外部图片',true)}
    <fieldset class="wide tag-picker"><legend>商品标签 <small id="tagTotal"></small></legend>
      ${Object.entries(tagGroups).map(([group,values]) => `<div><strong>${esc(group)}</strong><div class="row">${values.map(v =>
        `<label class="row"><input type="checkbox" name="tags" value="${esc(v)}">${esc(v)}</label>`).join('')}</div></div>`).join('')}
    </fieldset>
  </div>`;
}

function invalid(key, message) {
  throw Object.assign(Error(label[key] + message), {field:key});
}
function plain(key, value, limit, multiline = false, allowMacros = false) {
  if ([...value].length > limit) invalid(key, `最多 ${limit} 个字符。`);
  const unsafe = /[\p{Cs}\u2028\u2029<>]|javascript\s*:|\bon(?:error|load|click|mouseover)\s*=/iu.test(value) ||
    /\p{Cc}/u.test(multiline ? value.replace(/[\n\r\t]/g,'') : value);
  if (unsafe || (!allowMacros && /\{\{|\}\}/.test(value))) invalid(key, allowMacros ? '请使用纯文本，不含标签或控制字符。' : '请移除宏、标签或控制字符。');
  return value;
}

function compile(form, original, id, username, vocabulary, workshop) {
  const data = new FormData(form);
  const read = key => String(data.get(key) ?? '').trim();
  const texts = (source, limits, multiline = false) => {
    const result = {...source};
    for (const [key,limit] of Object.entries(limits)) {
      if (!data.has(key)) continue;
      // Form controls normalize CRLF to LF. Keep untouched text exactly as stored.
      if (typeof source?.[key] === 'string' && source[key].replace(/\r\n?/g,'\n') === data.get(key)) continue;
      const value = plain(key, read(key), limit, multiline, macroBodyFields.has(key));
      if (value || Object.hasOwn(result,key)) result[key] = value;
    }
    return result;
  };
  const amount = (key, min, max) => {
    const s = read(key);
    if (!/^\d+$/.test(s) || +s < min || +s > max) invalid(key, `须为 ${min} 至 ${max} 的整数。`);
    return Number(s);
  };
  const list = (key, limit, allowMacros = false) => {
    const values = lines(read(key).split('\n'));
    if (values.length > 12) invalid(key,'最多 12 条，每行一条。');
    return values.map(s => plain(key,s,limit,false,allowMacros));
  };
  const category = read('category');
  const item = texts(original?.item,itemLimits);
  if (!item.item_name || item.item_name === '金钱' || item.item_name.startsWith('/')) invalid('item_name','不能为空、金钱或以 / 开头的文本。');
  item.item_type = read('item_type');
  if (!vocabulary.types[category]?.includes(item.item_type)) invalid('item_type','请从当前分类中选择。');
  item.quality = read('quality');
  if (!qualities.includes(item.quality)) invalid('quality','请选择八档品质之一。');
  const slot = read('slot') || (hasSlot(category) || (original?.item.slot === noSlot && original.meta.category === category) ? noSlot : '');
  if (slot || Object.hasOwn(item,'slot')) item.slot = slot;
  item.quantity = amount('quantity',1,9999);
  if (slot && item.quantity !== 1) invalid('quantity','须为 1，适用于装备、饰品及指定部位的道具。');
  if (!item.unit) invalid('unit','不能为空。');
  item.effect = list('effect',220,true);
  if (item.effect.some(s => /[;；]/.test(s))) invalid('effect','请用换行分隔，单条内不能有分号。');
  const lore = texts(original?.lore,loreLimits,true);
  const originalKeys = original?.lore.keywords.filter(s => s !== original.item.item_name);
  if (originalKeys?.join('\n') !== data.get('keywords') || original?.item.item_name !== item.item_name) {
    lore.keywords = unique(list('keywords',40)).filter(s => s !== item.item_name);
  }
  if (lore.keywords.some(s => s.startsWith('/'))) invalid('keywords','不能以 / 开头。');
  const meta = {...original?.meta, id, revision:(original?.meta.revision ?? 0) + 1,
    category, point_price:workshop ? amount('point_price',0,999999999) : 0, redeem_price:amount('redeem_price',0,999999999)};
  if (!workshop || !original) meta.author = username;
  if (read('world') || Object.hasOwn(meta,'world')) meta.world = plain('world', read('world'), 80, false, true);
  const checked = new Set(data.getAll('tags'));
  if (checked.size > 20) invalid('tags','最多选择 20 个。');
  // Retain the original order instead of silently re-sorting existing tags by group.
  meta.tags = unique([...(meta.tags || []), ...checked]).filter(t => checked.has(t));
  const product = {format:'arcadia-item',version:2,meta,item,lore,display:texts(original?.display,displayLimits)};
  if (JSON.stringify(product).length > 20000) throw Error('商品包超过 20,000 个字符，请精简后预览。');
  return product;
}

// A second admin can publish from the terminal while this form is open. Require an
// explicit choice for each field where the server differs from the original.
function compare(original, draft, server) {
  const dialog = document.createElement('dialog');
  dialog.id = 'defaultConflict';
  dialog.setAttribute('aria-labelledby','diffTitle');
  const show = value => esc((Array.isArray(value) ? value.join('\n') : value) || (value === 0 ? '0' : '未填写'));
  const changes = [];
  for (const group of ['meta','item','lore','display']) {
    for (const key of new Set([...Object.keys(original[group]), ...Object.keys(server[group])])) {
      const old = original[group][key], saved = server[group][key], local = draft[group][key];
      if (!Object.hasOwn(label,key) || JSON.stringify(saved) === JSON.stringify(old) || JSON.stringify(saved) === JSON.stringify(local)) continue;
      changes.push({group,key,saved,local});
    }
  }
  dialog.innerHTML = `<form method="dialog"><h2 id="diffTitle">核对新版 · 修订 ${server.meta.revision}</h2>
    <p>以下字段已在服务器上变更。选择要保留的内容，合并后请重新预览并发布。</p>
    <div class="field-diff">${changes.map(({key,saved,local},i) => `<fieldset><legend>${label[key]}</legend>
      <label><input type="radio" name="diff${i}" value="server" checked>新版<span>${show(saved)}</span></label>
      <label><input type="radio" name="diff${i}" value="draft">草稿<span>${show(local)}</span></label></fieldset>`).join('') || '可直接保留当前草稿。'}</div>
    <footer><button autofocus value="cancel">取消</button><button value="apply" class="primary">合并到草稿</button></footer></form>`;
  document.body.append(dialog);
  dialog.showModal();
  return new Promise(resolve => {
    dialog.onclose = () => {
      const merged = structuredClone(draft);
      changes.forEach(({group,key,saved},i) => {
        if (dialog.querySelector(`input[name=diff${i}]:checked`).value === 'server') merged[group][key] = saved;
      });
      dialog.remove();
      resolve(dialog.returnValue === 'apply' ? merged : null);
    };
  });
}

export function editProduct(context, values = context.pack) {
  const {pack, vocabulary, username, detail, write, onChange, onCancel, onPublished, saveWorkshop} = context;
  const workshop = !!saveWorkshop;
  const id = pack?.meta.id ?? newId(workshop);
  const revision = pack?.meta.revision ?? 0;
  const target = $('editor');
  target.innerHTML = `<form id="entryForm" class="product-form" novalidate autocomplete="off">
    <div class="row"><h2>${pack ? '编辑' : '新建'}${workshop ? '工坊道具' : '主线道具'}</h2>${badge(pack ? `修订 ${revision} → ${revision+1}` : '首版','teal')}
      <div class="spacer"></div><small id="changed"></small></div>
    <div id="productInput">
      <div class="product-switch" aria-label="编辑分区">${Object.entries(tabs).map(([key,text]) =>
        `<button type="button" data-product-tab="${key}">${text}</button>`).join('')}</div>
      ${fields(vocabulary,values,workshop)}
    </div>
    <div id="productPreview" hidden></div>
    <footer><div id="entryError" role="alert"></div>
      <button type="button" id="cancelDefault">取消</button><button type="button" id="backDefault" hidden>返回修改</button>
      <div class="spacer"></div><button class="primary" type="submit" id="previewDefault">${icon('Eye')}${workshop ? '预览修改' : '发布预览'}</button>
      <button type="button" class="primary" id="publishDefault" hidden>${icon(workshop ? 'Save' : 'Send')}${workshop ? '确认保存' : '确认发布'}</button>
      <button type="button" id="compareDefault" class="primary" hidden>核对新版</button>
    </footer></form>`;
  const form = $('entryForm'), error = $('entryError');
  const field = key => form.elements.namedItem(key);
  const category = field('category'), type = field('item_type');
  const checkboxes = [...form.querySelectorAll('input[name=tags]')];
  const defaults = {category:'道具',quality:'普通',unit:'件',quantity:1,point_price:0,redeem_price:0};
  const initial = {...defaults,...values?.meta,...values?.item,...values?.lore,...values?.display};
  if (initial.slot === noSlot) initial.slot = '';
  if (values) initial.keywords = initial.keywords.filter(s => s !== initial.item_name);
  category.value = initial.category;
  type.innerHTML = typeOptions(vocabulary.types[category.value]);
  for (const [key,value] of Object.entries(initial)) {
    if (key !== 'tags' && Object.hasOwn(label,key) && field(key)) field(key).value = Array.isArray(value) ? value.join('\n') : value ?? '';
  }
  for (const check of checkboxes) check.checked = initial.tags?.includes(check.value) || false;
  const updateCount = () => {
    const n = checkboxes.filter(c => c.checked).length;
    $('tagTotal').textContent = `${n} / 20`;
    for (const check of checkboxes) check.disabled = !check.checked && n >= 20;
  };
  function showTab(key) {
    for (const b of form.querySelectorAll('[data-product-tab]')) b.setAttribute('aria-pressed',String(b.dataset.productTab === key));
    for (const region of form.querySelectorAll('[data-product-fields]')) region.hidden = region.dataset.productFields !== key;
  }
  updateCount();
  showTab('item');
  for (const b of form.querySelectorAll('[data-product-tab]')) b.onclick = () => showTab(b.dataset.productTab);
  category.onchange = () => { type.innerHTML = typeOptions(vocabulary.types[category.value]); };
  let preview = null, conflict = false;
  const markChanged = () => {
    onChange();
    $('changed').textContent = workshop ? '未保存' : '未发布';
    error.textContent = '';
  };
  if (values !== pack) markChanged();
  form.oninput = e => {
    markChanged();
    if (e.target.name === 'tags') updateCount();
  };
  function displayPreview(draft) {
    preview = draft;
    $('productInput').hidden = $('cancelDefault').hidden = $('previewDefault').hidden = !!draft;
    $('backDefault').hidden = $('productPreview').hidden = !draft;
    $('publishDefault').hidden = !draft || conflict;
    $('compareDefault').hidden = !draft || !conflict;
    $('productPreview').innerHTML = draft ? detail(draft,true) : '';
    error.textContent = conflict ? '服务器已更新，请核对新版。当前草稿已保留。' : '';
    if (form.getBoundingClientRect().top < 0) form.scrollIntoView({block:'start'});
  }
  $('cancelDefault').onclick = onCancel;
  $('backDefault').onclick = () => displayPreview(null);
  form.onsubmit = event => {
    event.preventDefault();
    if (preview || form.inert) return;
    try {
      displayPreview(compile(form,pack,id,username,vocabulary,workshop));
    } catch (e) {
      error.textContent = e.message;
      const input = form.querySelector(`[name="${e.field}"]`);
      if (input) {
        showTab(input.closest('[data-product-fields]').dataset.productFields);
        if (input.closest('details')) input.closest('details').open = true;
        input.focus();
      }
    }
  };
  $('publishDefault').onclick = () => write($('publishDefault'), async () => {
    if (!preview || conflict) return;
    if (workshop) return saveWorkshop(preview);
    let result;
    try { result = await api('default-items', { item:preview, expectedRevision:revision }); }
    catch (e) {
      if (e.status === 409 && pack && /修订号/.test(e.message)) {
        conflict = true;
        $('publishDefault').hidden = true;
        $('compareDefault').hidden = false;
        throw Error('服务器已更新，草稿已保留。请核对新版后重新预览。');
      }
      throw e;
    }
    await onPublished(result);
  });
  $('compareDefault').onclick = () => write($('compareDefault'), async () => {
    const [data, latestVocabulary] = await Promise.all([api('default-items?locate='+encodeURIComponent(id)),api('workshop/vocabulary')]);
    const fresh = data.items.find(p => p.meta.id === id);
    if (!fresh) throw Error('未找到服务器上的道具，草稿已保留。');
    const merged = await compare(pack,preview,fresh);
    if (merged) editProduct({...context,pack:fresh,vocabulary:latestVocabulary},merged);
    else error.textContent = '草稿已保留，请核对新版。';
  });
  if (matchMedia('(max-width:740px)').matches || form.getBoundingClientRect().top < 0) form.scrollIntoView({block:'start'});
  if (!pack) field('item_name').focus({preventScroll:true});
}

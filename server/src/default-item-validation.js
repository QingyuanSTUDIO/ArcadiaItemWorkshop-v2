import { CATEGORIES, ValidationError } from './validation.js';
import { WORKSHOP_QUALITIES, WORKSHOP_TAGS } from './workshop-vocabulary.js';
import { MAX_POINTS } from './points.js';

// The v2 product vocabulary is wider than the worldbook's eight listing categories.
const categories = [...CATEGORIES, '道具', '饰品', '消耗品', '材料', '纪念品', '纹身'];
const itemLimits = {
  item_name: 20, item_type: 20, unit: 8, slot: 48, form: 320, wear_state: 120,
  durability: 20, item_attr: 180, origin: 320, price: 60,
};
const loreLimits = { background: 800, usage: 500, mechanism: 500, limitations: 500 };
const displayLimits = { summary: 200, cover: 400, author_note: 320 };
const unsafeText = /[\p{Cc}\p{Cs}\u2028\u2029<>]|\{\{|\}\}|javascript\s*:|\bon(?:error|load|click|mouseover)\s*=/iu;

function check(valid, message) {
  if (!valid) throw new ValidationError(message);
}

function plain(value, limit) {
  return typeof value === 'string' && value.length <= limit * 2 && [...value].length <= limit && !unsafeText.test(value);
}

function record(value, field, keys, limits = {}) {
  check(value && typeof value === 'object' && !Array.isArray(value), `${field} 必须是对象`);
  for (const [key, text] of Object.entries(value)) {
    if (Object.hasOwn(limits, key)) {
      check(plain(text, limits[key]), `${field}.${key} 必须是最多 ${limits[key]} 个字符的单行纯文本`);
    } else {
      check(keys.includes(key), `${field} 包含未知字段`);
    }
  }
}

function textList(values, field, limit) {
  check(Array.isArray(values) && values.length <= 12 && values.every(s => plain(s, limit) && s.trim()),
    `${field} 必须是最多 12 项的非空纯文本列表，每项最多 ${limit} 个字符`);
}

export function validateDefaultItemRequest(body, username) {
  record(body, '请求体', ['item', 'expectedRevision']);
  const { item: pack, expectedRevision } = body;
  check(Number.isSafeInteger(expectedRevision) && expectedRevision >= 0, 'expectedRevision 必须是非负整数');
  record(pack, '商品包', ['format', 'version', 'meta', 'item', 'lore', 'display']);
  check(pack.format === 'arcadia-item' && pack.version === 2, '仅接受 arcadia-item v2 商品包');
  const { meta, item, lore, display } = pack;
  record(meta, 'meta', ['id', 'revision', 'category', 'tags', 'point_price', 'redeem_price'], { author: 80, world: 80 });
  check(typeof meta.id === 'string' && /^[\w.-]{1,96}$/.test(meta.id), 'meta.id 不合法');
  check(Number.isSafeInteger(meta.revision) && meta.revision > 0, 'meta.revision 必须是正整数');
  check(categories.includes(meta.category), 'meta.category 不是允许的分类');
  check(Array.isArray(meta.tags) && meta.tags.length <= 20 && new Set(meta.tags).size === meta.tags.length &&
    meta.tags.every(tag => WORKSHOP_TAGS.includes(tag)), 'meta.tags 必须是固定标签数组，最多 20 个且不可重复');
  check(meta.point_price === 0, '基础道具的 meta.point_price 必须是 0');
  check(Number.isSafeInteger(meta.redeem_price) && meta.redeem_price >= 0 && meta.redeem_price <= MAX_POINTS,
    `meta.redeem_price 必须是 0 至 ${MAX_POINTS} 的整数`);

  record(item, 'item', ['quantity', 'quality', 'effect'], itemLimits);
  const name = item.item_name?.trim();
  const type = item.item_type?.trim();
  check(name && name !== '金钱' && type && type !== '货币' && item.unit?.trim(), '请填写名称、类型和单位，不能发布货币');
  check(WORKSHOP_QUALITIES.includes(item.quality), 'item.quality 必须是八档品质之一');
  check(Number.isSafeInteger(item.quantity) && item.quantity > 0 && item.quantity <= 9999, 'item.quantity 必须是 1 至 9999 的整数');
  if (['装备', '饰品'].includes(meta.category) || item.slot) {
    check(item.slot?.trim() && item.quantity === 1, '装备、饰品及指定部位的道具必须填写部位且数量为 1');
  }
  textList(item.effect, 'item.effect', 220);
  check(item.effect.every(s => !/[;；]/.test(s)), '单项效果不能包含分号');
  record(lore, 'lore', ['keywords'], loreLimits);
  textList(lore.keywords, 'lore.keywords', 40);
  check(!name.startsWith('/') && lore.keywords.every(s => !s.trim().startsWith('/')), '名称和关键词不能以 / 开头');
  record(display, 'display', [], displayLimits);

  check(plain(username, 80) && username.trim(), '发布账号名称不符合商品作者规范');
  const product = { ...pack, meta: { ...meta, author: username } };
  const json = JSON.stringify(product);
  check(json.length <= 20_000, '商品包长度不能超过 20000');
  return { item: product, expectedRevision, json };
}

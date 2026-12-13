import { readFileSync } from 'node:fs';
import { CATEGORIES, ValidationError } from './validation.js';
import { MAX_POINTS } from './points.js';
import { MAX_PRODUCT_LENGTH, plain, record, textList, validateProductText } from './product-text.js';

const { types, tagGroups } = JSON.parse(readFileSync(new URL('./workshop-vocabulary.json', import.meta.url), 'utf8'));
for (const groups of [types, tagGroups]) {
  for (const values of Object.values(groups)) Object.freeze(values);
  Object.freeze(groups);
}
export const BUILTIN_VOCABULARY = Object.freeze({ revision: 1, types, tagGroups, itemTypeFilter: true });
export const WORKSHOP_TAGS = Object.freeze(Object.values(tagGroups).flat());

export const WORKSHOP_QUALITIES = Object.freeze(['劣质', '普通', '非凡', '稀有', '史诗', '传说', '神话', '至高']);

// Only the read index maps legacy names; never normalize a new product on write.
const legacyCategories = new Map([['商品', '道具'], ['综合商品', '道具'], ['药品', '消耗品'], ['特殊改造', '改造']]);
export function productCategory(category, outerCategory) {
  for (const value of [category, outerCategory]) {
    if (typeof value === 'string' && Object.hasOwn(types, value)) return value;
    if (legacyCategories.has(value)) return legacyCategories.get(value);
  }
  return '道具';
}

const itemLimits = {
  item_name: 20, item_type: 20, unit: 8, slot: 48, form: 320, wear_state: 120,
  durability: 20, item_attr: 180, origin: 320, price: 60,
};

function check(valid, message) {
  if (!valid) throw new ValidationError(message);
}

function validateTags(tags, vocabulary, stored) {
  const allowed = Object.values(vocabulary.tagGroups).flat();
  check(Array.isArray(tags) && tags.length <= 20 && new Set(tags).size === tags.length &&
    tags.every(tag => stored ? plain(tag, 40) && tag.trim() : allowed.includes(tag)),
    'meta.tags 必须是固定标签数组，最多 20 个且不可重复');
}

function validatePackage(pack, vocabulary, stored) {
  record(pack, '商品包', ['format', 'version', 'meta', 'item', 'lore', 'display']);
  check(pack.format === 'arcadia-item' && pack.version === 2, '仅接受 arcadia-item v2 商品包');
  const { meta, item, lore, display } = pack;
  record(meta, 'meta', ['id', 'revision', 'category', 'tags', 'point_price', 'redeem_price'], { author: 80, world: 80 }, false, ['world']);
  check(typeof meta.id === 'string' && /^[\w.-]{1,96}$/.test(meta.id), 'meta.id 不合法');
  check(Number.isSafeInteger(meta.revision) && meta.revision > 0, 'meta.revision 必须是正整数');
  check(typeof meta.category === 'string' && (Object.hasOwn(types, meta.category) || (stored && CATEGORIES.includes(meta.category))),
    'meta.category 不是允许的商品分类');
  validateTags(meta.tags, vocabulary, stored);
  check(Number.isSafeInteger(meta.point_price) && meta.point_price >= 0 && meta.point_price <= MAX_POINTS,
    `meta.point_price 必须是 0 至 ${MAX_POINTS} 的整数`);
  check(Number.isSafeInteger(meta.redeem_price) && meta.redeem_price >= 0 && meta.redeem_price <= MAX_POINTS,
    `meta.redeem_price 必须是 0 至 ${MAX_POINTS} 的整数`);

  record(item, 'item', ['quantity', 'quality', 'effect'], itemLimits, false, ['unit', 'form', 'wear_state', 'durability', 'item_attr', 'origin', 'price']);
  const name = item.item_name?.trim();
  const type = item.item_type?.trim();
  check(name && name !== '金钱' && type && type !== '货币' && item.unit?.trim(), '请填写名称、类型和单位，不能发布货币');
  check(stored || vocabulary.types[meta.category].includes(item.item_type), 'item.item_type 必须属于 meta.category 对应的物品类型');
  check(WORKSHOP_QUALITIES.includes(item.quality), 'item.quality 必须是八档品质之一');
  check(Number.isSafeInteger(item.quantity) && item.quantity > 0 && item.quantity <= 9999, 'item.quantity 必须是 1 至 9999 的整数');
  if (['装备', '饰品'].includes(meta.category) || item.slot) {
    check(item.slot?.trim() && item.quantity === 1, '装备、饰品及指定部位的道具必须填写部位且数量为 1');
  }
  textList(item.effect, 'item.effect', 220, true);
  check(item.effect.every(s => !/[;；]/.test(s)), '单项效果不能包含分号');
  check(!name.startsWith('/'), '名称不能以 / 开头');
  validateProductText({ lore, display });
}

export function validateProductPackage(pack, vocabulary = BUILTIN_VOCABULARY) {
  validatePackage(pack, vocabulary, false);
}

// Only for restoring a personal pre-2.15 snapshot, never for a publication.
export function validatePersonalSnapshot(pack) {
  validatePackage(pack, BUILTIN_VOCABULARY, true);
}

export function parseWorkshopPackage(content) {
  let pack;
  try { pack = JSON.parse(content); } catch { return null; }
  return pack?.format === 'arcadia-item' && pack.version === 2 ? pack : null;
}

function workshopProduct(content, vocabulary, stored) {
  const pack = parseWorkshopPackage(content);
  if (!pack) return null;
  // A type, even null or empty, cannot be disguised as an index-only record.
  if (Object.hasOwn(pack, 'lore') || Object.hasOwn(pack, 'display') || Object.hasOwn(pack.item ?? {}, 'item_type') ||
      Object.hasOwn(pack, 'item_type') || Object.hasOwn(pack.meta ?? {}, 'item_type') ||
      (pack.meta?.id && pack.item?.item_name)) {
    if (content.length > MAX_PRODUCT_LENGTH) throw new ValidationError(`商品包长度不能超过 ${MAX_PRODUCT_LENGTH}`);
    validatePackage(pack, vocabulary, stored);
  } else if (!stored) {
    validateTags(pack.meta?.tags, vocabulary, false);
    check(WORKSHOP_QUALITIES.includes(pack.item?.quality), 'item.quality 必须是八档品质之一');
  }
  return pack;
}

export function validateWorkshopContent(content, vocabulary = BUILTIN_VOCABULARY) {
  check(typeof content === 'string', 'content 必须为字符串');
  // 本地世界书正文也能被终端解析为 v2 商品，不能借用旧文本通道绕开枚举校验。
  check(!/<\/?Publish_Info\s*>/i.test(content) && !(/<Item_Data\s*>/i.test(content) && /每份数量[：:]/.test(content) && /<Mechanism_Usage\s*>/i.test(content)),
    '工坊商品需上传 arcadia-item v2 商品包，不能直接上传结构化世界书正文');
  return workshopProduct(content, vocabulary, false);
}

export { validateWorkshopContent as validateWorkshopProduct };

// Only the collector may use this path, with a published row read inside its transaction.
export function validateStoredWorkshopProduct(content) {
  return workshopProduct(content, BUILTIN_VOCABULARY, true);
}

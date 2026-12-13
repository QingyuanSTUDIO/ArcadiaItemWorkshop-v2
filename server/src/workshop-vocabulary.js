import { CATEGORIES, ValidationError } from './validation.js';
import { MAX_POINTS } from './points.js';
import { MAX_PRODUCT_LENGTH, record, textList, validateProductText } from './product-text.js';

export const WORKSHOP_TAGS = Object.freeze([
  '道具', '装备', '饰品', '消耗品', '材料', '纪念品', '改造', '纹身', '生物', '药品', '武器', '服饰',
  '恢复', '增益', '防护', '感知', '移动', '收纳', '探索', '交流', '辅助', '战斗', '生产', '召唤',
  '魔法', '科技', '机械', '炼金', '仙术', '自然', '元素', '精神', '记忆', '情感', '契约', '诅咒',
  '奇幻', '仙侠', '科幻', '现代', '古代', '末日', '日常', '收藏',
]);

export const WORKSHOP_QUALITIES = Object.freeze(['劣质', '普通', '非凡', '稀有', '史诗', '传说', '神话', '至高']);

// The v2 product vocabulary is wider than the worldbook's eight listing categories.
const categories = [...CATEGORIES, '道具', '饰品', '消耗品', '材料', '纪念品', '纹身'];
const itemLimits = {
  item_name: 20, item_type: 20, unit: 8, slot: 48, form: 320, wear_state: 120,
  durability: 20, item_attr: 180, origin: 320, price: 60,
};

function check(valid, message) {
  if (!valid) throw new ValidationError(message);
}

export function validateProductPackage(pack) {
  record(pack, '商品包', ['format', 'version', 'meta', 'item', 'lore', 'display']);
  check(pack.format === 'arcadia-item' && pack.version === 2, '仅接受 arcadia-item v2 商品包');
  const { meta, item, lore, display } = pack;
  record(meta, 'meta', ['id', 'revision', 'category', 'tags', 'point_price', 'redeem_price'], { author: 80, world: 80 });
  check(typeof meta.id === 'string' && /^[\w.-]{1,96}$/.test(meta.id), 'meta.id 不合法');
  check(Number.isSafeInteger(meta.revision) && meta.revision > 0, 'meta.revision 必须是正整数');
  check(categories.includes(meta.category), 'meta.category 不是允许的分类');
  check(Array.isArray(meta.tags) && meta.tags.length <= 20 && new Set(meta.tags).size === meta.tags.length &&
    meta.tags.every(tag => WORKSHOP_TAGS.includes(tag)), 'meta.tags 必须是固定标签数组，最多 20 个且不可重复');
  check(Number.isSafeInteger(meta.point_price) && meta.point_price >= 0 && meta.point_price <= MAX_POINTS,
    `meta.point_price 必须是 0 至 ${MAX_POINTS} 的整数`);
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
  check(!name.startsWith('/'), '名称不能以 / 开头');
  validateProductText({ lore, display });
}

export function parseWorkshopPackage(content) {
  let pack;
  try { pack = JSON.parse(content); } catch { return null; }
  return pack?.format === 'arcadia-item' && pack.version === 2 ? pack : null;
}

// Historical listings can be plain text or compact v2 records with only
// facets and a price. Do not reinterpret them or rewrite existing snapshots.
export function validateWorkshopProduct(content) {
  const pack = parseWorkshopPackage(content);
  if (!pack) return null;
  if (Object.hasOwn(pack, 'lore') || Object.hasOwn(pack, 'display') || (pack.meta?.id && pack.item?.item_name)) {
    if (content.length > MAX_PRODUCT_LENGTH) throw new ValidationError(`商品包长度不能超过 ${MAX_PRODUCT_LENGTH}`);
    validateProductPackage(pack);
  }
  return pack;
}

export function validateWorkshopContent(content) {
  const pack = validateWorkshopProduct(content);
  if (!pack) return;
  const tags = pack.meta?.tags;
  if (!Array.isArray(tags) || tags.length > 20 || new Set(tags).size !== tags.length ||
      tags.some(tag => !WORKSHOP_TAGS.includes(tag))) {
    throw new ValidationError('meta.tags 必须是固定标签数组，最多 20 个且不可重复');
  }
  if (!WORKSHOP_QUALITIES.includes(pack.item?.quality)) {
    throw new ValidationError('item.quality 必须是八档品质之一');
  }
}

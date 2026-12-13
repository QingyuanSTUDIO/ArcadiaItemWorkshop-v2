import { ValidationError } from './validation.js';

export const WORKSHOP_TAGS = Object.freeze([
  '道具', '装备', '饰品', '消耗品', '材料', '纪念品', '改造', '纹身', '生物', '药品', '武器', '服饰',
  '恢复', '增益', '防护', '感知', '移动', '收纳', '探索', '交流', '辅助', '战斗', '生产', '召唤',
  '魔法', '科技', '机械', '炼金', '仙术', '自然', '元素', '精神', '记忆', '情感', '契约', '诅咒',
  '奇幻', '仙侠', '科幻', '现代', '古代', '末日', '日常', '收藏',
]);

export const WORKSHOP_QUALITIES = Object.freeze(['劣质', '普通', '非凡', '稀有', '史诗', '传说', '神话', '至高']);

export function parseWorkshopPackage(content) {
  let pack;
  try { pack = JSON.parse(content); } catch { return null; }
  return pack?.format === 'arcadia-item' && pack.version === 2 ? pack : null;
}

export function validateWorkshopContent(content) {
  const pack = parseWorkshopPackage(content);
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

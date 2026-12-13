import { ValidationError } from './validation.js';

// The editor adds labels and paragraph breaks to up to 1800 legacy characters.
export const LORE_LIMITS = Object.freeze({
  mechanism_usage: 1850, scenarios: 800, safety_override: 800, ai_directive: 1000,
  background: 800, usage: 500, mechanism: 500, limitations: 500,
});
export const DISPLAY_LIMITS = Object.freeze({ summary: 200, cover: 400, author_note: 320 });
export const MAX_PRODUCT_LENGTH = 20_000;

const unsafeText = /[\p{Cs}\u2028\u2029<>]|javascript\s*:|\bon(?:error|load|click|mouseover)\s*=/iu;
const macroDelimiters = /\{\{|\}\}/u;
const singleLineControls = /\p{Cc}/u;
const multilineControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;

// Macros are stored verbatim for SillyTavern to expand when building a prompt; this server never executes them.
export function plain(value, limit, multiline = false, allowMacros = false) {
  return typeof value === 'string' && value.length <= limit * 2 && [...value].length <= limit &&
    !(multiline ? multilineControls : singleLineControls).test(value) && !unsafeText.test(value) &&
    (allowMacros || !macroDelimiters.test(value));
}

export function validateText(value, field, limit, multiline = false, allowMacros = false) {
  if (!plain(value, limit, multiline, allowMacros)) {
    throw new ValidationError(`${field} 必须是最多 ${limit} 个字符的${multiline ? '' : '单行'}纯文本`);
  }
}

export function record(value, field, keys, limits = {}, multiline = false, macroFields = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ValidationError(`${field} 必须是对象`);
  for (const [key, text] of Object.entries(value)) {
    if (Object.hasOwn(limits, key)) {
      validateText(text, `${field}.${key}`, limits[key], multiline, macroFields.includes(key));
    } else if (!keys.includes(key)) {
      throw new ValidationError(`${field} 包含未知字段`);
    }
  }
}

export function textList(values, field, limit, allowMacros = false) {
  if (!Array.isArray(values) || values.length > 12 || !values.every(s => plain(s, limit, false, allowMacros) && s.trim())) {
    throw new ValidationError(`${field} 必须是最多 12 项的非空单行纯文本列表，每项最多 ${limit} 个字符`);
  }
}

export function validateProductText({ lore, display }) {
  record(lore, 'lore', ['keywords'], LORE_LIMITS, true, Object.keys(LORE_LIMITS));
  textList(lore.keywords, 'lore.keywords', 40);
  if (lore.keywords.some(s => s.trim().startsWith('/'))) throw new ValidationError('关键词不能以 / 开头');
  record(display, 'display', [], DISPLAY_LIMITS, false, Object.keys(DISPLAY_LIMITS));
}

import { ValidationError } from './validation.js';
import { validateProductPackage } from './workshop-vocabulary.js';
import { MAX_PRODUCT_LENGTH, plain, record } from './product-text.js';

function check(valid, message) {
  if (!valid) throw new ValidationError(message);
}

export function validateDefaultItemRequest(body, username, vocabulary) {
  record(body, '请求体', ['item', 'expectedRevision']);
  const { item: pack, expectedRevision } = body;
  check(Number.isSafeInteger(expectedRevision) && expectedRevision >= 0, 'expectedRevision 必须是非负整数');
  validateProductPackage(pack, vocabulary);
  return { ...attributeProduct(pack, username), expectedRevision };
}

export function attributeProduct(pack, username) {
  const { meta } = pack;
  check(meta.point_price === 0, '基础道具的 meta.point_price 必须是 0');
  check(plain(username, 80) && username.trim(), '发布账号名称不符合商品作者规范');
  const product = { ...pack, meta: { ...meta, author: username } };
  const json = JSON.stringify(product);
  check(json.length <= MAX_PRODUCT_LENGTH, `商品包长度不能超过 ${MAX_PRODUCT_LENGTH}`);
  return { item: product, json };
}

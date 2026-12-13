import { createHash } from 'node:crypto';
import { MAX_PRODUCT_LENGTH, record } from './product-text.js';
import { ValidationError } from './validation.js';
import { parseWorkshopPackage, validatePersonalSnapshot, validateProductPackage } from './workshop-vocabulary.js';

const validId = id => typeof id === 'string' && /^[\w.-]{1,96}$/.test(id);

function validateUser(userId) {
  if (typeof userId !== 'string' || !userId.trim()) throw new ValidationError('用户 id 不合法');
}

function validateId(id) {
  if (!validId(id)) throw new ValidationError('工坊条目 id 必须为 1 至 96 位字母、数字、点、下划线或短横线');
}

function validateConfirmation(userId, id, body, keys) {
  validateUser(userId);
  validateId(id);
  record(body, '请求体', keys);
  for (const key of keys) {
    if (typeof body[key] !== 'string' || !/^[0-9a-f]{64}$/.test(body[key])) {
      throw new ValidationError(`${key} 必须是 64 位小写十六进制指纹`);
    }
  }
}

function stableProduct(value, field = '', itemName = '', authorName = '') {
  if (Array.isArray(value)) {
    if (field === 'keywords') {
      return [...new Set(value.filter(keyword => typeof keyword === 'string')
        .map(keyword => keyword.trim()).filter(keyword => keyword && keyword !== itemName))].sort();
    }
    if (field === 'tags') return [...value].sort();
    return value.map(child => stableProduct(child, '', itemName, authorName));
  }
  if (!value || typeof value !== 'object') return value;

  // The linked account is authoritative; a package's display-only meta.author is not.
  const fields = field === 'meta' ? { ...value, author: authorName } : value;
  return Object.fromEntries(Object.keys(fields).sort().flatMap(key => {
    const child = fields[key];
    if (child == null || (typeof child === 'string' && !child.trim())) return [];
    return [[key, stableProduct(child, key, itemName, authorName)]];
  }));
}

function stableContent(content, authorName) {
  const pack = parseProduct(content);
  if (!pack) return content;
  const itemName = typeof pack.item?.item_name === 'string' ? pack.item.item_name.trim() : '';
  return JSON.stringify(stableProduct(pack, '', itemName, authorName));
}

// SHA-256 of a stable product package, bound to the actual workshop name and account username.
function fingerprint({ id, name, content, authorName }) {
  return createHash('sha256')
    .update(JSON.stringify([id, name, stableContent(content, authorName), authorName])).digest('hex');
}

function parseProduct(content) {
  if (typeof content !== 'string' || content.length > MAX_PRODUCT_LENGTH) return null;
  return parseWorkshopPackage(content);
}

function productMeta(pack, validate) {
  if (!pack) return null;
  try {
    // Compact index records accepted by the workshop are not complete licenses.
    validate(pack);
    return pack.meta;
  } catch (error) {
    if (error instanceof ValidationError) return null;
    throw error;
  }
}

function compare(row, vocabulary) {
  const { id, name, content, authorName, latestName, latestContent, latestAuthorName } = row;
  if (!row.owned) return { info: { id, status: 'unowned' } };

  const saved = { id, name, content, authorName };
  const published = row.published ? { id, name: latestName, content: latestContent, authorName: latestAuthorName } : null;
  const snapshot = fingerprint(saved);
  const latest = published && fingerprint(published);
  // Historical types and tags may remain in an existing snapshot. A replacement must pass today's vocabulary.
  const savedPack = parseProduct(content);
  const productId = savedPack?.meta?.id;
  const before = productMeta(savedPack, validatePersonalSnapshot);
  const after = published && productMeta(parseProduct(latestContent), pack => validateProductPackage(pack, vocabulary));
  let status;
  if (!published) status = 'unavailable';
  else if (!before || !after || before.id !== after.id || after.revision < before.revision) status = 'invalid';
  else status = snapshot === latest ? 'current' : 'update';

  const info = {
    id, productId: validId(productId) ? productId : null, status, snapshot, latest,
    revision: before?.revision ?? null, latestRevision: after?.revision ?? null,
    redeemPrice: before?.redeem_price ?? null, latestRedeemPrice: after?.redeem_price ?? null,
    name, authorName, latestName,
  };
  return { info, saved, published };
}

export function createLicenseUpdates(db, readVocabulary) {
  // Only join public data through the caller's license. Missing and unowned entries look identical.
  const rows = db.prepare(`SELECT requested.value AS id, c.entry_id IS NOT NULL AS owned,
      c.name, c.content, c.author_name AS authorName, e.id IS NOT NULL AS published,
      e.name AS latestName, e.content AS latestContent, COALESCE(u.username, '') AS latestAuthorName
    FROM json_each(?) AS requested
    LEFT JOIN workshop_collections c ON c.user_id = ? AND c.entry_id = requested.value
    LEFT JOIN worldbook_entries e ON e.id = c.entry_id AND e.module = 'workshop' AND e.moderation_status = 'published'
    LEFT JOIN users u ON u.id = e.author_id ORDER BY requested.key`);
  const owned = db.prepare(`SELECT entry_id AS id, name, content, author_name AS authorName
    FROM workshop_collections WHERE user_id = ? AND entry_id = ?`);
  const replace = db.prepare(`UPDATE workshop_collections SET name = @name, content = @content, author_name = @authorName
    WHERE user_id = @userId AND entry_id = @id`);

  function inspect(userId, ids) {
    const vocabulary = readVocabulary();
    return rows.all(JSON.stringify(ids), userId).map(row => compare(row, vocabulary));
  }

  const check = db.transaction((userId, body) => {
    validateUser(userId);
    record(body, '请求体', ['ids']);
    const { ids } = body;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50) throw new ValidationError('ids 必须是 1 至 50 项的数组');
    for (const id of ids) validateId(id);
    if (new Set(ids).size !== ids.length) throw new ValidationError('工坊条目 id 不可重复');
    return { items: inspect(userId, ids).map(({ info }) => info) };
  });

  const update = db.transaction((userId, id, body) => {
    validateConfirmation(userId, id, body, ['expectedSnapshot', 'expectedLatest']);
    const [{ info, saved, published }] = inspect(userId, [id]);
    if (info.status === 'unowned') return { kind: 'missing' };
    if (info.status === 'unavailable' || info.status === 'invalid') return { kind: info.status };
    if (info.latest !== body.expectedLatest) return { kind: 'conflict' };
    // A successful retry already holds the confirmed version, so the old snapshot no longer matches.
    if (info.status === 'current') return { item: saved, updated: false };
    if (info.snapshot !== body.expectedSnapshot) return { kind: 'conflict' };
    if (!replace.run({ userId, ...published }).changes) return { kind: 'missing' };
    return { item: published, updated: true };
  });

  function restore(userId, id, body) {
    validateConfirmation(userId, id, body, ['expectedSnapshot']);
    // A single read supplies both the bytes to verify and the item to return, even after delisting.
    const item = owned.get(userId, id);
    if (!item) return { kind: 'missing' };
    if (fingerprint(item) !== body.expectedSnapshot) return { kind: 'conflict' };
    return { item };
  }

  return { check: check.deferred, update: update.immediate, restore };
}

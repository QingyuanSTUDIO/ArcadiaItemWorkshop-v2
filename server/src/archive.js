import { attributeProduct } from './default-item-validation.js';
import { validatePersonalSnapshot, validateProductPackage } from './workshop-vocabulary.js';
import { DISPLAY_LIMITS, LORE_LIMITS, validateText } from './product-text.js';
import { ValidationError } from './validation.js';
import { entryTimestamp } from './workshop.js';
import { questRanks } from './titles.js';

const ARCHIVE_ID = /^[A-Za-z0-9_.-]{1,96}$/;
const MAX_RECORD_BYTES = 64 * 1024;
const draftLimits = Object.freeze({
  item_name: 20, item_type: 20, quantity: 4, unit: 8, quality: 20, slot: 48,
  form: 320, wear_state: 120, durability: 20, item_attr: 180, effect: 1200,
  origin: 320, price: 60, category: 20, world: 80, tags: 1200,
  point_price: 9, redeem_price: 9, ...DISPLAY_LIMITS,
  keywords: 1200, ...LORE_LIMITS,
  instruction: 600,
});
const unsafeDraftText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/u;
const draftMacroDelimiters = /\{\{|\}\}/u;
const draftMacroBodyFields = new Set(['world', 'unit', 'form', 'wear_state', 'durability', 'item_attr', 'effect', 'origin', 'price']);

function check(condition, message) {
  if (!condition) throw new ValidationError(message);
}

function plainObject(value, field) {
  check(value && typeof value === 'object' && !Array.isArray(value), `${field} 必须是对象`);
}

function exactKeys(value, allowed, field) {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  check(!unknown.length, `${field} 包含未知字段：${unknown.join('、')}`);
}

function boundedText(value, field, limit, { empty = true, safe = false, allowMacros = false } = {}) {
  check(typeof value === 'string', `${field} 必须是字符串`);
  check(empty || value.trim().length > 0, `${field} 不能为空`);
  check([...value].length <= limit, `${field} 不能超过 ${limit} 个字符`);
  if (safe) check(!unsafeDraftText.test(value) && (allowMacros || !draftMacroDelimiters.test(value)), `${field} 包含不允许的文本`);
  return value;
}

function boundedJson(value, field) {
  const json = JSON.stringify(value);
  check(Buffer.byteLength(json, 'utf8') <= MAX_RECORD_BYTES, `${field} 序列化后不能超过 64 KiB`);
  return json;
}

function validateDraft(data) {
  plainObject(data, 'data');
  exactKeys(data, ['values', 'section'], 'data');
  check(['basic', 'lore', 'offer'].includes(data.section), "draft.section 必须是 'basic'、'lore' 或 'offer'");
  plainObject(data.values, 'draft.values');
  const values = {};
  for (const [key, value] of Object.entries(data.values)) {
    check(Object.hasOwn(draftLimits, key), `draft.values 包含未知字段：${key}`);
    const field = `draft.values.${key}`;
    const lore = Object.hasOwn(LORE_LIMITS, key);
    if (lore || Object.hasOwn(DISPLAY_LIMITS, key)) {
      validateText(value, field, draftLimits[key], lore, true);
    } else {
      // Keep the original editor input rules, including uncompiled keyword lists.
      boundedText(value, field, draftLimits[key], { safe: true, allowMacros: draftMacroBodyFields.has(key) });
    }
    values[key] = value;
  }
  return { values, section: data.section };
}

function validateFavorite(data) {
  plainObject(data, 'data');
  exactKeys(data, ['name', 'author'], 'favorite data');
  boundedText(data.name, 'data.name', 200);
  boundedText(data.author, 'data.author', 80);
  // These client values are shape-checked only. The store replaces them with the
  // name and author from the currently published workshop entry.
  return { name: data.name, author: data.author };
}

export function validateArchiveRequest(body, username, vocabulary) {
  plainObject(body, '请求体');
  exactKeys(body, ['kind', 'id', 'expectedRevision', 'ifUpdatedAt', 'data', 'remove', 'legacySnapshot'], '请求体');
  if (Object.hasOwn(body, 'legacySnapshot')) {
    check(body.legacySnapshot === true && body.kind === 'private' && !body.remove, '旧版快照只能备份到私人档案');
  }
  check(['private', 'draft', 'favorite', 'license', 'ledger'].includes(body.kind), 'kind 不合法');
  check(typeof body.id === 'string' && ARCHIVE_ID.test(body.id), 'id 必须为 1 至 96 位字母、数字、点、下划线或短横线');
  check(Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 0 && body.expectedRevision < Number.MAX_SAFE_INTEGER,
    'expectedRevision 必须是小于最大安全整数的非负整数');
  if (body.remove !== undefined) check(typeof body.remove === 'boolean', 'remove 必须为布尔值');
  check(body.kind !== 'license' && body.kind !== 'ledger', 'license 和 ledger 只读');
  // A deleted and recreated item can have revision 1 again. Match the snapshot as well.
  const { kind, id, expectedRevision, ifUpdatedAt } = body;
  if (ifUpdatedAt !== undefined) check(expectedRevision > 0 && typeof ifUpdatedAt === 'string' &&
    ifUpdatedAt.length <= 32 && Number.isFinite(Date.parse(ifUpdatedAt)), 'ifUpdatedAt 不合法');

  if (body.remove === true) {
    check(body.data === undefined, '删除时不能同时传 data');
    return { kind, id, expectedRevision, ifUpdatedAt, remove: true };
  }
  check(body.remove !== true, 'remove 不合法');
  plainObject(body.data, 'data');

  let data;
  if (body.kind === 'private') {
    check(body.data?.meta?.id === body.id, '私有道具 data.meta.id 必须与 id 一致');
    check(body.data?.meta?.point_price === 0, '私有道具 meta.point_price 必须为 0');
    const packageRevision = body.data?.meta?.revision;
    check(Number.isSafeInteger(packageRevision) && packageRevision > 0, '私有道具 meta.revision 必须是正整数');
    if (body.legacySnapshot) validatePersonalSnapshot(body.data);
    else validateProductPackage(body.data, vocabulary);
    data = attributeProduct(body.data, username).item;
  } else if (body.kind === 'draft') {
    data = validateDraft(body.data);
  } else {
    data = validateFavorite(body.data);
  }
  const json = boundedJson(data, 'data');
  return { kind, id, expectedRevision, ifUpdatedAt, data, json };
}

export function validateQuestClaim(body) {
  plainObject(body, '请求体');
  exactKeys(body, ['questId', 'reward', 'title', 'rank', 'completion'], '请求体');
  check(typeof body.questId === 'string' && /^[a-f0-9]{32}$/.test(body.questId), 'questId 必须是 32 位小写十六进制字符串');
  check(Number.isSafeInteger(body.reward) && body.reward >= 1 && body.reward <= 99_999, 'reward 必须是 1 至 99999 的整数');
  const title = boundedText(body.title, 'title', 80, { safe: true });
  check(body.rank === undefined || questRanks.includes(body.rank), 'rank 不是有效的任务等级');
  check(body.completion === undefined || ['system', 'manual'].includes(body.completion), 'completion 不是有效的完成方式');
  return { questId: body.questId, reward: body.reward, title, rank: body.rank ?? '', completion: body.completion ?? '' };
}

export function installAccountData(db) {
  db.transaction(() => {
    // SQLite cannot widen the existing CHECK constraint in place.
    const ledger = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'point_ledger'").get();
    const migrateLedger = ledger && !ledger.sql.includes("'workshop_sale'");
    const ledgerSequence = migrateLedger && db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'point_ledger'").get()?.seq;
    if (migrateLedger) db.exec('ALTER TABLE point_ledger RENAME TO legacy_point_ledger');
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_archive (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('private', 'draft', 'favorite')),
        id TEXT NOT NULL CHECK(length(id) BETWEEN 1 AND 96),
        revision INTEGER NOT NULL CHECK(revision > 0),
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(user_id, kind, id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_user_archive_page
        ON user_archive(user_id, kind, updated_at DESC, id);

      CREATE TABLE IF NOT EXISTS point_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('set', 'collect', 'redeem', 'refund', 'quest', 'workshop_sale')),
        amount INTEGER NOT NULL CHECK(typeof(amount) = 'integer' AND amount BETWEEN -${Number.MAX_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}),
        balance INTEGER NOT NULL CHECK(typeof(balance) = 'integer' AND balance BETWEEN 0 AND 999999999),
        label TEXT NOT NULL DEFAULT '',
        reference_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS quest_claims (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        quest_id TEXT NOT NULL CHECK(length(quest_id) = 32),
        reward INTEGER NOT NULL CHECK(reward BETWEEN 1 AND 99999),
        title TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        PRIMARY KEY(user_id, quest_id)
      ) WITHOUT ROWID;
    `);
    if (migrateLedger) {
      db.exec(`
        INSERT INTO point_ledger(id, user_id, kind, amount, balance, label, reference_id, created_at)
          SELECT id, user_id, kind, amount, balance, label, reference_id, created_at FROM legacy_point_ledger;
        DROP TABLE legacy_point_ledger;
      `);
      if (ledgerSequence !== undefined) {
        const updated = db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'point_ledger'").run(ledgerSequence);
        if (!updated.changes) db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('point_ledger', ?)").run(ledgerSequence);
      }
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_point_ledger_page ON point_ledger(user_id, id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_point_ledger_reference
        ON point_ledger(user_id, kind, reference_id) WHERE reference_id <> '';
    `);
  }).immediate();
}

export function createArchiveStore(db, workshop) {
  const matches = (previous, command) => (previous?.revision ?? 0) === command.expectedRevision &&
    (command.ifUpdatedAt === undefined || command.ifUpdatedAt === previous?.updated_at);
  const rowFor = (userId, kind, id) => db.prepare(`SELECT id, revision, data_json, updated_at
    FROM user_archive WHERE user_id = ? AND kind = ? AND id = ?`).get(userId, kind, id);

  const save = db.transaction((userId, command) => {
    const previous = rowFor(userId, command.kind, command.id);
    if (!matches(previous, command)) return { kind: 'conflict' };

    let data = command.data;
    if (command.kind === 'favorite') {
      const offer = workshop.getPublishedItem(command.id, userId);
      if (!offer) return { kind: 'missingOffer' };
      data = { name: offer.name, author: offer.authorName };
    }
    const json = command.kind === 'favorite' ? JSON.stringify(data) : command.json;
    const revision = command.expectedRevision + 1;
    const updatedAt = entryTimestamp(previous?.updated_at || '');
    db.prepare(`INSERT INTO user_archive(user_id, kind, id, revision, data_json, updated_at)
      VALUES (@userId, @kind, @id, @revision, @data, @updatedAt)
      ON CONFLICT(user_id, kind, id) DO UPDATE SET revision=excluded.revision,
        data_json=excluded.data_json, updated_at=excluded.updated_at`).run({
      userId, kind: command.kind, id: command.id, revision, data: json, updatedAt,
    });
    return { kind: 'ok', item: { id: command.id, revision, data, updatedAt } };
  });

  const remove = db.transaction((userId, command) => {
    const previous = rowFor(userId, command.kind, command.id);
    if (!previous) return command.expectedRevision === 0 ? { kind: 'missing' } : { kind: 'conflict' };
    if (!matches(previous, command)) return { kind: 'conflict' };
    db.prepare('DELETE FROM user_archive WHERE user_id = ? AND kind = ? AND id = ? AND revision = ?')
      .run(userId, command.kind, command.id, command.expectedRevision);
    return { kind: 'ok' };
  });

  const page = db.transaction((userId, kind, offset, limit) => {
    if (kind === 'license') {
      const { total } = db.prepare('SELECT COUNT(*) AS total FROM workshop_collections WHERE user_id = ?').get(userId);
      const items = db.prepare(`SELECT entry_id AS id, name, content, author_name AS authorName
        FROM workshop_collections WHERE user_id = ? ORDER BY entry_id LIMIT ? OFFSET ?`).all(userId, limit, offset);
      return { items, total, offset, limit };
    }
    const { total } = db.prepare('SELECT COUNT(*) AS total FROM user_archive WHERE user_id = ? AND kind = ?').get(userId, kind);
    const rows = db.prepare(`SELECT id, revision, data_json, updated_at FROM user_archive
      WHERE user_id = ? AND kind = ? ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`).all(userId, kind, limit, offset);
    const items = rows.map(row => ({
      id: row.id,
      revision: row.revision,
      data: JSON.parse(row.data_json),
      updatedAt: row.updated_at,
      ...(kind === 'favorite' ? { offer: workshop.getPublishedItem(row.id, userId) } : {}),
    }));
    return { items, total, offset, limit };
  });

  return { save: save.immediate, remove: remove.immediate, page };
}

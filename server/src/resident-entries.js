import { randomUUID } from 'node:crypto';
import { plain, record } from './product-text.js';
import { ValidationError } from './validation.js';

const MAX_ENTRIES = 64;
const insertEntry = `INSERT INTO resident_entries(id, name, content, enabled, entry_order, revision)
  VALUES (@id, @name, @content, @enabled, @order, 1)`;

export function installResidentEntries(db) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS resident_entries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK(length(name) BETWEEN 1 AND 80),
        content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 6000),
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        entry_order INTEGER NOT NULL CHECK(entry_order BETWEEN 0 AND 9999),
        revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER})
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS resident_entry_catalog (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        version INTEGER NOT NULL CHECK(version BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER})
      );
    `);
    // Only the transaction creating the catalog installs the original terminal defaults.
    const first = db.prepare(`INSERT INTO resident_entry_catalog(singleton, version) VALUES (1, 1)
      ON CONFLICT(singleton) DO NOTHING`).run();
    if (!first.changes) return;
    const insert = db.prepare(insertEntry);
    insert.run({ id: 'intro', name: '阿卡狄亚终端 · 简介', enabled: 1, order: 110,
      content: '阿卡狄亚终端连接不同世界的旅人。旅人可以完成委托赚取狄隆，在万界交易中心收录兑换权，再从兑换中心取得实物。狄隆与当地货币分别结算。目录、兑换权和物品设定不代表当前持有，实物与穿戴状态以本世界剧情及记录为准。' });
    insert.run({ id: 'slots', name: '装备分类 · 栏位占位', enabled: 0, order: 109,
      content: '外层：头部、上装、胸衣、手臂、手部、腰部、下装、内裤、袜子、鞋履、饰品、全身、主手、副手\n私密：头部、颈部、胸部、躯干、左臂、右臂、私处、后庭、左腿、右腿、全身\n其他：无具体部位' });
  }).immediate();
}

function validateRequest(body) {
  record(body, '请求体', ['id', 'name', 'content', 'enabled', 'order', 'expectedRevision']);
  const { id, name, content, enabled, order, expectedRevision } = body;
  if (Object.hasOwn(body, 'id') && (typeof id !== 'string' || !/^[\w.-]{1,96}$/.test(id))) {
    throw new ValidationError('id 不合法，新建时请省略 id');
  }
  if (!Number.isSafeInteger(expectedRevision) || (id ? expectedRevision < 1 : expectedRevision !== 0)) {
    throw new ValidationError('新建时 expectedRevision 必须为 0，更新时必须为正整数');
  }
  // Reject line breaks and controls before trimming so they cannot disappear at the edges.
  if (typeof name !== 'string' || /[\p{Cc}\u2028\u2029]/u.test(name) || !name.trim() || !plain(name.trim(), 80)) {
    throw new ValidationError('name 必须是 1 至 80 个字符的单行纯文本');
  }
  if (!plain(content, 6000, true, true) || !content.trim() || content.includes('\t')) {
    throw new ValidationError('content 必须是 1 至 6000 个字符的非空纯文本');
  }
  if (typeof enabled !== 'boolean') throw new ValidationError('enabled 必须为布尔值');
  if (!Number.isInteger(order) || order < 0 || order > 9999) throw new ValidationError('order 必须为 0 至 9999 的整数');
  return { id: id ?? randomUUID(), name: name.trim(), content, enabled: Number(enabled), order, expectedRevision };
}

export function createResidentEntryStore(db) {
  const version = db.prepare('SELECT version FROM resident_entry_catalog WHERE singleton = 1').pluck();
  const rows = db.prepare(`SELECT id, name, content, enabled, entry_order AS "order", revision
    FROM resident_entries ORDER BY entry_order DESC, id ASC`);
  const read = db.transaction(() => ({
    version: version.get(), items: rows.all().map(row => ({ ...row, enabled: Boolean(row.enabled) })),
  }));

  const count = db.prepare('SELECT COUNT(*) FROM resident_entries').pluck();
  const duplicate = db.prepare('SELECT 1 FROM resident_entries WHERE name = ? AND id <> ?');
  const insert = db.prepare(insertEntry);
  const update = db.prepare(`UPDATE resident_entries SET name = @name, content = @content,
    enabled = @enabled, entry_order = @order, revision = revision + 1 WHERE id = @id AND revision = @expectedRevision`);
  const advance = db.prepare('UPDATE resident_entry_catalog SET version = version + 1 WHERE singleton = 1 RETURNING version').pluck();

  // The repository holds an IMMEDIATE transaction from the permission check through the version bump.
  function save(body) {
    const entry = validateRequest(body);
    const { expectedRevision, ...item } = entry;
    if (duplicate.get(item.name, item.id)) return { kind: 'duplicate' };
    if (expectedRevision === 0) {
      if (count.get() >= MAX_ENTRIES) return { kind: 'full' };
      insert.run(item);
    } else if (!update.run(entry).changes) {
      return { kind: 'conflict' };
    }
    return { version: advance.get(), item: { ...item, enabled: Boolean(item.enabled), revision: expectedRevision + 1 } };
  }
  return { read, save };
}

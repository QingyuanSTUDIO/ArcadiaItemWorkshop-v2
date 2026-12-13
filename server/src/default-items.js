import { validateDefaultItemRequest } from './default-item-validation.js';

export function installDefaultItems(db) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS default_items (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        revision INTEGER NOT NULL CHECK(revision > 0),
        package_json TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS default_item_catalog (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        version INTEGER NOT NULL CHECK(version BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER})
      );
      INSERT INTO default_item_catalog(singleton, version) VALUES (1, 0) ON CONFLICT(singleton) DO NOTHING;
    `);
  }).immediate();
}

export function createDefaultItemStore(db, readVocabulary) {
  const summary = db.prepare(`SELECT version, (SELECT COUNT(*) FROM default_items) AS total
    FROM default_item_catalog WHERE singleton = 1`);
  const products = db.prepare('SELECT package_json FROM default_items ORDER BY id LIMIT ? OFFSET ?').pluck();
  const position = db.prepare('SELECT COUNT(*) FROM default_items WHERE id < ?').pluck();
  const page = db.transaction((offset = 0, locate = null) => {
    const limit = 50;
    const { version, total } = summary.get();
    // Locate a just-published ID in the same snapshot as the page, even after concurrent inserts.
    if (locate !== null) offset = Math.floor(position.get(locate) / limit) * limit;
    const items = products.all(limit, offset).map(json => JSON.parse(json));
    return { items, total, limit, offset, version };
  });

  const publisher = db.prepare("SELECT username FROM users WHERE id = ? AND role = 'admin'");
  const revisionOf = db.prepare('SELECT revision FROM default_items WHERE id = ?').pluck();
  const duplicate = db.prepare('SELECT 1 FROM default_items WHERE name = ? AND id <> ?');
  const save = db.prepare(`INSERT INTO default_items(id, name, revision, package_json) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, revision = excluded.revision, package_json = excluded.package_json`);
  const advance = db.prepare('UPDATE default_item_catalog SET version = version + 1 WHERE singleton = 1 RETURNING version');

  const publish = db.transaction((userId, body) => {
    // The role can change while the HTTP request body is arriving.
    const admin = publisher.get(userId);
    if (!admin) return { kind: 'forbidden' };
    const { item, expectedRevision, json } = validateDefaultItemRequest(body, admin.username, readVocabulary());
    const { id, revision } = item.meta;
    if ((revisionOf.get(id) ?? 0) !== expectedRevision || revision !== expectedRevision + 1) {
      return { kind: 'conflict' };
    }
    const name = item.item.item_name.trim();
    if (duplicate.get(name, id)) return { kind: 'duplicate' };
    save.run(id, name, revision, json);
    const { version } = advance.get();
    return { item, version };
  });
  return { page, publish: publish.immediate };
}

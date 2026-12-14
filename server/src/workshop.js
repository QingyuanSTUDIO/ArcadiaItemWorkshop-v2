import { randomUUID } from 'node:crypto';
import { validateStoredWorkshopProduct, validateWorkshopContent } from './workshop-vocabulary.js';

export function isWorkshopQueue(module) {
  return module === 'review' || module === 'delisted';
}

export function installWorkshopInteractions(db) {
  db.transaction(() => {
    // Keep the legacy two-state CHECK. A delisted work can never match a published query or creator total.
    if (!db.pragma('table_info(worldbook_entries)').some(column => column.name === 'delisted')) {
      db.exec(`ALTER TABLE worldbook_entries ADD COLUMN delisted INTEGER NOT NULL DEFAULT 0
        CHECK(delisted = 0 OR (delisted = 1 AND module = 'workshop' AND moderation_status = 'review'))`);
    }
    // SQLite cannot extend the legacy CHECK constraint in place.
    const schema = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='worldbook_reactions'`).get();
    const migrate = schema && !schema.sql.includes('dislike');
    if (migrate) db.exec('ALTER TABLE worldbook_reactions RENAME TO legacy_worldbook_reactions');
    db.exec(`
      CREATE TABLE IF NOT EXISTS worldbook_reactions (
        entry_id TEXT NOT NULL REFERENCES worldbook_entries(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reaction TEXT NOT NULL CHECK(reaction IN ('like', 'dislike', 'report')),
        created_at TEXT NOT NULL,
        PRIMARY KEY(entry_id, user_id, reaction)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workshop_vote ON worldbook_reactions(entry_id, user_id)
        WHERE reaction IN ('like', 'dislike');
      CREATE INDEX IF NOT EXISTS idx_workshop_dislikes ON worldbook_reactions(entry_id) WHERE reaction = 'dislike';
      CREATE TABLE IF NOT EXISTS workshop_collectors (
        entry_id TEXT NOT NULL REFERENCES worldbook_entries(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY(entry_id, user_id)
      ) WITHOUT ROWID;
      -- Snapshots belong to the collector and outlive the original entry.
      CREATE TABLE IF NOT EXISTS workshop_collections (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL,
        name TEXT NOT NULL,
        content TEXT NOT NULL,
        author_name TEXT NOT NULL,
        origin_author_id TEXT,
        PRIMARY KEY(user_id, entry_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_workshop_creator ON worldbook_entries(author_id, id, like_count, download_count)
        WHERE module = 'workshop' AND moderation_status = 'published';
    `);
    // NULL marks a legacy license. New authorless licenses store an empty ID and never fall back.
    if (!db.pragma('table_info(workshop_collections)').some(column => column.name === 'origin_author_id')) {
      db.exec('ALTER TABLE workshop_collections ADD COLUMN origin_author_id TEXT');
    }
    if (migrate) db.exec(`
      INSERT INTO worldbook_reactions SELECT entry_id, user_id, reaction, created_at FROM legacy_worldbook_reactions;
      DROP TABLE legacy_worldbook_reactions;
    `);
  }).immediate();
}

export function entryTimestamp(previous) {
  const last = Date.parse(previous);
  return new Date(last >= Date.now() ? last + 1 : Date.now()).toISOString();
}

export function createWorkshop(db, entryRow, points, readVocabulary, equippedTitle) {
  function describe(rows, viewerId) {
    const votes = new Map();
    const owned = new Set();
    if (rows.length && viewerId) {
      const ids = rows.map(row => row.id);
      const placeholders = ids.map(() => '?').join(',');
      const sql = `SELECT entry_id, reaction FROM worldbook_reactions WHERE user_id = ?
        AND reaction IN ('like', 'dislike') AND entry_id IN (${placeholders})`;
      for (const vote of db.prepare(sql).all(viewerId, ...ids)) votes.set(vote.entry_id, vote.reaction);
      const collected = db.prepare(`SELECT entry_id FROM workshop_collections WHERE user_id = ? AND entry_id IN (${placeholders})`);
      for (const id of collected.pluck().all(viewerId, ...ids)) owned.add(id);
    }
    const titles = new Map();
    return rows.map(row => {
      if (!titles.has(row.author_id)) titles.set(row.author_id, equippedTitle(row.author_id, row));
      const authorTitleDetails = titles.get(row.author_id);
      return { ...entryRow(row), myVote: votes.get(row.id) || '', owned: owned.has(row.id),
        authorTitle: authorTitleDetails.name, authorTitleDetails };
    });
  }

  function itemFor(id, viewerId) {
    const row = db.prepare(`SELECT e.*, u.username AS author_name, u.role, u.creator_flags, u.equipped_title FROM worldbook_entries e
      LEFT JOIN users u ON u.id = e.author_id WHERE e.id = ? AND e.module = 'workshop'`).get(id);
    return describe([row], viewerId)[0];
  }

  function publishedItem(id, viewerId) {
    const row = db.prepare(`SELECT e.*, u.username AS author_name, u.role, u.creator_flags, u.equipped_title
      FROM worldbook_entries e LEFT JOIN users u ON u.id = e.author_id
      WHERE e.id = ? AND e.module = 'workshop' AND e.moderation_status = 'published'`).get(id);
    return row ? describe([row], viewerId)[0] : null;
  }

  const save = db.transaction(entry => {
    const product = validateWorkshopContent(entry.content, readVocabulary());
    const { id, authorId, name, uid, worldbookName, createOnly, ifUpdatedAt } = entry;
    if ((createOnly && id) || (!id && ifUpdatedAt !== undefined)) return { kind: 'conflict' };
    const fields = 'id, author_id, worldbook_name, uid, updated_at';
    const original = id && db.prepare(`SELECT ${fields} FROM worldbook_entries WHERE id = ? AND module = 'workshop'`).get(id);
    if (id && !original) return { kind: 'missing' };
    if (original && original.author_id !== authorId) return { kind: 'forbidden' };
    if (original && (original.uid !== uid || original.worldbook_name !== worldbookName || original.updated_at !== ifUpdatedAt)) {
      return { kind: 'conflict' };
    }
    // Only legacy raw entries share a namespace with the original worldbook. A validated
    // v2 product has its own ID and a separate destination in the terminal.
    if (!product?.item?.item_type && db.prepare(`SELECT 1 FROM worldbook_entries WHERE module = 'worldbook' AND name = ?`).get(name)) {
      return { kind: 'reserved' };
    }
    const matches = db.prepare(`SELECT ${fields} FROM worldbook_entries WHERE module = 'workshop' AND name = ? LIMIT 2`).all(name);
    const same = matches[0];
    if (matches.length > 1 || (same && (createOnly || (id && same.id !== id) || same.author_id !== authorId))) {
      return { kind: 'duplicate' };
    }
    // Legacy uploads without an id can still update their own, unambiguous same-name entry.
    const target = original || same;
    const targetId = target?.id || randomUUID();
    const updatedAt = entryTimestamp(target?.updated_at);
    if (target) {
      if ((uid !== undefined && target.uid !== uid) || (worldbookName !== undefined && target.worldbook_name !== worldbookName)) {
        return { kind: 'conflict' };
      }
      const result = db.prepare(`UPDATE worldbook_entries SET name=@name, content=@content, category=@category,
        strategy_json=@strategyJson, position_json=@positionJson, enabled=@enabled, updated_at=@updatedAt
        WHERE id=@id AND module='workshop' AND author_id=@authorId AND uid=@uid AND worldbook_name=@worldbookName
          AND updated_at=@version`).run({ ...entry, id: targetId, uid: target.uid, worldbookName: target.worldbook_name,
          updatedAt, version: target.updated_at });
      if (!result.changes) return { kind: 'conflict' };
    } else {
      const result = db.prepare(`INSERT INTO worldbook_entries
        (id,module,worldbook_name,uid,name,content,category,strategy_json,position_json,enabled,author_id,created_at,updated_at)
        VALUES (@id,'workshop',@worldbookName,@uid,@name,@content,@category,@strategyJson,@positionJson,@enabled,@authorId,@createdAt,@updatedAt)
        ON CONFLICT DO NOTHING`).run({ ...entry, id: targetId, uid: uid || randomUUID(), worldbookName: worldbookName ?? '', updatedAt });
      if (!result.changes) return { kind: 'conflict' };
    }
    return { kind: 'ok', item: itemFor(targetId, authorId) };
  });

  function recordDownload(id, userId) {
    const result = db.prepare(`UPDATE worldbook_entries SET download_count = download_count + 1
      WHERE id = ? AND module = 'workshop' AND moderation_status = 'published'`).run(id);
    if (!result.changes) return false;
    db.prepare('INSERT OR IGNORE INTO workshop_collectors(entry_id, user_id) VALUES (?, ?)').run(id, userId);
    return true;
  }

  const download = db.transaction((id, userId) => recordDownload(id, userId) ? itemFor(id, userId) : null);

  const collect = db.transaction((id, userId, { free, expectedPrice, ifUpdatedAt }) => {
    const saved = db.prepare(`SELECT entry_id AS id, name, content, author_name AS authorName
      FROM workshop_collections WHERE user_id = ? AND entry_id = ?`).get(userId, id);
    if (saved) return { points: points.balance(userId), alreadyOwned: true, item: saved };

    const row = db.prepare(`SELECT e.id, e.name, e.content, e.updated_at, COALESCE(e.author_id, '') AS authorId,
        COALESCE(u.username, '') AS authorName
      FROM worldbook_entries e LEFT JOIN users u ON u.id = e.author_id
      WHERE e.id = ? AND e.module = 'workshop' AND e.moderation_status = 'published'`).get(id);
    if (!row) return { kind: 'missing' };
    const { updated_at, authorId, ...item } = row;
    if (updated_at !== ifUpdatedAt) return { kind: 'conflict' };
    // This can predate validation on publish. Validate before any debit.
    const pack = validateStoredWorkshopProduct(item.content);
    const price = pack?.meta?.point_price;
    if (!pack?.item || typeof pack.item !== 'object' || Array.isArray(pack.item) || !Number.isSafeInteger(price) || price < 0) {
      return { kind: 'invalid' };
    }
    if (price !== expectedPrice) return { kind: 'conflict' };
    const payment = points.collect(userId, price, { free, authorId, label: item.name, referenceId: id });
    if (payment.kind) return payment;
    db.prepare(`INSERT INTO workshop_collections(user_id, entry_id, name, content, author_name, origin_author_id)
      VALUES (@userId, @id, @name, @content, @authorName, @authorId)`).run({ userId, authorId, ...item });
    if (!recordDownload(id, userId)) throw new Error('Workshop entry changed during collection');
    return { points: payment.points, alreadyOwned: false, item };
  });

  const react = db.transaction((id, userId, reaction) => {
    const exists = db.prepare(`SELECT 1 FROM worldbook_entries WHERE id = ? AND module = 'workshop'
      AND moderation_status = 'published'`).get(id);
    if (!exists) return { kind: 'missing' };
    const now = new Date().toISOString();
    if (reaction === 'report') {
      const inserted = db.prepare(`INSERT OR IGNORE INTO worldbook_reactions(entry_id, user_id, reaction, created_at)
        VALUES (?, ?, 'report', ?)`).run(id, userId, now);
      if (!inserted.changes) return { kind: 'duplicate' };
      db.prepare(`UPDATE worldbook_entries SET report_count = report_count + 1,
        moderation_status = CASE WHEN report_count + 1 >= 10 THEN 'review' ELSE moderation_status END WHERE id = ?`).run(id);
    } else {
      const old = db.prepare(`DELETE FROM worldbook_reactions WHERE entry_id = ? AND user_id = ?
        AND reaction IN ('like', 'dislike') RETURNING reaction`).get(id, userId)?.reaction;
      const next = old === reaction ? '' : reaction;
      if (next) db.prepare(`INSERT INTO worldbook_reactions(entry_id, user_id, reaction, created_at)
        VALUES (?, ?, ?, ?)`).run(id, userId, next, now);
      // Counters may contain historical or admin-set totals. Apply only this user's delta.
      const delta = type => Number(next === type) - Number(old === type);
      // The unique vote index gives one live vote per account. Only a new dislike can reopen review.
      db.prepare(`UPDATE worldbook_entries SET like_count = MAX(0, like_count + @likes),
        dislike_count = MAX(0, dislike_count + @dislikes),
        moderation_status = CASE WHEN @dislikes > 0 AND
          (SELECT COUNT(*) FROM worldbook_reactions WHERE entry_id = @id AND reaction = 'dislike') > 15
          THEN 'review' ELSE moderation_status END WHERE id = @id`)
        .run({ id, likes: delta('like'), dislikes: delta('dislike') });
    }
    return { kind: 'accepted', item: itemFor(id, userId) };
  });

  return { describe, getPublishedItem: publishedItem, save: save.immediate, download: download.immediate, collect: collect.immediate, react: react.immediate };
}

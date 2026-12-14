import fs from 'node:fs';
import { createChatChannel } from './chat-channel.js';
import { createHash, randomInt } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { parseWorkshopPackage, productCategory, validateWorkshopContent } from './workshop-vocabulary.js';
import { createWorkshopVocabularyStore, installWorkshopVocabulary } from './workshop-vocabulary-store.js';
import { createLicenseUpdates } from './license-updates.js';
import { createWorkshop, entryTimestamp, installWorkshopInteractions, isWorkshopQueue } from './workshop.js';
import { createCreatorStore, installCreatorTitles } from './creator.js';
import { installTitleProgress } from './titles.js';
import { createPointStore, MAX_POINTS } from './points.js';
import { createDefaultItemStore, installDefaultItems } from './default-items.js';
import { createResidentEntryStore, installResidentEntries } from './resident-entries.js';
import { createArchiveStore, installAccountData } from './archive.js';

function installWorkshopFacets(db) {
  // Only migration and writes parse content. The list/count queries use ordinary SQLite indexes.
  db.table('extract_workshop_facets', {
    columns: ['kind', 'value'],
    *rows(content, category) {
      const pack = parseWorkshopPackage(content);
      yield ['productCategory', productCategory(pack?.meta?.category, category)];
      if (!pack) return;
      const type = pack.item?.item_type;
      if (typeof type === 'string' && type) yield ['itemType', type];
      if (typeof pack.item?.quality === 'string') yield ['quality', pack.item.quality];
      if (!Array.isArray(pack.meta?.tags)) return;
      const tags = new Set();
      for (const value of pack.meta.tags) {
        if (typeof value === 'string' && value.trim()) tags.add(value.trim().toLowerCase());
      }
      for (const tag of tags) yield ['tag', tag];
    },
  });
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workshop_facets (
        entry_id TEXT NOT NULL REFERENCES worldbook_entries(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY(entry_id, kind, value)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_workshop_facet ON workshop_facets(kind, value, entry_id);
      CREATE TABLE IF NOT EXISTS workshop_facet_migrations (kind TEXT PRIMARY KEY) WITHOUT ROWID;
    `);
    // Plain text and compact packages may never have an item_type. Mark the whole pass atomically.
    const migration = db.prepare("INSERT OR IGNORE INTO workshop_facet_migrations(kind) VALUES ('itemType')").run();
    if (!migration.changes) return;
    // Also supplies the category, quality and tags when upgrading directly from a pre-2.15 database.
    db.exec(`
      INSERT OR IGNORE INTO workshop_facets(entry_id, kind, value)
        SELECT e.id, t.kind, t.value FROM worldbook_entries e CROSS JOIN extract_workshop_facets(e.content, e.category) t
        WHERE e.module = 'workshop';
    `);
  }).immediate();

  // TEMP keeps the triggers on the same connection as the table function, including admin writes/transfers.
  db.exec(`
    CREATE TEMP TRIGGER workshop_facet_insert AFTER INSERT ON main.worldbook_entries
    WHEN NEW.module = 'workshop' BEGIN
      INSERT INTO workshop_facets SELECT NEW.id, kind, value FROM extract_workshop_facets(NEW.content, NEW.category);
    END;
    CREATE TEMP TRIGGER workshop_facet_update AFTER UPDATE OF content, module, category ON main.worldbook_entries
    WHEN OLD.module IS NOT NEW.module OR OLD.content IS NOT NEW.content OR OLD.category IS NOT NEW.category BEGIN
      DELETE FROM workshop_facets WHERE entry_id = OLD.id;
      INSERT INTO workshop_facets SELECT NEW.id, kind, value FROM extract_workshop_facets(NEW.content, NEW.category)
        WHERE NEW.module = 'workshop';
    END;
  `);
}

const worldbookOrders = new Map([
  ['newest', 'e.created_at DESC, e.id DESC'],
  ['oldest', 'e.created_at ASC, e.id ASC'],
  ['downloads_desc', 'e.download_count DESC, e.created_at DESC, e.id DESC'],
  ['downloads_asc', 'e.download_count ASC, e.created_at ASC, e.id ASC'],
  ['likes_desc', 'e.like_count DESC, e.created_at DESC, e.id DESC'],
  ['likes_asc', 'e.like_count ASC, e.created_at ASC, e.id ASC'],
]);

function worldbookQuery({ module, worldbookName, category, productCategory, itemType, authorId, author, query, tags = [], match, quality, sort, includeReview }) {
  const queue = isWorkshopQueue(module);
  const params = { module: queue ? 'workshop' : module };
  const conditions = ['e.module = @module'];
  if (module === 'workshop' && includeReview && authorId) conditions.push(`e.moderation_status IN ('published', 'review')`);
  else {
    conditions.push('e.moderation_status = @status');
    params.status = queue ? 'review' : 'published';
    if (queue) {
      conditions.push('e.delisted = @delisted');
      params.delisted = Number(module === 'delisted');
    }
  }
  if (worldbookName) { conditions.push('e.worldbook_name = @worldbookName'); params.worldbookName = worldbookName; }
  if (category) { conditions.push('e.category = @category'); params.category = category; }
  if (params.module === 'workshop' && productCategory) {
    conditions.push(`e.id IN (SELECT entry_id FROM workshop_facets WHERE kind = 'productCategory' AND value = @productCategory)`);
    params.productCategory = productCategory;
  }
  if (params.module === 'workshop' && itemType) {
    conditions.push(`e.id IN (SELECT entry_id FROM workshop_facets WHERE kind = 'itemType' AND value = @itemType)`);
    params.itemType = itemType;
  }
  if (authorId) { conditions.push('e.author_id = @authorId'); params.authorId = authorId; }
  if (author) { conditions.push('u.username = @author COLLATE NOCASE'); params.author = author; }
  if (tags.length) {
    const placeholders = tags.map((tag, index) => {
      params[`tag${index}`] = tag;
      return `@tag${index}`;
    });
    const all = tags.length > 1 && match !== 'any';
    if (all) params.tagCount = tags.length;
    conditions.push(`e.id IN (SELECT entry_id FROM workshop_facets WHERE kind = 'tag'
      AND value IN (${placeholders.join(',')}) ${all ? 'GROUP BY entry_id HAVING COUNT(*) = @tagCount' : ''})`);
  }
  if (quality) {
    conditions.push(`e.id IN (SELECT entry_id FROM workshop_facets WHERE kind = 'quality' AND value = @quality)`);
    params.quality = quality;
  }
  if (query) {
    const tagMatch = params.module === 'workshop'
      ? `OR EXISTS (SELECT 1 FROM workshop_facets t WHERE t.entry_id = e.id AND t.kind = 'tag' AND instr(t.value, @query))` : '';
    conditions.push(`(instr(lower(e.name), @query) OR instr(lower(u.username), @query) ${tagMatch})`);
    params.query = query.toLowerCase();
  }
  const users = 'LEFT JOIN users u ON u.id = e.author_id';
  const where = `WHERE ${conditions.join(' AND ')}`;
  const order = worldbookOrders.get(sort) || worldbookOrders.get('newest');
  return {
    params,
    count: `SELECT COUNT(*) AS total FROM worldbook_entries e ${query || author ? users : ''} ${where}`,
    select: `SELECT e.*, u.username AS author_name, u.role, u.creator_flags, u.equipped_title
      FROM worldbook_entries e ${users} ${where} ORDER BY ${order}`,
  };
}

export function openDatabase(filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      format_version INTEGER NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      entry_json TEXT NOT NULL,
      item_order INTEGER NOT NULL DEFAULT 0,
      report_count INTEGER NOT NULL DEFAULT 0,
      moderation_status TEXT NOT NULL DEFAULT 'published' CHECK(moderation_status IN ('published', 'review')),
      status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('published', 'hidden', 'deleted')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      reporter_hash TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(item_id, reporter_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_items_public ON items(status, category, item_order, name);
    CREATE INDEX IF NOT EXISTS idx_reports_item ON reports(item_id);
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'admin')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
    CREATE TABLE IF NOT EXISTS revoked_sessions (
      digest TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_revoked_expiry ON revoked_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS point_redemptions (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL,
      price INTEGER NOT NULL CHECK(price >= 0),
      refunded INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(user_id, operation_id)
    ) WITHOUT ROWID;
    -- Keep existing price-only operations intact. Retries outlive the referenced catalog entry.
    CREATE TABLE IF NOT EXISTS point_redemption_sources (
      user_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      default_item_id TEXT,
      offer_id TEXT,
      CHECK ((default_item_id IS NULL) <> (offer_id IS NULL)),
      PRIMARY KEY(user_id, operation_id),
      FOREIGN KEY(user_id, operation_id) REFERENCES point_redemptions(user_id, operation_id) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS point_redemption_payouts (
      user_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      label TEXT NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0 CHECK(confirmed IN (0, 1)),
      commission_percent INTEGER NOT NULL DEFAULT 0 CHECK(commission_percent BETWEEN 0 AND 100),
      repeat_redemption INTEGER NOT NULL DEFAULT 0 CHECK(repeat_redemption IN (0, 1)),
      CHECK(author_id <> user_id),
      PRIMARY KEY(user_id, operation_id),
      FOREIGN KEY(user_id, operation_id) REFERENCES point_redemptions(user_id, operation_id) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_redemption_offer ON point_redemption_sources(user_id, offer_id) WHERE offer_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS workshop_commission_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      collection_percent INTEGER NOT NULL CHECK(collection_percent BETWEEN 0 AND 100),
      first_redemption_percent INTEGER NOT NULL CHECK(first_redemption_percent BETWEEN 0 AND 100),
      repeat_redemption_percent INTEGER NOT NULL CHECK(repeat_redemption_percent BETWEEN 0 AND 100)
    );
    CREATE TABLE IF NOT EXISTS workshop_commission_ledger (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('collect', 'redeem', 'repeat_redeem')),
      buyer_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      label TEXT NOT NULL,
      gross INTEGER NOT NULL,
      percent INTEGER NOT NULL CHECK(percent BETWEEN 1 AND 100),
      amount INTEGER NOT NULL CHECK(amount > 0 AND amount <= gross),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ip_bans (
      ip TEXT PRIMARY KEY,
      ban_until TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worldbook_entries (
      id TEXT PRIMARY KEY,
      module TEXT NOT NULL CHECK(module IN ('worldbook', 'workshop')),
      worldbook_name TEXT NOT NULL DEFAULT '',
      uid TEXT NOT NULL,
      name TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      strategy_json TEXT NOT NULL DEFAULT '{}',
      position_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      author_id TEXT,
      category TEXT NOT NULL DEFAULT '商品',
      download_count INTEGER NOT NULL DEFAULT 0,
      like_count INTEGER NOT NULL DEFAULT 0,
      report_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(module, worldbook_name, uid)
    );
    CREATE INDEX IF NOT EXISTS idx_worldbook_module ON worldbook_entries(module, updated_at);
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      like_count INTEGER NOT NULL DEFAULT 0,
      dislike_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('published', 'hidden')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_public ON chat_messages(status, created_at);
    CREATE TABLE IF NOT EXISTS chat_reactions (
      message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reaction TEXT NOT NULL CHECK(reaction IN ('like', 'dislike')),
      created_at TEXT NOT NULL,
      PRIMARY KEY(message_id, user_id)
    );
  `);
  for (const definition of [
    `points INTEGER NOT NULL DEFAULT 0 CHECK(typeof(points) = 'integer' AND points BETWEEN 0 AND ${MAX_POINTS})`,
    "last_ip TEXT NOT NULL DEFAULT ''",
    "ban_until TEXT NOT NULL DEFAULT ''",
    "ban_type TEXT NOT NULL DEFAULT ''",
    "chat_active_at TEXT NOT NULL DEFAULT ''",
    "chat_muted_until TEXT NOT NULL DEFAULT ''",
    "chat_muted_reason TEXT NOT NULL DEFAULT ''",
    "chat_sent_at TEXT NOT NULL DEFAULT ''",
  ]) {
    try { db.exec(`ALTER TABLE users ADD COLUMN ${definition}`); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }
  }
  try { db.exec("ALTER TABLE worldbook_entries ADD COLUMN category TEXT NOT NULL DEFAULT '商品'"); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }
  for (const column of ['download_count', 'like_count', 'dislike_count', 'report_count']) {
    try { db.exec(`ALTER TABLE worldbook_entries ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }
  }
  try { db.exec("ALTER TABLE worldbook_entries ADD COLUMN moderation_status TEXT NOT NULL DEFAULT 'published'"); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }
  const payoutColumns = db.pragma('table_info(point_redemption_payouts)').map(column => column.name);
  if (!payoutColumns.includes('commission_percent')) {
    db.exec('ALTER TABLE point_redemption_payouts ADD COLUMN commission_percent INTEGER NOT NULL DEFAULT 0 CHECK(commission_percent BETWEEN 0 AND 100)');
  }
  if (!payoutColumns.includes('repeat_redemption')) {
    db.exec('ALTER TABLE point_redemption_payouts ADD COLUMN repeat_redemption INTEGER NOT NULL DEFAULT 0 CHECK(repeat_redemption IN (0, 1))');
  }
  const chatColumns = db.pragma('table_info(chat_messages)').map(column => column.name);
  for (const column of ['anonymous_number', 'sender_name', 'sender_title', 'sender_title_id', 'persona', 'world', 'terminal']) {
    if (!chatColumns.includes(column)) db.exec(`ALTER TABLE chat_messages ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
  }
  db.exec(`UPDATE users SET chat_sent_at = COALESCE((SELECT MAX(created_at) FROM chat_messages WHERE user_id = users.id), '')
    WHERE chat_sent_at = ''`);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_chat_user_time ON chat_messages(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_worldbook_name ON worldbook_entries(module, name);
    CREATE INDEX IF NOT EXISTS idx_worldbook_time ON worldbook_entries(module, moderation_status, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_worldbook_category ON worldbook_entries(module, moderation_status, category, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_worldbook_author ON worldbook_entries(module, author_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_worldbook_downloads ON worldbook_entries(module, moderation_status, download_count, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_worldbook_likes ON worldbook_entries(module, moderation_status, like_count, created_at, id);
  `);
  installWorkshopVocabulary(db);
  installWorkshopFacets(db);
  installWorkshopInteractions(db);
  installAccountData(db);
  installTitleProgress(db);
  installCreatorTitles(db);
  installDefaultItems(db);
  installResidentEntries(db);
  return db;
}

export function createRepository(db, reportLimit = 5) {
  const insertItem = db.prepare(`
    INSERT INTO items (id, name, category, format_version, author, tags_json, entry_json, item_order, created_at, updated_at)
    VALUES (@id, @name, @category, @formatVersion, @author, @tagsJson, @entryJson, @itemOrder, @createdAt, @updatedAt)
  `);
  const getPublic = db.prepare("SELECT * FROM items WHERE id = ? AND status = 'published'");
  const getAny = db.prepare('SELECT * FROM items WHERE id = ?');
  const getUserByUsername = db.prepare('SELECT * FROM users WHERE username = ?');
  const getUserById = db.prepare('SELECT id, username, role, points, last_ip, ban_until, ban_type, chat_active_at, chat_muted_until, chat_muted_reason, created_at, updated_at FROM users WHERE id = ?');
  const parseJsonObject = value => {
    try {
      const parsed = JSON.parse(value || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  };
  const entryRow = row => ({
    id: row.id, module: row.module, worldbookName: row.worldbook_name, uid: row.uid, name: row.name,
    content: row.content, category: row.category || '商品', strategy: parseJsonObject(row.strategy_json),
    position: parseJsonObject(row.position_json), enabled: Boolean(row.enabled), authorId: row.author_id,
    authorName: row.author_name || '', downloadCount: Number(row.download_count) || 0,
    likeCount: Number(row.like_count) || 0, dislikeCount: Number(row.dislike_count) || 0,
    reportCount: Number(row.report_count) || 0, moderationStatus: row.delisted ? 'delisted' : row.moderation_status || 'published',
    createdAt: row.created_at, updatedAt: row.updated_at,
  });
  const mainItem = db.prepare('SELECT package_json FROM default_items WHERE id = ?').pluck();
  // Only legacy licenses may fall back to the original server-owned entry ID.
  const license = db.prepare(`SELECT c.content, c.name AS label, COALESCE(c.origin_author_id, e.author_id) AS authorId
    FROM workshop_collections c LEFT JOIN worldbook_entries e
      ON c.origin_author_id IS NULL AND e.id = c.entry_id AND e.module = 'workshop'
    WHERE c.user_id = ? AND c.entry_id = ?`);
  const points = createPointStore(db, (userId, defaultItemId, offerId) => {
    const source = defaultItemId !== null ? { content: mainItem.get(defaultItemId) } : license.get(userId, offerId);
    return source && { price: parseWorkshopPackage(source.content)?.meta?.redeem_price,
      authorId: source.authorId, label: source.label };
  });
  const vocabulary = createWorkshopVocabularyStore(db);
  const creators = createCreatorStore(db);
  const workshop = createWorkshop(db, entryRow, points, vocabulary.read, creators.equipped);
  const archive = createArchiveStore(db, workshop);
  const defaultItems = createDefaultItemStore(db, vocabulary.read);
  const residentEntries = createResidentEntryStore(db);
  const terminalFor = id => String(createHash('sha256').update(id).digest().readUInt32BE() % 1000000).padStart(6, '0');
  const chatSelect = `SELECT m.*, u.username, u.chat_active_at, u.role AS author_role, u.chat_muted_until
    FROM chat_messages m JOIN users u ON u.id = m.user_id`;
  const chatById = db.prepare(`${chatSelect} WHERE m.id = ?`);
  const chatSender = db.prepare('SELECT username, role, creator_flags, equipped_title FROM users WHERE id = ?');
  const chatRow = row => {
    const message = { id: row.id, content: row.content, createdAt: row.created_at,
      likeCount: row.like_count, dislikeCount: row.dislike_count, anonymous: Boolean(row.anonymous_number) };
    // The same allowlist covers public lists, send responses and both reactions.
    if (message.anonymous) return { ...message, username: `匿名旅者 #${row.anonymous_number}` };
    const lastActive = Date.parse(row.chat_active_at);
    const titleDetails = creators.chatTitle(row);
    return { ...message, activeMinutes: Number.isFinite(lastActive) ? Math.max(0, Math.min(10080, Math.floor((Date.now() - lastActive) / 60000))) : null,
      userId: row.user_id, username: row.sender_name || row.username, authorRole: row.author_role,
      title: titleDetails.name, titleDetails, persona: row.persona, world: row.world, terminal: row.terminal || terminalFor(row.user_id),
      muted: Date.parse(row.chat_muted_until) > Date.now(), active: Date.now() - lastActive < 20 * 60 * 1000 };
  };
  const adminChatRow = row => ({ ...chatRow(row), userId: row.user_id, username: row.username, authorRole: row.author_role,
    muted: Date.parse(row.chat_muted_until) > Date.now(), status: row.status, updatedAt: row.updated_at });
  const insertReport = db.prepare('INSERT INTO reports (item_id, reporter_hash, reason, created_at) VALUES (?, ?, ?, ?)');
  const channel = createChatChannel(db);
  function chatPage({ since = '', sinceId = '', before = '', beforeId = '', limit = 50 } = {}) {
    const clauses = ["m.status = 'published'"], params = [];
    const after = !!since;
    const timestamp = since || before, id = after ? sinceId : beforeId;
    if (timestamp) {
      const op = after ? '>' : '<';
      if (id) {
        // 同一毫秒内多条留言按 SQLite 插入顺序翻页。锚点被删除时允许重叠，客户端按 ID 去重。
        clauses.push(`(m.created_at ${op} ? OR (m.created_at = ? AND m.rowid ${op} COALESCE(
          (SELECT rowid FROM chat_messages WHERE id = ? AND created_at = ? AND status='published'),
          ${after ? '0' : '9223372036854775807'})))`);
        params.push(timestamp, timestamp, id, timestamp);
      } else { clauses.push(`m.created_at ${op} ?`); params.push(timestamp); }
    }
    const size = Number.isInteger(limit) ? Math.max(1, Math.min(200, limit)) : 50;
    const order = after && sinceId ? 'ASC' : 'DESC';
    const rows = db.prepare(`${chatSelect} WHERE ${clauses.join(' AND ')}
      ORDER BY m.created_at ${order}, m.rowid ${order} LIMIT ?`).all(...params, size + 1);
    const page = rows.slice(0, size);
    return { messages: (order === 'DESC' ? page.reverse() : page).map(chatRow), hasMore: rows.length > size };
  }
  const updateReportCount = db.prepare(`
    UPDATE items
    SET report_count = (SELECT COUNT(*) FROM reports WHERE item_id = ?),
        status = CASE WHEN (SELECT COUNT(*) FROM reports WHERE item_id = ?) >= ? THEN 'hidden' ELSE status END,
        updated_at = ?
    WHERE id = ?
  `);

  const reportTransaction = db.transaction((id, reporterHash, reason, now) => {
    if (!getPublic.get(id)) return { kind: 'missing' };
    try {
      insertReport.run(id, reporterHash, reason, now);
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return { kind: 'duplicate' };
      throw error;
    }
    updateReportCount.run(id, id, reportLimit, now, id);
    const item = db.prepare('SELECT report_count, status FROM items WHERE id = ?').get(id);
    return { kind: 'accepted', reportCount: item.report_count, hidden: item.status === 'hidden' };
  });

  return {
    revokeSession(digest, expiry) {
      db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').run(Date.now());
      db.prepare('INSERT OR IGNORE INTO revoked_sessions(digest, expires_at) VALUES (?, ?)').run(digest, expiry);
    },
    sessionRevoked(digest) { return !!db.prepare('SELECT 1 FROM revoked_sessions WHERE digest = ?').get(digest); },
    adminOverview(days) {
      const entries = db.prepare(`SELECT COUNT(*) AS total,
        COUNT(CASE WHEN module = 'workshop' AND moderation_status = 'review' AND delisted = 0 THEN 1 END) AS pending,
        COUNT(CASE WHEN module = 'worldbook' THEN 1 END) AS worldbook,
        COUNT(CASE WHEN module = 'workshop' AND moderation_status = 'published' THEN 1 END) AS workshop,
        (SELECT COUNT(*) FROM default_items) AS defaults,
        (SELECT COUNT(*) FROM resident_entries) AS resident
        FROM worldbook_entries`).get();
      const latest = db.prepare(`SELECT username, role, created_at FROM users
        ORDER BY created_at DESC, rowid DESC LIMIT 5`).all();
      const totals = db.prepare(`SELECT (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM chat_messages) AS messages`).get();
      const start = new Date(Date.now() + 8 * 3600000);
      start.setUTCHours(-8, 0, 0, 0);
      start.setUTCDate(start.getUTCDate() - days + 1);
      const dailyCounts = table => new Map(db.prepare(`SELECT date(created_at, '+8 hours') AS day, COUNT(*) AS n
        FROM ${table} WHERE created_at >= ? GROUP BY day`).all(start.toISOString()).map(row => [row.day, row.n]));
      const users = dailyCounts('users'), messages = dailyCounts('chat_messages');
      const trend = Array.from({length: days}, (_, i) => {
        const day = new Date(start.getTime() + i * 86400000 + 8 * 3600000).toISOString().slice(0, 10);
        return { day, users: users.get(day) || 0, messages: messages.get(day) || 0 };
      });
      return { entries, latest, totals, trend };
    },
    createUser(user) {
      db.prepare('INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (@id, @username, @passwordHash, @role, @createdAt, @updatedAt)').run(user);
      return getUserById.get(user.id);
    },
    findUser(username) { return getUserByUsername.get(username); },
    getUser(id) { return getUserById.get(id) || null; },
    listUsers() {
      const rows = db.prepare(`SELECT u.id, u.username, u.role, u.last_ip, u.ban_until, u.ban_type,
        u.chat_active_at, u.chat_muted_until, u.chat_muted_reason, u.created_at, u.updated_at, ib.ban_until AS ip_ban_until
        FROM users u LEFT JOIN ip_bans ib ON ib.ip = u.last_ip ORDER BY u.created_at`).all();
      return rows.map(row => ({ ...row, active: Number.isFinite(new Date(row.chat_active_at).getTime()) && Date.now() - new Date(row.chat_active_at).getTime() <= 20 * 60 * 1000, chat_muted: Number.isFinite(new Date(row.chat_muted_until).getTime()) && new Date(row.chat_muted_until).getTime() > Date.now(), account_banned: row.ban_type === 'account' && Number.isFinite(new Date(row.ban_until).getTime()) && new Date(row.ban_until).getTime() > Date.now(), ip_banned: Number.isFinite(new Date(row.ip_ban_until).getTime()) && new Date(row.ip_ban_until).getTime() > Date.now() }));
    },
    touchUserIp(id, ip) { db.prepare('UPDATE users SET last_ip = ?, updated_at = ? WHERE id = ?').run(ip, new Date().toISOString(), id); },
    touchChatActivity(id, now = new Date().toISOString()) { db.prepare('UPDATE users SET chat_active_at = ?, updated_at = ? WHERE id = ?').run(now, now, id); },
    getChatMutedUntil(id) { const row = db.prepare("SELECT chat_muted_until FROM users WHERE id = ? AND chat_muted_until <> ''").get(id); return row && new Date(row.chat_muted_until).getTime() > Date.now() ? row.chat_muted_until : null; },
    setChatMute(id, until, reason = '') { const result = db.prepare('UPDATE users SET chat_muted_until = ?, chat_muted_reason = ?, updated_at = ? WHERE id = ?').run(until, reason, new Date().toISOString(), id); return result.changes ? getUserById.get(id) : null; },
    clearChatMute(id) { const result = db.prepare("UPDATE users SET chat_muted_until = '', chat_muted_reason = '', updated_at = ? WHERE id = ?").run(new Date().toISOString(), id); return result.changes ? getUserById.get(id) : null; },
    getChatCooldown(id, now = Date.now()) { const row = db.prepare('SELECT chat_sent_at FROM users WHERE id = ?').get(id); if (!row?.chat_sent_at) return null; const until = new Date(row.chat_sent_at).getTime() + 10 * 1000; return until > now ? new Date(until).toISOString() : null; },
    setUserBan(id, until, type = 'account') { const result = db.prepare('UPDATE users SET ban_until = ?, ban_type = ?, updated_at = ? WHERE id = ?').run(until, type === 'account' ? 'account' : '', new Date().toISOString(), id); return result.changes ? getUserById.get(id) : null; },
    clearUserBan(id) { const result = db.prepare("UPDATE users SET ban_until = '', ban_type = '', updated_at = ? WHERE id = ?").run(new Date().toISOString(), id); return result.changes ? getUserById.get(id) : null; },
    getActiveUserBan(id) { const row = db.prepare("SELECT ban_until FROM users WHERE id = ? AND ban_type = 'account' AND ban_until <> ''").get(id); return row && new Date(row.ban_until).getTime() > Date.now() ? row.ban_until : null; },
    setIpBan(ip, until, reason = '') { db.prepare('INSERT INTO ip_bans (ip, ban_until, reason, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(ip) DO UPDATE SET ban_until=excluded.ban_until, reason=excluded.reason').run(ip, until, reason, new Date().toISOString()); },
    clearIpBan(ip) { return db.prepare('DELETE FROM ip_bans WHERE ip = ?').run(ip).changes > 0; },
    getActiveIpBan(ip) { const row = db.prepare('SELECT ban_until FROM ip_bans WHERE ip = ?').get(ip); return row && new Date(row.ban_until).getTime() > Date.now() ? row.ban_until : null; },
    setUserRole(id, role) {
      const result = db.prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?").run(role, new Date().toISOString(), id);
      return result.changes ? getUserById.get(id) : null;
    },
    saveAdminEntry(entry) {
      if (entry.module === 'workshop') validateWorkshopContent(entry.content, vocabulary.read());
      const other = db.prepare(`SELECT id FROM worldbook_entries WHERE module=@module
        AND worldbook_name=@worldbookName AND uid=@uid AND id<>@id`).get(entry);
      if (other) return null;
      db.prepare(`INSERT INTO worldbook_entries (id,module,worldbook_name,uid,name,content,category,strategy_json,position_json,enabled,author_id,created_at,updated_at)
        VALUES (@id,@module,@worldbookName,@uid,@name,@content,@category,@strategyJson,@positionJson,@enabled,@authorId,@createdAt,@updatedAt)
        ON CONFLICT(id) DO UPDATE SET worldbook_name=excluded.worldbook_name,uid=excluded.uid,name=excluded.name,
        content=excluded.content,category=excluded.category,strategy_json=excluded.strategy_json,
        position_json=excluded.position_json,enabled=excluded.enabled,updated_at=excluded.updated_at`).run(entry);
      return entryRow(db.prepare(`SELECT e.*, u.username AS author_name FROM worldbook_entries e
        LEFT JOIN users u ON u.id=e.author_id WHERE e.id=?`).get(entry.id));
    },
    upsertWorldbookEntry(entry) {
      if (entry.module === 'workshop') validateWorkshopContent(entry.content, vocabulary.read());
      db.prepare(`INSERT INTO worldbook_entries (id,module,worldbook_name,uid,name,content,category,strategy_json,position_json,enabled,author_id,created_at,updated_at)
        VALUES (@id,@module,@worldbookName,@uid,@name,@content,@category,@strategyJson,@positionJson,@enabled,@authorId,@createdAt,@updatedAt)
        ON CONFLICT(module,worldbook_name,uid) DO UPDATE SET name=excluded.name,content=excluded.content,category=excluded.category,strategy_json=excluded.strategy_json,position_json=excluded.position_json,enabled=excluded.enabled,author_id=COALESCE(excluded.author_id,worldbook_entries.author_id),updated_at=excluded.updated_at`).run(entry);
      return entryRow(db.prepare('SELECT e.*, u.username AS author_name FROM worldbook_entries e LEFT JOIN users u ON u.id=e.author_id WHERE e.id = ?').get(entry.id) || db.prepare('SELECT e.*, u.username AS author_name FROM worldbook_entries e LEFT JOIN users u ON u.id=e.author_id WHERE e.module=? AND e.worldbook_name=? AND e.uid=?').get(entry.module, entry.worldbookName, entry.uid));
    },
    listWorldbookEntries(filters) {
      const { select, params } = worldbookQuery(filters);
      return db.prepare(select).all(params).map(entryRow);
    },
    pageWorldbookEntries: db.transaction(({ limit = 10, offset = 0, viewerId, ...filters }) => {
      const { count, select, params } = worldbookQuery(filters);
      const { total } = db.prepare(count).get(params);
      const rows = db.prepare(`${select} LIMIT @limit OFFSET @offset`).all({ ...params, limit, offset });
      if (filters.module === 'workshop') {
        return { total, items: workshop.describe(rows, viewerId), limit, offset, creator: creators.getCreator(viewerId) };
      }
      return { total, items: rows.map(entryRow), limit, offset };
    }),
    getCreator: creators.getCreator,
    equipTitle: creators.equipTitle,
    searchCustomTitleUsers: creators.searchCustomTitleUsers,
    saveCustomTitle: creators.saveCustomTitle,
    getCustomTitle: creators.customTitle,
    setPoints: points.set,
    readWorkshopCommission: points.readWorkshopCommission,
    setWorkshopCommission: points.setWorkshopCommission,
    redeemPoints: points.redeem,
    confirmRedemption: points.confirm,
    refundPoints: points.refund,
    claimQuest: points.claimQuest,
    pagePointLedger: points.pageLedger,
    saveArchiveItem: archive.save,
    removeArchiveItem: archive.remove,
    pageArchive: archive.page,
    pageDefaultItems: defaultItems.page,
    publishDefaultItem: defaultItems.publish,
    getResidentEntries: residentEntries.read,
    saveResidentEntry: db.transaction(function (userId, body, clientIp) {
      // A role or ban can change while the request body is in flight.
      if (getUserById.get(userId)?.role !== 'admin' || this.getActiveUserBan(userId) || (clientIp && this.getActiveIpBan(clientIp))) {
        return { kind: 'forbidden' };
      }
      return residentEntries.save(body);
    }).immediate,
    getWorkshopVocabulary: vocabulary.read,
    licenseUpdates: createLicenseUpdates(db, vocabulary.read),
    appendWorkshopVocabulary: vocabulary.append,
    collectWorkshopEntry: workshop.collect,
    saveWorkshopEntry: workshop.save,
    incrementWorldbookDownload: workshop.download,
    reactWorldbook: workshop.react,
    listWorldbookReactions(id) {
      return db.prepare(`SELECT r.reaction, r.created_at, u.id AS user_id, u.username
        FROM worldbook_reactions r JOIN users u ON u.id = r.user_id
        WHERE r.entry_id = ? ORDER BY r.created_at DESC`).all(id)
        .map(row => ({ reaction: row.reaction, userId: row.user_id, username: row.username, createdAt: row.created_at }));
    },
    listChatMessages({ since = '' } = {}) { return chatPage({since,limit:200}).messages; },
    pageChatMessages: chatPage,
    ...channel,
    countChatMessages() {
      return db.prepare("SELECT COUNT(*) AS count FROM chat_messages WHERE status = 'published'").get().count;
    },
    countAdminChatMessages({ query = '', status = 'all' } = {}) {
      return db.prepare(`SELECT COUNT(*) AS count FROM chat_messages m JOIN users u ON u.id=m.user_id
        WHERE (? = '' OR m.content LIKE ? OR u.username LIKE ?) AND (? = 'all' OR m.status = ?)`)
        .get(query, `%${query}%`, `%${query}%`, status, status).count;
    },
    listAdminChatMessages({ query = '', status = 'all', limit = 50, offset = 0 } = {}) {
      const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
      return db.prepare(`${chatSelect}
        WHERE (? = '' OR m.content LIKE ? OR u.username LIKE ?)
          AND (? = 'all' OR m.status = ?)
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ? OFFSET ?`).all(query, `%${query}%`, `%${query}%`, status, status, safeLimit, offset).map(adminChatRow);
    },
    setChatMessageStatus(id, status) {
      return db.prepare('UPDATE chat_messages SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id).changes > 0;
    },
    deleteChatMessage(id) { return db.prepare('DELETE FROM chat_messages WHERE id = ?').run(id).changes > 0; },
    createChatMessage(message) {
      const insert = db.transaction(() => {
        const sender = chatSender.get(message.userId);
        const anonymous = message.anonymous === true;
        const title = anonymous ? null : creators.equipped(message.userId, sender);
        db.prepare(`INSERT INTO chat_messages (id, user_id, content, created_at, updated_at,
          anonymous_number, sender_name, sender_title, sender_title_id, persona, world, terminal)
          VALUES (@id, @userId, @content, @createdAt, @updatedAt, @number, @sender, @title, @titleId, @persona, @world, @terminal)`)
          .run({ ...message, number: anonymous ? String(randomInt(100, 1000)) : '',
            sender: anonymous ? '' : sender.username, title: title?.id.startsWith('custom-') ? '' : title?.name ?? '', titleId: title?.id ?? '',
            persona: anonymous ? '' : message.persona || '', world: anonymous ? '' : message.world || '',
            terminal: anonymous ? '' : terminalFor(message.userId) });
        db.prepare('UPDATE users SET chat_sent_at = ?, chat_active_at = CASE WHEN ? THEN chat_active_at ELSE ? END WHERE id = ?')
          .run(message.createdAt, anonymous ? 1 : 0, message.createdAt, message.userId);
      });
      insert();
      return chatRow(chatById.get(message.id));
    },
    sendChatMessage(message) {
      return db.transaction(() => {
        const user = getUserById.get(message.userId);
        if (!user) return { kind: 'missing' };
        const mutedUntil = this.getChatMutedUntil(user.id);
        if (mutedUntil) return { kind: 'muted', until: mutedUntil };
        const until = user.role === 'admin' ? null : this.getChatCooldown(user.id);
        if (until) return { kind: 'cooldown', until };
        return { kind: 'accepted', message: this.createChatMessage(message) };
      }).immediate();
    },
    reactChatMessage(id, userId, reaction) {
      const message = db.prepare("SELECT * FROM chat_messages WHERE id = ? AND status = 'published'").get(id);
      if (!message) return { kind: 'missing' };
      try {
        db.prepare('INSERT INTO chat_reactions (message_id, user_id, reaction, created_at) VALUES (?, ?, ?, ?)').run(id, userId, reaction, new Date().toISOString());
      } catch (error) {
        if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') return { kind: 'duplicate' };
        throw error;
      }
      const column = reaction === 'like' ? 'like_count' : 'dislike_count';
      db.prepare(`UPDATE chat_messages SET ${column} = ${column} + 1, status = CASE WHEN dislike_count + ${reaction === 'dislike' ? 1 : 0} > 10 THEN 'hidden' ELSE status END, updated_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
      const updated = chatById.get(id);
      return { kind: 'accepted', hidden: updated.status === 'hidden', message: chatRow(updated) };
    },
    updateWorldbookStats(id, stats) {
      db.prepare('UPDATE worldbook_entries SET download_count = ?, like_count = ?, report_count = ? WHERE id = ?').run(stats.downloadCount, stats.likeCount, stats.reportCount, id);
      return this.getWorldbookEntry(id);
    },
    transferWorldbookEntry: db.transaction(function (id, targetModule) {
      const source = db.prepare('SELECT * FROM worldbook_entries WHERE id = ?').get(id);
      if (!source) return { kind: 'missing' };
      const queue = isWorkshopQueue(targetModule);
      const module = queue ? 'workshop' : targetModule;
      const moderationStatus = queue ? 'review' : 'published';
      if (!['worldbook', 'workshop'].includes(module)) return { kind: 'invalid' };
      if (targetModule === 'delisted' && source.module !== 'workshop') return { kind: 'invalid' };
      if (targetModule === 'workshop') validateWorkshopContent(source.content, vocabulary.read());
      // Moderation changes the exact work in place, even when legacy names are ambiguous.
      if (source.module === module) {
        const row = db.prepare(`UPDATE worldbook_entries SET moderation_status = ?, delisted = ?, updated_at = ?
          WHERE id = ? RETURNING *`).get(moderationStatus, Number(targetModule === 'delisted'), entryTimestamp(source.updated_at), id);
        return { kind: 'ok', item: entryRow(row) };
      }
      const targetByName = db.prepare('SELECT * FROM worldbook_entries WHERE module = ? AND name = ? LIMIT 1').get(module, source.name);
      const target = targetByName || db.prepare('SELECT * FROM worldbook_entries WHERE module = ? AND worldbook_name = ? AND uid = ? LIMIT 1').get(module, source.worldbook_name, source.uid);
      if (target && target.author_id !== source.author_id) return { kind: 'conflict' };
      // The source id is normally stable across transfers, but protect against
      // an unrelated record already occupying the derived id.
      let idToUse = target?.id || `${source.id}-${module}`;
      const idCollision = db.prepare('SELECT id FROM worldbook_entries WHERE id = ?').get(idToUse);
      if (idCollision && !target) idToUse = `${source.id}-${module}-${Date.now()}`;
      db.prepare(`INSERT INTO worldbook_entries (id,module,worldbook_name,uid,name,content,category,strategy_json,position_json,
          enabled,author_id,created_at,updated_at,moderation_status,download_count,like_count,dislike_count,report_count)
        VALUES (@id,@module,@worldbook_name,@uid,@name,@content,@category,@strategy_json,@position_json,
          @enabled,@author_id,@created_at,@updated_at,@moderation_status,@download_count,@like_count,@dislike_count,@report_count)
        ON CONFLICT(id) DO UPDATE SET module=excluded.module,worldbook_name=excluded.worldbook_name,uid=excluded.uid,
          name=excluded.name,content=excluded.content,category=excluded.category,strategy_json=excluded.strategy_json,
          position_json=excluded.position_json,enabled=excluded.enabled,author_id=excluded.author_id,
          updated_at=excluded.updated_at,moderation_status=excluded.moderation_status,delisted=0`)
        .run({ ...source, id: idToUse, module, updated_at: entryTimestamp(target?.updated_at), moderation_status: moderationStatus });
      return { kind: 'ok', item: this.getWorldbookEntry(idToUse) };
    }).immediate,
    getWorldbookEntry(id) { const row = db.prepare('SELECT * FROM worldbook_entries WHERE id = ?').get(id); return row ? entryRow(row) : null; },
    findWorldbookByName(module, name) { const row = db.prepare('SELECT * FROM worldbook_entries WHERE module = ? AND name = ? LIMIT 1').get(module, name); return row ? entryRow(row) : null; },
    deleteWorldbookEntry(id, module = null, authorId = null) {
      return db.prepare(`DELETE FROM worldbook_entries WHERE id = @id AND (@module IS NULL OR module = @module)
        AND (@authorId IS NULL OR author_id = @authorId)`).run({ id, module, authorId }).changes > 0;
    },
    create(item) {
      insertItem.run(item);
      return this.get(item.id);
    },
    get(id) {
      const row = getPublic.get(id);
      return row ? mapItem(row) : null;
    },
    adminList({ query = '', status = '', limit = 100, offset = 0 }) {
      const rows = db.prepare(`
        SELECT * FROM items
        WHERE (@status = '' OR status = @status)
          AND (@query = '' OR name LIKE @pattern OR author LIKE @pattern OR tags_json LIKE @pattern)
        ORDER BY updated_at DESC, item_order, name
        LIMIT @limit OFFSET @offset
      `).all({ status, query, pattern: `%${query}%`, limit, offset });
      return rows.map(mapItem);
    },
    adminCount({ query = '', status = '' }) {
      return db.prepare(`SELECT COUNT(*) AS count FROM items
        WHERE (@status = '' OR status = @status)
          AND (@query = '' OR name LIKE @pattern OR author LIKE @pattern OR tags_json LIKE @pattern)`)
        .get({ status, query, pattern: `%${query}%` }).count;
    },
    adminGet(id) {
      const row = getAny.get(id);
      if (!row) return null;
      const reports = db.prepare('SELECT reason, created_at FROM reports WHERE item_id = ? ORDER BY created_at DESC').all(id)
        .map(report => ({ reason: report.reason, createdAt: report.created_at }));
      return { ...mapItem(row), reports };
    },
    setStatus(id, status) {
      const result = db.prepare("UPDATE items SET status = ?, updated_at = ? WHERE id = ? AND status != 'deleted'")
        .run(status, new Date().toISOString(), id);
      return result.changes ? mapItem(getAny.get(id)) : null;
    },
    delete(id) {
      const result = db.prepare("UPDATE items SET status = 'deleted', updated_at = ? WHERE id = ? AND status != 'deleted'")
        .run(new Date().toISOString(), id);
      return result.changes > 0;
    },
    list({ category = '', query = '', limit = 30, offset = 0 }) {
      const rows = db.prepare(`
        SELECT * FROM items
        WHERE status = 'published'
          AND (@category = '' OR category = @category)
          AND (@query = '' OR name LIKE @pattern OR author LIKE @pattern OR tags_json LIKE @pattern)
        ORDER BY category, item_order, name
        LIMIT @limit OFFSET @offset
      `).all({ category, query, pattern: `%${query}%`, limit, offset });
      return rows.map(mapItem);
    },
    count({ category = '', query = '' }) {
      return db.prepare(`
        SELECT COUNT(*) AS count FROM items
        WHERE status = 'published'
          AND (@category = '' OR category = @category)
          AND (@query = '' OR name LIKE @pattern OR author LIKE @pattern OR tags_json LIKE @pattern)
      `).get({ category, query, pattern: `%${query}%` }).count;
    },
    report: reportTransaction,
    close() { db.close(); },
  };
}

function mapItem(row) {
  return {
    id: row.id,
    format: 'arcadia-item',
    version: row.format_version,
    category: row.category,
    name: row.name,
    order: row.item_order,
    author: row.author,
    tags: JSON.parse(row.tags_json),
    entry: JSON.parse(row.entry_json),
    reportCount: row.report_count,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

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
    CREATE TABLE IF NOT EXISTS worldbook_reactions (
      entry_id TEXT NOT NULL REFERENCES worldbook_entries(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reaction TEXT NOT NULL CHECK(reaction IN ('like', 'report')),
      created_at TEXT NOT NULL,
      PRIMARY KEY(entry_id, user_id, reaction)
    );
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
  for (const column of ['download_count', 'like_count', 'report_count']) {
    try { db.exec(`ALTER TABLE worldbook_entries ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }
  }
  try { db.exec("ALTER TABLE worldbook_entries ADD COLUMN moderation_status TEXT NOT NULL DEFAULT 'published'"); } catch (error) { if (!String(error.message).includes('duplicate column')) throw error; }
  db.exec(`UPDATE users SET chat_sent_at = COALESCE((SELECT MAX(created_at) FROM chat_messages WHERE user_id = users.id), '')
    WHERE chat_sent_at = ''`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_user_time ON chat_messages(user_id, created_at)');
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
  const getUserById = db.prepare('SELECT id, username, role, last_ip, ban_until, ban_type, chat_active_at, chat_muted_until, chat_muted_reason, created_at, updated_at FROM users WHERE id = ?');
  const parseJsonObject = value => {
    try {
      const parsed = JSON.parse(value || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  };
  const entryRow = row => ({ id: row.id, module: row.module, worldbookName: row.worldbook_name, uid: row.uid, name: row.name, content: row.content, category: row.category || '商品', strategy: parseJsonObject(row.strategy_json), position: parseJsonObject(row.position_json), enabled: Boolean(row.enabled), authorId: row.author_id, authorName: row.author_name || '', downloadCount: Number(row.download_count) || 0, likeCount: Number(row.like_count) || 0, reportCount: Number(row.report_count) || 0, moderationStatus: row.moderation_status || 'published', createdAt: row.created_at, updatedAt: row.updated_at });
  const chatRow = row => ({ id: row.id, userId: row.user_id, username: row.username, authorRole: row.author_role, muted: new Date(row.chat_muted_until).getTime() > Date.now(), content: row.content, likeCount: Number(row.like_count) || 0, dislikeCount: Number(row.dislike_count) || 0, createdAt: row.created_at, active: Number.isFinite(new Date(row.chat_active_at).getTime()) && Date.now() - new Date(row.chat_active_at).getTime() < 20 * 60 * 1000 });
  const adminChatRow = row => ({ ...chatRow(row), userId: row.user_id, status: row.status, updatedAt: row.updated_at });
  const insertReport = db.prepare('INSERT INTO reports (item_id, reporter_hash, reason, created_at) VALUES (?, ?, ?, ?)');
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
    adminOverview(days) {
      const entries = db.prepare(`SELECT COUNT(*) AS total,
        COUNT(CASE WHEN moderation_status = 'review' THEN 1 END) AS pending,
        COUNT(CASE WHEN module = 'worldbook' THEN 1 END) AS worldbook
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
      db.prepare(`INSERT INTO worldbook_entries (id,module,worldbook_name,uid,name,content,category,strategy_json,position_json,enabled,author_id,created_at,updated_at)
        VALUES (@id,@module,@worldbookName,@uid,@name,@content,@category,@strategyJson,@positionJson,@enabled,@authorId,@createdAt,@updatedAt)
        ON CONFLICT(module,worldbook_name,uid) DO UPDATE SET name=excluded.name,content=excluded.content,category=excluded.category,strategy_json=excluded.strategy_json,position_json=excluded.position_json,enabled=excluded.enabled,author_id=COALESCE(excluded.author_id,worldbook_entries.author_id),updated_at=excluded.updated_at`).run(entry);
      return entryRow(db.prepare('SELECT e.*, u.username AS author_name FROM worldbook_entries e LEFT JOIN users u ON u.id=e.author_id WHERE e.id = ?').get(entry.id) || db.prepare('SELECT e.*, u.username AS author_name FROM worldbook_entries e LEFT JOIN users u ON u.id=e.author_id WHERE e.module=? AND e.worldbook_name=? AND e.uid=?').get(entry.module, entry.worldbookName, entry.uid));
    },
    listWorldbookEntries({ module, worldbookName = '', category = '', query = '', sort = 'newest', authorId = '', includeReview = false }) {
      // 不依赖 SQLite JSON1 扩展；宝塔环境中的 SQLite 构建可能未启用该扩展。
      const actualModule = module === 'review' ? 'workshop' : module;
      const moderation = module === 'review' ? 'review' : 'published';
      const rows = db.prepare("SELECT e.*, u.username AS author_name FROM worldbook_entries e LEFT JOIN users u ON u.id=e.author_id WHERE e.module = ? AND (e.moderation_status = ? OR (? = 1 AND e.moderation_status = 'review')) AND (? = '' OR e.worldbook_name = ?) AND (? = '' OR e.category = ?) AND (? = '' OR e.name LIKE ? OR COALESCE(u.username, '') LIKE ?) AND (? = '' OR e.author_id = ?) ORDER BY e.updated_at DESC").all(actualModule, moderation, includeReview ? 1 : 0, worldbookName, worldbookName, category, category, query, `%${query}%`, `%${query}%`, authorId, authorId).map(entryRow);
      const compare = sort === 'oldest' ? (a, b) => a.createdAt.localeCompare(b.createdAt) : sort === 'downloads_desc' ? (a, b) => b.downloadCount - a.downloadCount : sort === 'downloads_asc' ? (a, b) => a.downloadCount - b.downloadCount : sort === 'likes_desc' ? (a, b) => b.likeCount - a.likeCount : sort === 'likes_asc' ? (a, b) => a.likeCount - b.likeCount : (a, b) => b.createdAt.localeCompare(a.createdAt);
      return rows.sort(compare);
    },
    incrementWorldbookDownload(id) { db.prepare('UPDATE worldbook_entries SET download_count = download_count + 1, updated_at = updated_at WHERE id = ?').run(id); return this.getWorldbookEntry(id); },
    incrementWorldbookLike(id) { db.prepare('UPDATE worldbook_entries SET like_count = like_count + 1 WHERE id = ?').run(id); return this.getWorldbookEntry(id); },
    incrementWorldbookReport(id) { db.prepare("UPDATE worldbook_entries SET report_count = report_count + 1, moderation_status = CASE WHEN report_count + 1 >= 10 THEN 'review' ELSE moderation_status END WHERE id = ?").run(id); return this.getWorldbookEntry(id); },
    reactWorldbook(id, userId, reaction) {
      const now = new Date().toISOString();
      try {
        db.prepare('INSERT INTO worldbook_reactions (entry_id, user_id, reaction, created_at) VALUES (?, ?, ?, ?)').run(id, userId, reaction, now);
      } catch (error) {
        if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') return { kind: 'duplicate' };
        throw error;
      }
      const column = reaction === 'like' ? 'like_count' : 'report_count';
      const update = reaction === 'report'
        ? 'UPDATE worldbook_entries SET report_count = report_count + 1, moderation_status = CASE WHEN report_count + 1 >= 10 THEN \'review\' ELSE moderation_status END WHERE id = ?'
        : 'UPDATE worldbook_entries SET like_count = like_count + 1 WHERE id = ?';
      db.prepare(update).run(id);
      return { kind: 'accepted', item: this.getWorldbookEntry(id) };
    },
    listWorldbookReactions(id) {
      return db.prepare(`SELECT r.reaction, r.created_at, u.id AS user_id, u.username
        FROM worldbook_reactions r JOIN users u ON u.id = r.user_id
        WHERE r.entry_id = ? ORDER BY r.created_at DESC`).all(id)
        .map(row => ({ reaction: row.reaction, userId: row.user_id, username: row.username, createdAt: row.created_at }));
    },
    listChatMessages({ since = '' } = {}) {
      return db.prepare(`SELECT m.*, u.username, u.chat_active_at, u.role AS author_role, u.chat_muted_until
        FROM chat_messages m JOIN users u ON u.id = m.user_id
        WHERE m.status = 'published' AND (? = '' OR m.created_at > ?)
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT 200`).all(since, since).reverse().map(chatRow);
    },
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
      return db.prepare(`SELECT m.*, u.username, u.chat_active_at, u.role AS author_role, u.chat_muted_until
        FROM chat_messages m JOIN users u ON u.id = m.user_id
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
        db.prepare(`INSERT INTO chat_messages (id, user_id, content, created_at, updated_at)
          VALUES (@id, @userId, @content, @createdAt, @updatedAt)`).run(message);
        db.prepare('UPDATE users SET chat_sent_at = ?, chat_active_at = ? WHERE id = ?').run(message.createdAt, message.createdAt, message.userId);
      });
      insert();
      return chatRow(db.prepare(`SELECT m.*, u.username FROM chat_messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?`).get(message.id));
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
      const updated = db.prepare(`SELECT m.*, u.username FROM chat_messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?`).get(id);
      return { kind: 'accepted', hidden: updated.status === 'hidden', message: chatRow(updated) };
    },
    updateWorldbookStats(id, stats) {
      db.prepare('UPDATE worldbook_entries SET download_count = ?, like_count = ?, report_count = ? WHERE id = ?').run(stats.downloadCount, stats.likeCount, stats.reportCount, id);
      return this.getWorldbookEntry(id);
    },
    transferWorldbookEntry(id, targetModule) {
      const source = db.prepare('SELECT * FROM worldbook_entries WHERE id = ?').get(id);
      if (!source) return { kind: 'missing' };
      const module = targetModule === 'review' ? 'workshop' : targetModule;
      const moderationStatus = targetModule === 'review' ? 'review' : 'published';
      if (!['worldbook', 'workshop'].includes(module)) return { kind: 'invalid' };
      const targetByName = db.prepare('SELECT * FROM worldbook_entries WHERE module = ? AND name = ? LIMIT 1').get(module, source.name);
      const target = targetByName || db.prepare('SELECT * FROM worldbook_entries WHERE module = ? AND worldbook_name = ? AND uid = ? LIMIT 1').get(module, source.worldbook_name, source.uid);
      if (target && target.author_id !== source.author_id) return { kind: 'conflict' };
      // The source id is normally stable across transfers, but protect against
      // an unrelated record already occupying the derived id.
      let idToUse = target?.id || `${source.id}-${module}`;
      const idCollision = db.prepare('SELECT id FROM worldbook_entries WHERE id = ?').get(idToUse);
      if (idCollision && !target) idToUse = `${source.id}-${module}-${Date.now()}`;
      db.prepare(`INSERT INTO worldbook_entries (id,module,worldbook_name,uid,name,content,category,strategy_json,position_json,enabled,author_id,created_at,updated_at,moderation_status,download_count,like_count,report_count)
        VALUES (@id,@module,@worldbookName,@uid,@name,@content,@category,@strategyJson,@positionJson,@enabled,@authorId,@createdAt,@updatedAt,@moderationStatus,@downloadCount,@likeCount,@reportCount)
        ON CONFLICT(id) DO UPDATE SET module=excluded.module,worldbook_name=excluded.worldbook_name,uid=excluded.uid,name=excluded.name,content=excluded.content,category=excluded.category,strategy_json=excluded.strategy_json,position_json=excluded.position_json,enabled=excluded.enabled,author_id=excluded.author_id,updated_at=excluded.updated_at,moderation_status=excluded.moderation_status`).run({ id: idToUse, module, worldbookName: source.worldbook_name, uid: source.uid, name: source.name, content: source.content, category: source.category, strategyJson: source.strategy_json, positionJson: source.position_json, enabled: source.enabled, authorId: source.author_id, createdAt: source.created_at, updatedAt: new Date().toISOString(), moderationStatus, downloadCount: source.download_count || 0, likeCount: source.like_count || 0, reportCount: source.report_count || 0 });
      return { kind: 'ok', item: this.getWorldbookEntry(idToUse) };
    },
    getWorldbookEntry(id) { const row = db.prepare('SELECT * FROM worldbook_entries WHERE id = ?').get(id); return row ? entryRow(row) : null; },
    findWorldbookByName(module, name) { const row = db.prepare('SELECT * FROM worldbook_entries WHERE module = ? AND name = ? LIMIT 1').get(module, name); return row ? entryRow(row) : null; },
    deleteWorldbookEntry(id) { return db.prepare('DELETE FROM worldbook_entries WHERE id = ?').run(id).changes > 0; },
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

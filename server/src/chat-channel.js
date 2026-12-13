import { createHash, randomUUID } from 'node:crypto';
import { ValidationError } from './validation.js';

const DAY = 86400000;
// 04:00 Asia/Shanghai is 20:00 UTC on the previous calendar day.
const nextRun = now => (Math.floor((now + 4 * 3600000) / DAY) + 1) * DAY - 4 * 3600000;
const retention = [0, 1, 3, 7, 15, 30, 90];
const limits = [0, 1000, 5000, 10000, 50000, 100000];

function announcementField(value, size, name) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > size || value.includes('\0')) {
    throw new ValidationError(`${name}应为不超过 ${size} 字的纯文本`);
  }
  return value.trim();
}

export function createChatChannel(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_settings (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    cleanup_enabled INTEGER NOT NULL DEFAULT 0,
    retention_days INTEGER NOT NULL DEFAULT 30,
    max_messages INTEGER NOT NULL DEFAULT 10000,
    last_run_at TEXT NOT NULL DEFAULT '',
    last_deleted INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO chat_settings (id) VALUES (1);
  CREATE TABLE IF NOT EXISTS chat_announcement (
    slot TEXT PRIMARY KEY CHECK(slot IN ('draft','published')),
    title TEXT NOT NULL, content TEXT NOT NULL, version TEXT NOT NULL, updated_at TEXT NOT NULL
  );`);
  const readPublished = db.prepare("SELECT title, content, version, updated_at AS updatedAt FROM chat_announcement WHERE slot='published'");
  const readDraft = db.prepare("SELECT title, content, version, updated_at FROM chat_announcement WHERE slot='draft'");
  const write = db.prepare('INSERT OR REPLACE INTO chat_announcement(slot, title, content, version, updated_at) VALUES(?,?,?,?,?)');
  const getChatAnnouncement = () => readPublished.get() || null;
  function announcementState() {
    const published = getChatAnnouncement();
    const draft = readDraft.get() || { title: '', content: '', version: '', updated_at: '' };
    return { announcement: { ...draft, enabled: !!published }, published };
  }
  const setChatAnnouncement = db.transaction(body => {
    const action = body?.action;
    if (action === 'withdraw') {
      db.prepare("DELETE FROM chat_announcement WHERE slot='published'").run();
    } else {
      if (!['publish','draft'].includes(action)) throw new ValidationError('请选择保存草稿、发布或撤下');
      const title = announcementField(body.title, 80, '公告标题');
      const content = announcementField(body.content, 1200, '公告内容');
      const version = announcementField(body.version, 32, '版本标记');
      if (/[\r\n]/.test(title + version)) throw new ValidationError('标题与版本标记应为单行');
      if (action === 'publish' && (!title || !content)) throw new ValidationError('发布时请填写标题和内容');
      const fields = [title, content, version, new Date().toISOString()];
      write.run('draft', ...fields);
      if (action === 'publish') write.run('published', ...fields);
    }
    return announcementState();
  });

  const readConfig = db.prepare('SELECT * FROM chat_settings WHERE id=1');
  function cleanupConfig() {
    const row = readConfig.get();
    return { enabled: !!row.cleanup_enabled, retentionDays: row.retention_days, maxMessages: row.max_messages,
      lastRunAt: row.last_run_at, lastDeleted: row.last_deleted, nextRunAt: row.next_run_at };
  }
  const counts = db.prepare(`SELECT (SELECT count(*) FROM chat_messages WHERE status='published') AS publishedCount,
    (SELECT count(*) FROM chat_messages WHERE status='hidden') AS hiddenCount`);
  const previews = new Map();
  function saveChatCleanupConfig(input, now = Date.now()) {
    if (typeof input?.enabled !== 'boolean' || !retention.includes(input.retentionDays) || !limits.includes(input.maxMessages)) {
      throw new ValidationError('请从列表选择保留天数和公开留言上限');
    }
    db.prepare('UPDATE chat_settings SET cleanup_enabled=?,retention_days=?,max_messages=?,next_run_at=? WHERE id=1')
      .run(input.enabled ? 1 : 0, input.retentionDays, input.maxMessages, input.enabled ? nextRun(now) : 0);
    previews.clear();
    return cleanupConfig();
  }
  // Expiry and the size cap both remove a prefix of the same deterministic ordering.
  function candidates(config, now) {
    const cutoff = config.retentionDays ? new Date(now - config.retentionDays * DAY).toISOString() : '';
    const expired = cutoff ? db.prepare("SELECT count(*) AS n FROM chat_messages WHERE status='published' AND created_at < ?").get(cutoff).n : 0;
    const stats = counts.get();
    const overflow = config.maxMessages ? stats.publishedCount - config.maxMessages : 0;
    return { ...stats, willDelete: Math.max(expired, overflow) };
  }
  const oldest = "SELECT id FROM chat_messages WHERE status='published' ORDER BY created_at, rowid LIMIT ?";
  const ids = db.prepare(oldest);
  const remove = db.prepare(`DELETE FROM chat_messages WHERE status='published' AND id IN (${oldest})`);
  function fingerprint(config, count) {
    const digest = createHash('sha256').update(JSON.stringify(config));
    for (const { id } of ids.iterate(count)) digest.update(JSON.stringify(id));
    return digest.digest('hex');
  }
  const previewChatCleanup = db.transaction((adminId, now = Date.now()) => {
    const config = cleanupConfig();
    const stats = candidates(config, now);
    const previewToken = randomUUID();
    previews.set(adminId, { previewToken, expires: now + 300000, hash: fingerprint(config, stats.willDelete) });
    return { config, ...stats, previewToken };
  });
  function clean(now, amount, config) {
    const deleted = amount ? remove.run(amount).changes : 0;
    db.prepare('UPDATE chat_settings SET last_run_at=?,last_deleted=?,next_run_at=? WHERE id=1')
      .run(new Date(now).toISOString(), deleted, config.enabled ? nextRun(now) : 0);
    previews.clear();
    return { deleted, ...counts.get() };
  }
  const runChatCleanup = db.transaction((adminId, token, now = Date.now()) => {
    const preview = previews.get(adminId);
    if (!preview || token !== preview.previewToken || now >= preview.expires) return null;
    const config = cleanupConfig();
    const { willDelete } = candidates(config, now);
    if (preview.hash !== fingerprint(config, willDelete)) return null;
    return clean(now, willDelete, config);
  }).immediate;
  const scheduled = db.transaction(now => {
    const config = cleanupConfig();
    if (!config.enabled || !config.nextRunAt || now < config.nextRunAt) return null;
    return clean(now, candidates(config, now).willDelete, config);
  }).immediate;
  function cleanupIfDue(now = Date.now()) {
    const config = cleanupConfig();
    return config.enabled && config.nextRunAt && now >= config.nextRunAt ? scheduled(now) : null;
  }
  return { getChatAnnouncement, setChatAnnouncement, saveChatCleanupConfig, previewChatCleanup, runChatCleanup, cleanupIfDue,
    getAdminChatConfig: () => ({ ...announcementState(), cleanup: cleanupConfig(), ...counts.get() }) };
}

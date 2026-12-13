const titles = [
  { name: '万界旅者', quality: '普通', condition: '拥有账号', flag: 0 },
  { name: '位面商人', quality: '非凡', condition: '发布至少 1 件作品', flag: 1 },
  { name: '人气匠人', quality: '史诗', condition: '已发布作品累计获得 10 个赞', flag: 2 },
  { name: '万界供应商', quality: '传说', condition: '已发布作品被 100 位不同用户收录', flag: 4 },
];
const administrator = { name: '阿卡狄亚管理员', quality: '至高', condition: '仅限管理员', flag: 0 };

function unlockedTitles({ role, creator_flags = 0 }) {
  const choices = role === 'admin' ? [...titles, administrator] : titles;
  return choices.map(({ flag, ...title }) => ({ ...title, unlocked: !flag || Boolean(creator_flags & flag) }));
}

export function equippedTitle(user) {
  const available = unlockedTitles(user).filter(title => title.unlocked);
  return available.find(title => title.name === user.equipped_title)?.name || available.at(-1).name;
}

export function installCreatorTitles(db) {
  db.transaction(() => {
    const columns = db.pragma('table_info(users)').map(column => column.name);
    const backfill = !columns.includes('creator_flags');
    if (backfill) db.exec('ALTER TABLE users ADD COLUMN creator_flags INTEGER NOT NULL DEFAULT 0');
    if (!columns.includes('equipped_title')) db.exec(`ALTER TABLE users ADD COLUMN equipped_title TEXT NOT NULL DEFAULT ''`);

    // Restrict this grouped view by author_id on reads. A collector only counts once across works.
    db.exec(`CREATE VIEW IF NOT EXISTS creator_totals AS
      SELECT e.author_id, COUNT(*) AS published, SUM(e.like_count) AS likes, SUM(e.download_count) AS downloads,
        (SELECT COUNT(DISTINCT c.user_id) FROM worldbook_entries w JOIN workshop_collectors c ON c.entry_id = w.id
         WHERE w.module = 'workshop' AND w.moderation_status = 'published' AND w.author_id = e.author_id) AS collectors
      FROM worldbook_entries e WHERE e.module = 'workshop' AND e.moderation_status = 'published'
      GROUP BY e.author_id`);

    // Record achievements at the write, not at the next login. Losing votes or deleting a
    // work changes the live totals but never clears a previously earned bit.
    const unlock = `UPDATE users SET creator_flags = creator_flags | COALESCE((
      SELECT 1 | (2 * (likes >= 10)) | (4 * (collectors >= 100)) FROM creator_totals WHERE author_id = users.id
    ), 0) WHERE creator_flags <> 7`;
    if (backfill) db.exec(unlock);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS creator_publish AFTER INSERT ON worldbook_entries
      WHEN NEW.module = 'workshop' AND NEW.moderation_status = 'published' BEGIN
        ${unlock} AND id = NEW.author_id;
      END;
      CREATE TRIGGER IF NOT EXISTS creator_update AFTER UPDATE OF module, author_id, moderation_status, like_count ON worldbook_entries
      WHEN NEW.module = 'workshop' AND NEW.moderation_status = 'published' AND
        (OLD.module <> NEW.module OR OLD.author_id IS NOT NEW.author_id OR OLD.moderation_status <> NEW.moderation_status
         OR NEW.like_count > OLD.like_count) BEGIN
        ${unlock} AND id = NEW.author_id;
      END;
      CREATE TRIGGER IF NOT EXISTS creator_collect AFTER INSERT ON workshop_collectors BEGIN
        ${unlock} AND id = (SELECT author_id FROM worldbook_entries WHERE id = NEW.entry_id) AND (creator_flags & 4) = 0;
      END;
      CREATE TRIGGER IF NOT EXISTS creator_role AFTER UPDATE OF role ON users WHEN NEW.role <> OLD.role BEGIN
        UPDATE users SET equipped_title = '' WHERE id = NEW.id AND (NEW.role = 'admin' OR equipped_title = '${administrator.name}');
      END;
    `);
  }).immediate();
}

export function createCreatorStore(db) {
  const account = db.prepare('SELECT role, creator_flags, equipped_title FROM users WHERE id = ?');
  const totals = db.prepare('SELECT published, likes, downloads, collectors FROM creator_totals WHERE author_id = ?');
  const equip = db.transaction((id, name) => {
    const user = account.get(id);
    if (!user || !unlockedTitles(user).some(title => title.name === name && title.unlocked)) return false;
    db.prepare('UPDATE users SET equipped_title = ? WHERE id = ?').run(name, id);
    return true;
  });
  return {
    equipTitle: equip.immediate,
    getCreator(id) {
      const user = account.get(id) || {};
      const stats = totals.get(id) || { published: 0, likes: 0, downloads: 0, collectors: 0 };
      return { title: equippedTitle(user), ...stats, titles: unlockedTitles(user) };
    },
  };
}

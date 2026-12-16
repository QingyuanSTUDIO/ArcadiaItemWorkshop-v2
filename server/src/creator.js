import { randomUUID } from 'node:crypto';
import { achievementTitles, questRanks } from './titles.js';

const titles = [
  { id: 'traveler', name: '万界旅者', quality: '普通', condition: '拥有账号', flag: 0 },
  { id: 'workshop-publish', name: '位面商人', quality: '非凡', condition: '发布至少 1 件作品', flag: 1 },
  { id: 'workshop-likes', name: '人气匠人', quality: '史诗', condition: '已发布作品累计获得 10 个赞', flag: 2 },
  { id: 'workshop-collectors', name: '万界供应商', quality: '传说', condition: '已发布作品被 100 位不同用户收录', flag: 4 },
];
const administrator = { id: 'administrator', name: '阿卡狄亚管理员', quality: '至高', condition: '仅限管理员', flag: 0 };
const knownTitles = [...titles, administrator, ...achievementTitles];
const byId = new Map(knownTitles.map(title => [title.id, title]));
const byName = new Map(knownTitles.map(title => [title.name, title]));
export const isSystemTitleName = name => byName.has(name);
const publicTitle = ({ id, name, quality }) => ({ id, name, quality });

function unlockedTitles({ role, creator_flags = 0 }) {
  const choices = role === 'admin' ? [...titles, administrator] : titles;
  return choices.map(({ flag, ...title }) => ({ ...title, category: 'workshop', unlocked: !flag || Boolean(creator_flags & flag) }));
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
      DROP TRIGGER IF EXISTS creator_role;
      CREATE TRIGGER creator_role AFTER UPDATE OF role ON users WHEN NEW.role <> OLD.role BEGIN
        UPDATE users SET equipped_title = '' WHERE id = NEW.id AND (NEW.role = 'admin' OR equipped_title IN ('${administrator.id}', '${administrator.name}'));
      END;
    `);
  }).immediate();
}

export function createCreatorStore(db) {
  const account = db.prepare('SELECT role, creator_flags, equipped_title FROM users WHERE id = ?');
  const totals = db.prepare('SELECT published, likes, downloads, collectors FROM creator_totals WHERE author_id = ?');
  const progress = db.prepare('SELECT metric, total FROM title_progress WHERE user_id = ?');
  const metric = db.prepare('SELECT total FROM title_progress WHERE user_id = ? AND metric = ?').pluck();
  const custom = db.prepare('SELECT id, name, quality FROM user_custom_titles WHERE user_id = ?');
  const search = db.prepare(`SELECT u.id, u.username, t.id AS customId, t.name, t.quality
    FROM users u LEFT JOIN user_custom_titles t ON t.user_id = u.id
    WHERE instr(lower(u.username), lower(@query)) OR instr(lower(t.name), lower(@query))
    ORDER BY t.id IS NULL, u.username COLLATE NOCASE, u.id LIMIT 50`);
  const setEquipped = db.prepare('UPDATE users SET equipped_title = ? WHERE id = ?');
  function equipped(id, user) {
    const choice = user.equipped_title;
    const builtIn = unlockedTitles(user).filter(title => title.unlocked);
    const selected = builtIn.find(title => title.id === choice || title.name === choice);
    if (selected) return publicTitle(selected);
    const rule = byId.get(choice);
    if (rule?.metric && metric.get(id, rule.metric) >= rule.target) return publicTitle(rule);
    if (choice?.startsWith('custom-')) {
      const title = custom.get(id);
      if (title?.id === choice) return title;
    }
    return publicTitle(builtIn.at(-1));
  }
  const progressFor = id => new Map(progress.all(id).map(row => [row.metric, row.total]));
  function choices(id, user, counts = progressFor(id)) {
    const earned = achievementTitles.flatMap(({ metric, hidden, ...title }) => {
      const count = counts.get(metric) ?? 0;
      const unlocked = count >= title.target;
      return hidden && !unlocked ? [] : [{ ...title, unlocked, progress: Math.min(count, title.target) }];
    });
    const personal = custom.get(id);
    return [...unlockedTitles(user), ...earned, ...(personal ? [{ ...personal, category: 'custom', condition: '管理员定制', unlocked: true }] : [])];
  }
  const equip = db.transaction((id, value, byStableId = false) => {
    const user = account.get(id);
    if (!user) return false;
    const selected = choices(id, user).find(title => title.unlocked && (byStableId ? title.id : title.name) === value);
    if (!selected) return false;
    setEquipped.run(selected.id, id);
    return true;
  });
  const updateCustom = db.prepare(`INSERT INTO user_custom_titles (user_id, id, name, quality) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, quality = excluded.quality`);
  const removeCustom = db.prepare('DELETE FROM user_custom_titles WHERE user_id = ?');
  const saveCustom = db.transaction((id, title) => {
    const user = account.get(id);
    if (!user) return false;
    if (title) updateCustom.run(id, `custom-${randomUUID()}`, title.name, title.quality);
    else {
      const previous = custom.get(id);
      if (previous?.id === user.equipped_title) setEquipped.run('', id);
      removeCustom.run(id);
    }
    return true;
  });
  return {
    equipTitle: equip.immediate,
    equipped,
    customTitle: id => custom.get(id) ?? null,
    searchCustomTitleUsers: query => search.all({ query }).map(({ id, username, customId, name, quality }) => ({
      id, username, customTitle: customId ? { id: customId, name, quality } : null,
    })),
    saveCustomTitle: saveCustom.immediate,
    chatTitle(row) {
      const id = row.sender_title_id;
      if (id?.startsWith('custom-')) {
        const title = custom.get(row.user_id);
        return title?.id === id ? title : publicTitle(titles[0]);
      }
      return publicTitle(byId.get(id) ?? byName.get(row.sender_title) ?? titles[0]);
    },
    getCreator(id) {
      const user = account.get(id) || {};
      const stats = totals.get(id) || { published: 0, likes: 0, downloads: 0, collectors: 0 };
      const titleDetails = equipped(id, user);
      // Use the same uncapped counters for the account and its achievements. A
      // title's display progress stops at its target and is not a lifetime total.
      const counts = progressFor(id);
      const total = counts.get('quests') ?? 0;
      const byRank = Object.fromEntries(questRanks.map(rank => [rank, counts.get(`quest:${rank}`) ?? 0]));
      const unranked = total - Object.values(byRank).reduce((sum, n) => sum + n, 0);
      return { title: titleDetails.name, titleDetails, ...stats, questStats: { total, byRank, unranked }, titles: choices(id, user, counts) };
    },
  };
}

export const titleQualities = ['普通', '非凡', '稀有', '史诗', '传说', '神话', '至高'];
export const questRanks = ['E', 'D', 'C', 'B', 'A', 'S', 'SS', 'SSS'];

const achievement = (id, name, tier, category, metric, target, condition, hidden = false) => ({
  id, name, quality: titleQualities[tier], category, metric, target, condition, hidden,
});

export const achievementTitles = [
  achievement('chat-first', '初次接通', 0, 'chat', 'chat', 1, '发送第 1 条频道消息'),
  achievement('chat-100', '话唠', 1, 'chat', 'chat', 100, '发送 100 条频道消息'),
  achievement('chat-300', '频道常驻', 2, 'chat', 'chat', 300, '发送 300 条频道消息'),
  achievement('chat-1000', '万界人形电台', 3, 'chat', 'chat', 1000, '发送 1,000 条频道消息'),
  achievement('chat-diver', '潜水员', 2, 'chat', 'diver', 1, '完成 10 个系统任务后才发第一条频道消息', true),
  achievement('quest-10', '初心者', 1, 'quest', 'quests', 10, '完成 10 个系统任务'),
  achievement('quest-30', '老练委托人', 2, 'quest', 'quests', 30, '完成 30 个系统任务'),
  achievement('quest-100', '轮回刀枪炮', 3, 'quest', 'quests', 100, '完成 100 个系统任务'),
  achievement('quest-300', '万界执行官', 4, 'quest', 'quests', 300, '完成 300 个系统任务'),
  achievement('quest-e-20', '小事也接', 2, 'quest', 'quest:E', 20, '完成 20 个 E 级系统任务'),
  achievement('quest-sss-first', '越级接单', 3, 'quest', 'quest:SSS', 1, '首次完成 SSS 级系统任务'),
];

export function installTitleProgress(db) {
  db.transaction(() => {
    const backfill = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'title_progress'").get();
    const claimColumns = db.pragma('table_info(quest_claims)').map(column => column.name);
    if (!claimColumns.includes('rank')) {
      db.exec(`ALTER TABLE quest_claims ADD COLUMN rank TEXT NOT NULL DEFAULT '' CHECK(rank IN ('', '${questRanks.join("', '")}'))`);
    }
    if (!claimColumns.includes('completion')) {
      db.exec(`ALTER TABLE quest_claims ADD COLUMN completion TEXT NOT NULL DEFAULT '' CHECK(completion IN ('', 'system', 'manual'))`);
    }
    const upgradeQuests = !claimColumns.includes('reward_pending');
    if (upgradeQuests) {
      db.exec(`ALTER TABLE quest_claims ADD COLUMN reward_pending INTEGER NOT NULL DEFAULT 0 CHECK(reward_pending IN (0, 1))`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS title_progress (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      metric TEXT NOT NULL,
      total INTEGER NOT NULL,
      PRIMARY KEY (user_id, metric)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS user_custom_titles (
      user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      quality TEXT NOT NULL
    ) WITHOUT ROWID;`);
    if (backfill) db.exec(`
      INSERT INTO title_progress SELECT user_id, 'chat', COUNT(*) FROM chat_messages GROUP BY user_id;
    `);
    // Repair missing counts once on upgrade, without losing progress if old
    // receipts have been pruned. Unknown/manual receipts never become system.
    if (backfill || upgradeQuests) db.exec(`
      INSERT INTO title_progress SELECT user_id, 'quest:' || rank, COUNT(*) FROM quest_claims
        WHERE completion = 'system' AND rank <> '' GROUP BY user_id, rank
        ON CONFLICT(user_id, metric) DO UPDATE SET total = MAX(total, excluded.total);
      INSERT INTO title_progress SELECT user_id, 'quests', COUNT(*) FROM quest_claims
        WHERE completion = 'system' GROUP BY user_id
        ON CONFLICT(user_id, metric) DO UPDATE SET total = MAX(total, excluded.total);
      INSERT INTO title_progress SELECT user_id, 'quests', SUM(total) FROM title_progress
        WHERE metric LIKE 'quest:%' GROUP BY user_id
        ON CONFLICT(user_id, metric) DO UPDATE SET total = MAX(total, excluded.total);
    `);
    // Count once on acceptance, never on retrying a pending payout, cleanup or reads.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS titles_quest_claim AFTER INSERT ON quest_claims WHEN NEW.completion = 'system' BEGIN
        INSERT INTO title_progress VALUES (NEW.user_id, 'quests', 1)
          ON CONFLICT(user_id, metric) DO UPDATE SET total = total + 1;
        INSERT INTO title_progress SELECT NEW.user_id, 'quest:' || NEW.rank, 1 WHERE NEW.rank <> ''
          ON CONFLICT(user_id, metric) DO UPDATE SET total = total + 1;
      END;
      CREATE TRIGGER IF NOT EXISTS titles_chat_message AFTER INSERT ON chat_messages BEGIN
        INSERT INTO title_progress SELECT NEW.user_id, 'diver', 1
          WHERE EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND chat_sent_at = '')
            AND NOT EXISTS (SELECT 1 FROM title_progress WHERE user_id = NEW.user_id AND metric = 'chat')
            AND (SELECT total FROM title_progress WHERE user_id = NEW.user_id AND metric = 'quests') >= 10
          ON CONFLICT(user_id, metric) DO NOTHING;
        INSERT INTO title_progress VALUES (NEW.user_id, 'chat', 1)
          ON CONFLICT(user_id, metric) DO UPDATE SET total = total + 1;
      END;
    `);
  }).immediate();
}

import { CATEGORIES, ValidationError } from './validation.js';
import { record } from './product-text.js';
import { BUILTIN_VOCABULARY } from './workshop-vocabulary.js';

const MAX_ADDITIONS = 20;
const reserved = new Set(['金钱', '货币', '全部', '不限', '无', '其他', '未分类', '无具体部位']);

export function installWorkshopVocabulary(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS workshop_vocabulary_additions (
    revision INTEGER PRIMARY KEY CHECK(revision > 1),
    kind TEXT NOT NULL CHECK(kind IN ('type', 'tag')),
    group_name TEXT NOT NULL,
    value TEXT NOT NULL CHECK(length(value) BETWEEN 1 AND 12),
    UNIQUE(kind, value)
  )`);
}

function validateAddition(body) {
  record(body, '请求体', ['kind', 'group', 'value', 'expectedRevision']);
  const { kind, group, value, expectedRevision } = body;
  if (kind !== 'type' && kind !== 'tag') throw new ValidationError('kind 必须是 type 或 tag');
  const groups = kind === 'type' ? BUILTIN_VOCABULARY.types : BUILTIN_VOCABULARY.tagGroups;
  if (typeof group !== 'string' || !Object.hasOwn(groups, group)) throw new ValidationError('group 不是允许的分类或标签组');
  if (typeof value !== 'string' || !/^\p{Unified_Ideograph}{1,12}$/u.test(value)) {
    throw new ValidationError('value 必须是 1 至 12 个汉字');
  }
  if (reserved.has(value) || Object.hasOwn(groups, value) || (kind === 'type' && CATEGORIES.includes(value))) {
    throw new ValidationError('不能使用保留名称');
  }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ValidationError('expectedRevision 必须是正整数');
}

export function createWorkshopVocabularyStore(db) {
  const rows = db.prepare('SELECT revision, kind, group_name, value FROM workshop_vocabulary_additions ORDER BY revision');
  const admin = db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'admin'");
  const insert = db.prepare(`INSERT INTO workshop_vocabulary_additions(revision, kind, group_name, value) VALUES (?, ?, ?, ?)`);

  // The last addition is the revision. One SELECT gives a consistent snapshot even across connections.
  function read() {
    const vocabulary = structuredClone(BUILTIN_VOCABULARY);
    for (const row of rows.all()) {
      const groups = row.kind === 'type' ? vocabulary.types : vocabulary.tagGroups;
      groups[row.group_name].push(row.value);
      vocabulary.revision = row.revision;
    }
    return vocabulary;
  }

  const append = db.transaction((userId, body) => {
    if (!admin.get(userId)) return { kind: 'forbidden' };
    validateAddition(body);
    const { kind, group, value, expectedRevision } = body;
    const vocabulary = read();
    if (vocabulary.revision !== expectedRevision) return { kind: 'conflict' };
    const key = kind === 'type' ? 'types' : 'tagGroups';
    const groups = vocabulary[key];
    if (Object.values(groups).some(values => values.includes(value))) throw new ValidationError('该名称已经存在');
    if (groups[group].length - BUILTIN_VOCABULARY[key][group].length >= MAX_ADDITIONS) {
      throw new ValidationError(`每个分类或标签组最多追加 ${MAX_ADDITIONS} 个名称`);
    }
    vocabulary.revision++;
    insert.run(vocabulary.revision, kind, group, value);
    groups[group].push(value);
    return vocabulary;
  });
  return { read, append: append.immediate };
}

// Run explicitly with node --test. The backend suite does not need a frontend checkout.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { startLocalApi } from './local-api.mjs';

const directory = process.env.XPL_NETWORK_DIR || fileURLToPath(new URL('../../../XPL_Statusbar/src/network/', import.meta.url));
const source = name => readFile(path.join(directory, name), 'utf8');
const [entries, drafts] = await Promise.all([source('entries.mjs'), source('drafts.js')]);
const vocabularySeed = JSON.parse(await source('../../workshop-vocabulary.json'));
assert.deepEqual(vocabularySeed, JSON.parse(await readFile(new URL('../src/workshop-vocabulary.json', import.meta.url), 'utf8')));

// drafts.js is a shared-scope script. Supply the surrounding editor helpers
// in memory, without starting a browser, a tavern session or an AI client.
const editor = runInNewContext(`
  const SLOTS = [], PRIVATE_SLOTS = [], chatScope = {};
  const account = { session: { username: 'alice', id: 'local', server: 'local' } };
  const text = value => String(value ?? '');
  const qualityOf = value => value || '普通';
  const splitEffects = value => value.split(/[;；\\r\\n]+/).map(s => s.trim()).filter(Boolean);
  const networkId = () => 'local.echo';
  ${entries.replace(/^import vocabularySeed .*;$/m, '').replace(/^export (?=function )/gm, '')}
  ${drafts}
  ({ createStudioDraft, compileStudioDraft, readNetworkProduct, networkBookEntry, decodeNetworkEntry, workshopCategory });
`, { structuredClone, vocabularySeed }, { filename: 'XPL network editor', timeout: 3000 });

const archive = '/api/archive';
const market = '/api/worldbook/workshop';
const catalog = '/api/default-items';
const display = { summary: '{{user}} 的回忆录音', author_note: '留给旅人', cover: '回音石.png' };
const info = { item_name: '回音石', category: '道具', item_type: '特殊道具', unit: '枚', form: '由 {{user}} 亲手刻制',
  origin: '{{char}} 在浮岛赠予 {{user}}', effect: '{{user}} 轻敲后开始录音\n回放时显示 {{char}} 的名字',
  world: '{{user}} 的浮岛', tags: '魔法，记忆', point_price: '7', redeem_price: '2', ...display };

function checkBook(pack, expected) {
  const entry = editor.networkBookEntry(pack);
  const decoded = editor.decodeNetworkEntry(entry);
  assert.deepEqual(structuredClone(decoded.lore), expected);
  assert.deepEqual(structuredClone(decoded.display), display);
  assert.deepEqual(structuredClone(entry.strategy.keys), [pack.item.item_name, ...expected.keywords]);
  assert.match(entry.content, /{{user}}/);
  assert.match(entry.content, /{{char}}/);
  return entry;
}

test('local editor → draft → private/catalog → workshop → original license → restored book', async t => {
  const { api, alice, admin, bob } = await startLocalApi(t);
  const expected = { keywords: ['回音', '山谷'], mechanism_usage: '握住 {{user}}\n' + '𠀋'.repeat(1838),
    scenarios: '晨\n' + '雾'.repeat(798), safety_override: '夜\n' + '静'.repeat(798), ai_directive: '轻\n' + '声'.repeat(998) };
  const draft = editor.createStudioDraft();
  Object.assign(draft.values, info, expected, { mechanism_usage: '握住 {{user}}\n' + '𠀋'.repeat(1838), keywords: '回音石，回音，山谷，回音' });
  const { id } = draft;
  const data = { section: 'lore', values: draft.values };
  await api(archive, alice, { kind: 'draft', id, expectedRevision: 0, data });
  const [saved] = (await api(`${archive}?kind=draft`, alice)).items;
  assert.deepEqual(saved.data, structuredClone(data));
  const restored = { ...draft, ...saved.data };
  const pack = editor.compileStudioDraft(restored);
  assert.deepEqual(structuredClone(pack.lore), expected);
  const personal = editor.compileStudioDraft(restored, true);
  assert.equal(personal.meta.point_price, 0);
  await api(archive, alice, { kind: 'private', id, expectedRevision: 0, data: personal });
  const [privateItem] = (await api(`${archive}?kind=private`, alice)).items;
  checkBook(privateItem.data, expected);
  await api(catalog, admin, { item: personal, expectedRevision: 0 });
  const [base] = (await api(catalog, bob)).items;
  assert.equal(base.meta.author, 'admin');
  checkBook(base, expected);

  const content = JSON.stringify(pack);
  const category = editor.workshopCategory(pack.meta.category);
  await api(market, alice, { name: pack.item.item_name, category, content, createOnly: true }, 201);
  const [offer] = (await api(market, bob)).items;
  assert.equal(offer.content, content);
  assert.deepEqual(structuredClone(editor.decodeNetworkEntry(offer).lore), expected);
  const edit = editor.createStudioDraft(null, offer);
  assert.deepEqual(structuredClone(editor.compileStudioDraft(edit).lore), expected);
  await api('/api/auth/points', bob, { points: 10 });
  const result = await api(`${market}/${offer.id}/collect`, bob, { free: false, expectedPrice: 7, ifUpdatedAt: offer.updatedAt });
  assert.equal(result.points, 3);
  await api(`${market}/${offer.id}`, alice, undefined, 200, 'DELETE');
  const [license] = (await api(`${archive}?kind=license`, bob)).items;
  assert.equal(license.content, content);
  const book = checkBook(editor.readNetworkProduct(JSON.parse(license.content)), expected);
  // Cloud worldbooks do not store the local extra.arcadia copy.
  await api('/api/worldbook', admin, { ...book, category, uid: id }, 201);
  const [cloud] = (await api('/api/worldbook', bob)).items;
  assert.equal(cloud.extra, undefined);
  const decoded = editor.decodeNetworkEntry(cloud);
  assert.deepEqual(structuredClone(decoded.lore), expected);
  assert.deepEqual(structuredClone(decoded.display), display);
  assert.equal(editor.networkBookEntry(decoded.pkg).content, book.content);
});

test('the editor can merge all three full legacy fields and save them without truncation', async t => {
  const { api, admin, alice } = await startLocalApi(t);
  const draft = editor.createStudioDraft();
  Object.assign(draft.values, info);
  const legacy = editor.compileStudioDraft(draft, true);
  legacy.lore = { keywords: ['回音'], background: '景'.repeat(800), usage: '用'.repeat(500),
    mechanism: '理'.repeat(500), limitations: '限'.repeat(500) };
  const { id } = legacy.meta;
  await api(catalog, admin, { item: legacy, expectedRevision: 0 });
  const [base] = (await api(catalog, alice)).items;
  assert.deepEqual(base.lore, legacy.lore);
  const edit = editor.createStudioDraft(null, null, base);
  const expected = { keywords: ['回音'], scenarios: '', ai_directive: '', safety_override: legacy.lore.limitations,
    mechanism_usage: `背景：${legacy.lore.background}\n\n使用方式：${legacy.lore.usage}\n\n能力机制：${legacy.lore.mechanism}` };
  assert.equal([...expected.mechanism_usage].length, 1817);
  checkBook(base, expected);
  await api(archive, alice, { kind: 'draft', id, expectedRevision: 0, data: { values: edit.values, section: 'lore' } });
  const [saved] = (await api(`${archive}?kind=draft`, alice)).items;
  const item = editor.compileStudioDraft({ ...edit, ...saved.data }, true);
  assert.deepEqual(structuredClone(item.lore), expected);
  const revised = await api(catalog, admin, { item, expectedRevision: 1 });
  checkBook(revised.item, expected);
  const tooLong = { ...item, lore: { ...item.lore, mechanism_usage: '字'.repeat(1851) } };
  assert.throws(() => editor.readNetworkProduct(tooLong));
  await api(archive, alice, { kind: 'private', id, expectedRevision: 0, data: tooLong }, 400);
});

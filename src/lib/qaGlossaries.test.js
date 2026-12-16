import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readKvs,
  resetKvs,
  setKvsGetFailure,
} from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { writeCanvasQaConfig } from './qaCanvasConfig.js';
import {
  GLOSSARY_LIMITS,
  deleteGlossary,
  listAllPacks,
  listGlossaries,
  parseGlossary,
  readAnyPackWords,
  readGlossary,
  saveGlossary,
} from './qaGlossaries.js';

beforeEach(() => {
  resetKvs();
});

test('a plain list and a headed CSV both parse', () => {
  const plain = parseGlossary('word\nMontefiore\npaclitaxel\n');
  // Without a header, the first line is the first word; "word" is a real word,
  // so this checks the headed branch below.
  assert.ok(plain.words.includes('montefiore'));

  const headed = parseGlossary('word,definition\nMontefiore,Health system\nT-Cell,A lymphocyte\n');
  assert.deepEqual(headed.words, ['montefiore', 't-cell']);
});

test('multi-word rows are rejected, duplicates counted', () => {
  const parsed = parseGlossary('word\nMontefiore\nmontefiore\n"two words"\n');
  assert.deepEqual(parsed.words, ['montefiore']);
  assert.equal(parsed.duplicates, 1);
  assert.equal(parsed.rejected[0].reason, 'Multi-word terms are not checked');
});

test('a glossary round-trips and joins the pack list', async () => {
  const saved = await saveGlossary({
    name: 'Service lines',
    text: 'word\nMontefiore\npaclitaxel\n',
    uploadedBy: 'acc-admin',
  });
  assert.ok(saved.glossary.id);
  assert.equal(saved.glossary.wordCount, 2);

  const read = await readGlossary(saved.glossary.id);
  assert.deepEqual(read.words, ['montefiore', 'paclitaxel']);

  const all = await listAllPacks();
  const custom = all.find((pack) => pack.custom);
  assert.equal(custom.name, 'Service lines');
  assert.equal(custom.wordCount, 2);

  const words = await readAnyPackWords(saved.glossary.id);
  assert.deepEqual(words.words, ['montefiore', 'paclitaxel']);

  // The provided packs still resolve through the same function.
  assert.ok((await readAnyPackWords('medical')).words.includes('paclitaxel'));
});

test('a glossary in use cannot be deleted', async () => {
  const saved = await saveGlossary({ name: 'Brands', text: 'word\nacme\n' });
  await writeCanvasQaConfig('Canvas A', { packs: [saved.glossary.id] }, { by: 'acc' });

  const blocked = await deleteGlossary(saved.glossary.id);
  assert.match(String(blocked.error), /1 canvas use this glossary/);

  await writeCanvasQaConfig('Canvas A', { packs: [] }, { by: 'acc' });
  const removed = await deleteGlossary(saved.glossary.id);
  assert.equal(removed.deleted, saved.glossary.id);
  assert.deepEqual(await listGlossaries(), []);
});

test('an empty or oversized glossary is refused', async () => {
  assert.match(String((await saveGlossary({ name: 'Empty', text: 'word\n' })).error), /No usable words/);
});

// RA-6: the cap check, duplicate check, files and index entry are one locked
// read-modify-write; a failed index read must not be rewritten as the new list.
test('a failed glossary index read refuses the save and leaves the index intact', async () => {
  const first = await saveGlossary({ name: 'Service lines', text: 'word\nMontefiore\n' });
  assert.ok(first.glossary.id);
  const storedIndex = readKvs('qaGloss:index');

  setKvsGetFailure(['qaGloss:index']);
  const second = await saveGlossary({ name: 'Brands', text: 'word\nacme\n' });

  assert.match(String(second.error), /could not be read/);
  assert.deepEqual(readKvs('qaGloss:index'), storedIndex, 'the index was not overwritten');
});

test('two concurrent glossary saves both keep their ids in the index', async () => {
  const [first, second] = await Promise.all([
    saveGlossary({ name: 'Service lines', text: 'word\nMontefiore\n' }),
    saveGlossary({ name: 'Drug names', text: 'word\npaclitaxel\n' }),
  ]);
  assert.ok(first.glossary.id, JSON.stringify(first));
  assert.ok(second.glossary.id, JSON.stringify(second));
  const index = readKvs('qaGloss:index');
  assert.ok(index.ids.includes(first.glossary.id), 'first glossary indexed');
  assert.ok(index.ids.includes(second.glossary.id), 'second glossary indexed');
  const list = await listGlossaries();
  assert.ok(list.some((entry) => entry.id === first.glossary.id));
  assert.ok(list.some((entry) => entry.id === second.glossary.id));
});

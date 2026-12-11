import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  addDictionaryWord,
  importDictionaryCsv,
  readDictionary,
  removeDictionaryWord,
} from './qaDictionary.js';

/**
 * M-10 / D106: the installation dictionary is one document read, changed in
 * memory and written back. Two reviewers adding at once, or an add racing a
 * remove, used to lose one of the changes. Every mutation now runs under
 * `qaDictionary:<key>`.
 */

beforeEach(() => {
  resetKvs();
});

function words(entries) {
  return entries.map((entry) => entry.word).sort();
}

test('two concurrent adds of different words both survive', async () => {
  const [first, second] = await Promise.all([
    addDictionaryWord('Montefiore', { by: 'acc-a' }),
    addDictionaryWord('Paclitaxel', { by: 'acc-b' }),
  ]);

  // Each call reports the dictionary as it saw it after its own write; only the
  // stored document proves neither write was lost.
  assert.ok(first.length >= 1);
  assert.ok(second.length >= 1);
  assert.deepEqual(words(await readDictionary()), ['montefiore', 'paclitaxel']);

  const stored = await readDictionary();
  assert.equal(stored.find((entry) => entry.word === 'montefiore').addedBy, 'acc-a');
  assert.equal(stored.find((entry) => entry.word === 'paclitaxel').addedBy, 'acc-b');
});

test('a concurrent add and remove of different words compose', async () => {
  await addDictionaryWord('Montefiore');
  await addDictionaryWord('Paclitaxel');

  // Both read the two-word document; an unlocked pair leaves either the removal
  // undone (the add wrote a copy that still has Montefiore) or the new word
  // lost (the remove wrote the copy without Taxol).
  await Promise.all([
    addDictionaryWord('Taxol', { by: 'acc-a' }),
    removeDictionaryWord('Montefiore'),
  ]);

  assert.deepEqual(words(await readDictionary()), ['paclitaxel', 'taxol']);
});

test('two concurrent CSV imports both keep their additions', async () => {
  const [first, second] = await Promise.all([
    importDictionaryCsv('word,definition\nMontefiore,Health system\n', { by: 'acc-a' }),
    importDictionaryCsv('word,definition\nPaclitaxel,Drug\n', { by: 'acc-b' }),
  ]);

  assert.equal(first.added + second.added, 2, 'each import adds its own row');
  assert.deepEqual(words(await readDictionary()), ['montefiore', 'paclitaxel']);
});

test('a dry run does not take the dictionary lock and does not write', async () => {
  // The dry-run path deliberately skips the lock; prove it still previews.
  const report = await importDictionaryCsv('word,definition\nTaxol,Drug\n', { dryRun: true });
  assert.equal(report.added, 1);
  assert.deepEqual(await readDictionary(), []);
});

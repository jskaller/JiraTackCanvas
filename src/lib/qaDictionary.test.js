import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  addDictionaryWord,
  normaliseWord,
  readDictionary,
  removeDictionaryWord,
} from './qaDictionary.js';

beforeEach(() => {
  resetKvs();
});

test('a word is normalised to what a scan compares', () => {
  assert.equal(normaliseWord('  Montefiore. '), 'montefiore');
  assert.equal(normaliseWord('"(E1199)"'), 'e1199');
  assert.equal(normaliseWord('Paclitaxel,'), 'paclitaxel');
  assert.equal(normaliseWord(''), '');
  assert.equal(normaliseWord(null), '');
  assert.equal(normaliseWord('x'.repeat(80)).length, 40);
});

test('the dictionary round-trips, is attributed, and does not duplicate', async () => {
  assert.deepEqual(await readDictionary(), []);

  const first = await addDictionaryWord('Montefiore', { by: 'acc-josh' });
  assert.deepEqual(first.map((entry) => entry.word), ['montefiore']);
  assert.equal(first[0].addedBy, 'acc-josh');
  assert.ok(first[0].addedAt);

  const again = await addDictionaryWord('montefiore.');
  assert.equal(again.length, 1);

  const both = await addDictionaryWord('Paclitaxel', { by: 'acc-sam' });
  assert.deepEqual(both.map((entry) => entry.word), ['montefiore', 'paclitaxel']);
  assert.equal(both[1].addedBy, 'acc-sam');

  assert.deepEqual((await readDictionary()).map((entry) => entry.word), ['montefiore', 'paclitaxel']);

  const removed = await removeDictionaryWord('MONtefiore');
  assert.deepEqual(removed.map((entry) => entry.word), ['paclitaxel']);
  assert.deepEqual((await readDictionary()).map((entry) => entry.word), ['paclitaxel']);
});

test('words added before attribution are still read', async () => {
  seedKvs({ 'qaDictionary:words': { version: 1, words: ['montefiore', 'taxol'] } });
  const entries = await readDictionary();
  assert.deepEqual(entries.map((entry) => entry.word), ['montefiore', 'taxol']);
  assert.equal(entries[0].addedBy, null);
});

test('removing a word that is not there changes nothing', async () => {
  await addDictionaryWord('taxol');
  assert.deepEqual((await removeDictionaryWord('nope')).map((entry) => entry.word), ['taxol']);
});

test('an empty word is ignored rather than stored', async () => {
  assert.deepEqual(await addDictionaryWord('  '), []);
  assert.deepEqual(await readDictionary(), []);
});

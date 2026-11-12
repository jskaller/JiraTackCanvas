import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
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

test('the dictionary round-trips and does not duplicate', async () => {
  assert.deepEqual(await readDictionary(), []);

  assert.deepEqual(await addDictionaryWord('Montefiore'), ['montefiore']);
  assert.deepEqual(await addDictionaryWord('montefiore.'), ['montefiore']);
  assert.deepEqual(await addDictionaryWord('Paclitaxel'), ['montefiore', 'paclitaxel']);

  assert.deepEqual(await readDictionary(), ['montefiore', 'paclitaxel']);

  assert.deepEqual(await removeDictionaryWord('MONtefiore'), ['paclitaxel']);
  assert.deepEqual(await readDictionary(), ['paclitaxel']);
});

test('removing a word that is not there changes nothing', async () => {
  await addDictionaryWord('taxol');
  assert.deepEqual(await removeDictionaryWord('nope'), ['taxol']);
});

test('an empty word is ignored rather than stored', async () => {
  assert.deepEqual(await addDictionaryWord('  '), []);
  assert.deepEqual(await readDictionary(), []);
});

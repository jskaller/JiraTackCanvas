import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  addDictionaryWord,
  importDictionaryCsv,
  normaliseWord,
  parseCsvRows,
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

test('CSV rows survive quotes, commas and newlines', () => {
  const rows = parseCsvRows(`word,definition\r\n"O'Brien","A name, with a comma"\r\n"multi","line\ndef"\n`);
  assert.deepEqual(rows[0], ['word', 'definition']);
  assert.deepEqual(rows[1], ["O'Brien", 'A name, with a comma']);
  assert.deepEqual(rows[2], ['multi', 'line\ndef']);
});

test('a CSV import reports what it added, what it skipped and why', async () => {
  const report = await importDictionaryCsv(
    'word,definition\n'
    + 'Montefiore,Health system\n'
    + 'montefiore,Duplicate row\n'
    + '"interventional pulmonologist",A phrase\n'
    + '"T-Cell","A lymphocyte, hyphenated"\n'
    + ',"Only a definition"\n',
    { by: 'acc-josh' },
  );

  assert.equal(report.added, 2);
  assert.equal(report.duplicates, 1);
  assert.deepEqual(report.rejected.map((row) => row.reason), [
    'Multi-word terms are not checked',
    'No word in this row',
  ]);
  const words = report.entries.map((entry) => entry.word);
  assert.deepEqual(words, ['montefiore', 't-cell']);
  const montefiore = report.entries.find((entry) => entry.word === 'montefiore');
  assert.equal(montefiore.definition, 'Duplicate row');
  assert.equal(montefiore.addedBy, 'acc-josh');
  assert.equal(montefiore.source, 'csv');
});

test('a header without a word column is refused', async () => {
  const report = await importDictionaryCsv('name,notes\nMontefiore,x\n');
  assert.match(String(report.error), /word/);
});

test('a dry run reports without writing', async () => {
  const report = await importDictionaryCsv('word,definition\nTaxol, Drug\n', { dryRun: true });
  assert.equal(report.added, 1);
  assert.deepEqual(await readDictionary(), []);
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

test('every content write bumps the cache revision', async () => {
  const { readDictionaryRecord } = await import('./qaDictionary.js');
  await addDictionaryWord('montefiore');
  assert.equal((await readDictionaryRecord()).version, 1);
  await addDictionaryWord('paclitaxel');
  assert.equal((await readDictionaryRecord()).version, 2);
  await removeDictionaryWord('montefiore');
  assert.equal((await readDictionaryRecord()).version, 3);
});

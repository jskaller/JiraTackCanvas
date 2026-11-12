import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  filterIgnoredResult,
  filterSuppressedResult,
  findingKey,
  ignoredTermOf,
  makeFinding,
  normaliseText,
  sentenceAround,
  textFindingParts,
  withKey,
  wordOccurrence,
} from './qaFindings.js';

const PAGE = 'Fresh produce delivered weekly. The quick brown fox jumps over the lazy dog. ';
const FIRST = PAGE.indexOf('quick');
const SENTENCE = 'The quick brown fox jumps over the lazy dog.';

test('the same facts always produce the same key', () => {
  const first = findingKey('spelling', 'dictionary', [SENTENCE, 'quick', 0]);
  const second = findingKey('spelling', 'dictionary', [SENTENCE, 'quick', 0]);
  assert.equal(first, second);
});

test('an edited sentence is a different finding', () => {
  const before = findingKey('spelling', 'dictionary', [SENTENCE, 'quick', 0]);
  const after = findingKey('spelling', 'dictionary', [
    'The fast brown fox jumps over the lazy dog.',
    'quick',
    0,
  ]);
  assert.notEqual(before, after);
});

test('a sentence key survives an edit elsewhere in the paragraph', () => {
  const original = `Fresh produce delivered weekly. ${SENTENCE}`;
  const edited = `Fresh produce delivered every week. ${SENTENCE}`;
  const before = textFindingParts(original, original.indexOf('quick'), 5, 'quick');
  const after = textFindingParts(edited, edited.indexOf('quick'), 5, 'quick');
  assert.deepEqual(before, after);
});

test('two instances of the same word in one sentence differ', () => {
  const sentence = 'Teh cat sat on teh mat.';
  const first = textFindingParts(sentence, sentence.indexOf('Teh'), 3, 'teh');
  const second = textFindingParts(sentence, sentence.indexOf('teh', 4), 3, 'teh');
  assert.notDeepEqual(first, second);
  assert.equal(first[2], 0);
  assert.equal(second[2], 1);
});

test('the tool and rule are part of the key', () => {
  const parts = [SENTENCE, 'quick', 0];
  assert.notEqual(findingKey('spelling', 'dictionary', parts), findingKey('spelling', 'acronym', parts));
  assert.notEqual(findingKey('spelling', 'dictionary', parts), findingKey('grammar', 'dictionary', parts));
});

test('a separator inside a part cannot forge another part', () => {
  const injected = findingKey('spelling', 'dictionary', ['a\u001fb', 'c']);
  const split = findingKey('spelling', 'dictionary', ['a', 'b', 'c']);
  assert.notEqual(injected, split);
});

test('truncated context keeps two long sentences apart', () => {
  const prefix = 'x'.repeat(160);
  const first = findingKey('spelling', 'dictionary', [`${prefix} one`, 'word', 0]);
  const second = findingKey('spelling', 'dictionary', [`${prefix} two`, 'word', 0]);
  assert.notEqual(first, second);
});

test('normalisation ignores case and whitespace', () => {
  assert.equal(normaliseText('  The   QUICK\n brown  '), 'the quick brown');
});

test('a sentence does not end inside a decimal or an abbreviation', () => {
  const text = 'It costs 3.5 dollars, e.g. the large one. Then it stops.';
  const around = sentenceAround(text, text.indexOf('large'), 5);
  assert.equal(around, 'It costs 3.5 dollars, e.g. the large one.');
});

test('occurrence counts whole words only', () => {
  const text = 'there is the cat and the dog';
  assert.equal(wordOccurrence(text, 'the', text.indexOf('the cat')), 0);
  assert.equal(wordOccurrence(text, 'the', text.indexOf('cat')), 1);
  assert.equal(wordOccurrence(text, 'he', text.indexOf('cat')), 0);
});

test('makeFinding fills the shared shape and derives a key', () => {
  const finding = makeFinding('spelling', {
    rule: 'dictionary',
    keyParts: [SENTENCE, 'quick', 0],
    target: 'p#intro',
    message: '"quick" is not a word',
  });
  assert.equal(finding.tool, 'spelling');
  assert.equal(finding.severity, 'warning');
  assert.equal(finding.key, findingKey('spelling', 'dictionary', [SENTENCE, 'quick', 0]));
  assert.equal(finding.evidence, null);
});

test('withKey leaves an existing key alone', () => {
  const finding = makeFinding('spelling', { rule: 'dictionary', keyParts: ['a'] });
  assert.equal(withKey('spelling', finding).key, finding.key);
});

test('FIRST is where the fixture sentence starts looking for the match', () => {
  assert.equal(FIRST, PAGE.indexOf('quick'));
});

test('the ignored term is read from whichever field the tool used', () => {
  assert.equal(ignoredTermOf({ word: ' JiraTack ' }), 'jiratack');
  assert.equal(ignoredTermOf({ evidence: { word: 'JiraTack' } }), 'jiratack');
  assert.equal(ignoredTermOf({ evidence: { matched: 'their going' } }), 'their going');
  assert.equal(ignoredTermOf({ snippet: 'teh' }), 'teh');
  assert.equal(ignoredTermOf({ message: 'no term here' }), '');
});

test('ignored findings are dropped and counted', () => {
  const result = {
    ok: true,
    findings: [
      { message: 'a', word: 'JiraTack' },
      { message: 'b', word: 'teh' },
      { message: 'c', word: 'recieve' },
    ],
  };
  const filtered = filterIgnoredResult(result, [{ term: 'jiratack' }, { term: 'recieve' }]);
  assert.deepEqual(filtered.findings.map((finding) => finding.message), ['b']);
  assert.equal(filtered.ignored, 2);
});

test('a result with nothing ignored is returned untouched', () => {
  const result = { ok: true, findings: [{ message: 'a', word: 'teh' }] };
  assert.equal(filterIgnoredResult(result, ['jiratack']), result);
  assert.equal(filterIgnoredResult(result, []), result);
});

test('a suppressed finding is returned with where it went, not dropped', () => {
  const finding = (word) => ({ message: word, evidence: { word, sentence: `${word} here` } });
  const result = { ok: true, findings: [finding('teh'), finding('recieve'), finding('fine')] };

  const filtered = filterSuppressedResult(result, {
    dictionary: [{ word: 'recieve', addedBy: 'acc-1' }],
    ignored: ['teh'],
  });

  assert.deepEqual(filtered.findings.map((item) => item.evidence.word), ['fine']);
  assert.deepEqual(filtered.skipped.map((item) => item.source), ['canvas', 'dictionary']);
  assert.equal(filtered.skipped[1].term, 'recieve');
  assert.equal(filtered.ignored, 2);
});

test('with nothing suppressed the findings are untouched', () => {
  const result = { ok: true, findings: [{ message: 'a', evidence: { word: 'a' } }] };
  const filtered = filterSuppressedResult(result, { dictionary: [], ignored: [] });
  assert.deepEqual(filtered.findings, result.findings);
  assert.deepEqual(filtered.skipped, []);
});

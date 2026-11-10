import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  alignSections,
  alignSentences,
  compareText,
  diffWords,
  splitSections,
  splitSentences,
} from './qaDiff.js';
import { findingKey } from './qaFindings.js';

function changes(actual, expected, options) {
  return diffWords(actual, expected, options).filter((change) => change.type !== 'same');
}

test('identical text has no changes', () => {
  assert.deepEqual(changes('the quick brown fox', 'the quick brown fox'), []);
});

test('a changed word is one removal and one addition', () => {
  const result = changes('the quick brown fox', 'the slow brown fox');
  assert.deepEqual(result, [
    { type: 'removed', text: 'quick' },
    { type: 'added', text: 'slow' },
  ]);
});

test('comparison ignores case by default, for copy doc review', () => {
  assert.deepEqual(changes('The Quick Fox', 'the quick fox'), []);
});

test('case-sensitive comparison reports a casing change', () => {
  assert.deepEqual(changes('The Quick Fox', 'the quick fox', { caseSensitive: true }), [
    { type: 'removed', text: 'The Quick Fox' },
    { type: 'added', text: 'the quick fox' },
  ]);
});

test('an added phrase merges into one operation', () => {
  const result = changes('Hello world', 'Hello there big world');
  assert.deepEqual(result, [{ type: 'added', text: 'there big' }]);
});

// --- sentences -------------------------------------------------------------

test('sentences keep offsets that map back to the source', () => {
  const text = 'First sentence. Second sentence! Third?';
  const sentences = splitSentences(text);
  assert.deepEqual(sentences.map((sentence) => sentence.text), [
    'First sentence.',
    'Second sentence!',
    'Third?',
  ]);
  sentences.forEach((sentence) => {
    assert.equal(text.slice(sentence.start, sentence.end), sentence.text);
  });
});

test('an abbreviation does not split a sentence', () => {
  assert.deepEqual(
    splitSentences('Mr. Smith went home. It rained.').map((sentence) => sentence.text),
    ['Mr. Smith went home.', 'It rained.'],
  );
});

test('a decimal point does not split a sentence', () => {
  assert.deepEqual(
    splitSentences('It costs 3.50 today. That is all.').map((sentence) => sentence.text),
    ['It costs 3.50 today.', 'That is all.'],
  );
});

test('a block separator from a multi-paragraph selection splits sentences', () => {
  assert.deepEqual(
    splitSentences('First paragraph.\nSecond paragraph.').map((sentence) => sentence.text),
    ['First paragraph.', 'Second paragraph.'],
  );
});

// --- alignment -------------------------------------------------------------

test('a reference document splits into blank-line sections', () => {
  assert.deepEqual(
    splitSections('First section.\n\nSecond section.\n\nThird.'),
    ['First section.', 'Second section.', 'Third.'],
  );
});

test('sections align by overlap, not by document order', () => {
  const reference = ['Pricing table paragraph.', 'Hero paragraph about care.'];
  const pages = [
    'Hero paragraph about care and community.',
    'Pricing table paragraph with figures.',
  ];
  const { pairs, unmatched } = alignSections(reference, pages);
  assert.equal(unmatched.length, 0);
  assert.equal(pairs.length, 2);
  const hero = pairs.find((pair) => pair.reference.startsWith('Hero'));
  const pricing = pairs.find((pair) => pair.reference.startsWith('Pricing'));
  assert.equal(hero.pageIndex, 0);
  assert.equal(pricing.pageIndex, 1);
});

test('a section with no counterpart is reported, not force-paired', () => {
  const { pairs, unmatched } = alignSections(
    ['Totally unrelated legal notice.'],
    ['Hero paragraph about care and community.'],
  );
  assert.equal(pairs.length, 0);
  assert.equal(unmatched.length, 1);
});

test('an edited sentence pairs with its counterpart', () => {
  const actual = splitSentences('The quick brown fox. A second line.');
  const expected = splitSentences('The quick red fox. A second line.');
  const { pairs, onlyActual, onlyExpected } = alignSentences(actual, expected);
  assert.equal(pairs.length, 2);
  assert.equal(onlyActual.length, 0);
  assert.equal(onlyExpected.length, 0);
  assert.equal(pairs[0].expected.text, 'The quick red fox.');
});

test('an inserted reference sentence is unpaired, not mispaired', () => {
  const actual = splitSentences('Alpha beta. Gamma delta.');
  const expected = splitSentences('Alpha beta. Extra line here. Gamma delta.');
  const { pairs, onlyExpected } = alignSentences(actual, expected);
  assert.equal(pairs.length, 2);
  assert.deepEqual(onlyExpected.map((sentence) => sentence.text), ['Extra line here.']);
});

// --- comparison ------------------------------------------------------------

function rowsOf(actualText, referenceText) {
  return compareText({ actualText, referenceText, label: 'p#hero' });
}

test('one row per changed sentence, with both sentences', () => {
  const rows = rowsOf(
    'The quick brown fox jumps. It is a sunny day.',
    'The quick red fox jumps. It is a sunny day.',
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actual, 'The quick brown fox jumps.');
  assert.equal(rows[0].expected, 'The quick red fox jumps.');
  assert.equal(rows[0].rule, 'wording');
  const kinds = rows[0].segments.map((segment) => segment.type);
  assert.ok(kinds.includes('removed'));
  assert.ok(kinds.includes('added'));
});

test('a casing-only difference is its own rule and severity', () => {
  const rows = rowsOf('Sign Up Now.', 'Sign up now.');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rule, 'casing');
  assert.equal(rows[0].severity, 'suggestion');
});

test('a sentence only on the page is reported as removed', () => {
  const rows = rowsOf('Keep this. Drop this one.',
    'Keep this.');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actual, 'Drop this one.');
  assert.equal(rows[0].expected, '');
  assert.deepEqual(rows[0].segments, [{ type: 'removed', text: 'Drop this one.' }]);
});

test('a sentence only in the reference is reported as missing', () => {
  const rows = rowsOf('Keep this.', 'Keep this. Add this line.');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actual, '');
  assert.equal(rows[0].expected, 'Add this line.');
  assert.deepEqual(rows[0].segments, [{ type: 'added', text: 'Add this line.' }]);
});

test('an unchanged passage produces no rows', () => {
  assert.deepEqual(rowsOf('All good here.', 'All good here.'), []);
});

test('whitespace differences are normalised away', () => {
  assert.deepEqual(rowsOf('All   good\nhere.', 'All good here.'), []);
});

test('the same change has the same identity on a re-run', () => {
  const first = rowsOf('The quick brown fox.', 'The quick red fox.');
  const second = rowsOf('The quick brown fox.', 'The quick red fox.');
  assert.deepEqual(first[0].keyParts, second[0].keyParts);
  assert.equal(
    findingKey('copy-diff', first[0].rule, first[0].keyParts),
    findingKey('copy-diff', second[0].rule, second[0].keyParts),
  );
});

test('two different expected sentences are two identities', () => {
  const one = rowsOf('The quick brown fox.', 'The quick red fox.');
  const other = rowsOf('The quick brown fox.', 'A fast brown fox.');
  assert.notDeepEqual(one[0].keyParts, other[0].keyParts);
});

test('the label travels on the row so the ticket can locate it', () => {
  const rows = compareText({
    actualText: 'Old wording.',
    referenceText: 'New wording.',
    label: 'p#hero',
  });
  assert.equal(rows[0].target, 'p#hero');
});

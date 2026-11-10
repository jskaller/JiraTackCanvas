import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildFindings } from './qaSpelling.js';

const blocks = [{ label: 'p#intro', text: 'Teh quick brown fox jumps over the lazy dog.' }];

function scanned(issues) {
  return { blocks: [{ label: 'p#intro', issues }] };
}

test('a finding carries the sentence, the word and the suggestions', () => {
  const findings = buildFindings(blocks, scanned([{ word: 'teh', suggestions: ['the', 'ten'] }]));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].message, '"teh" \u2192 the, ten');
  assert.equal(findings[0].target, 'p#intro');
  assert.equal(findings[0].evidence.word, 'teh');
  assert.equal(findings[0].evidence.sentence, 'Teh quick brown fox jumps over the lazy dog.');
  assert.deepEqual(findings[0].evidence.suggestions, ['the', 'ten']);
});

test('the key follows the sentence, not the block label', () => {
  const first = buildFindings(blocks, scanned([{ word: 'teh', suggestions: [] }]))[0];
  const relabelled = buildFindings(
    [{ label: 'p.other', text: blocks[0].text }],
    scanned([{ word: 'teh', suggestions: [] }]),
  )[0];
  assert.equal(first.key, relabelled.key);
});

test('a reworded sentence is a new finding', () => {
  const before = buildFindings(blocks, scanned([{ word: 'teh', suggestions: [] }]))[0];
  const after = buildFindings(
    [{ label: 'p#intro', text: 'Teh quick brown fox leapt over a lazy dog.' }],
    scanned([{ word: 'teh', suggestions: [] }]),
  )[0];
  assert.notEqual(before.key, after.key);
});

test('an edit in another sentence of the same block does not change the key', () => {
  const before = buildFindings(
    [{ label: 'p', text: 'Teh cat sat. The dog ran far away.' }],
    scanned([{ word: 'teh', suggestions: [] }]),
  )[0];
  const after = buildFindings(
    [{ label: 'p', text: 'Teh cat sat. A dog ran much further.' }],
    scanned([{ word: 'teh', suggestions: [] }]),
  )[0];
  assert.equal(before.key, after.key);
});

test('one finding per word per block, as the bundle reports them', () => {
  const findings = buildFindings(
    [{ label: 'p', text: 'teh cat and teh dog.' }],
    scanned([{ word: 'teh', suggestions: ['the'] }]),
  );
  assert.equal(findings.length, 1);
});

test('a word the scanner reports but the text does not contain still gets a key', () => {
  const findings = buildFindings(blocks, scanned([{ word: 'zzz', suggestions: [] }]));
  assert.equal(findings.length, 1);
  assert.ok(findings[0].key.length > 0);
  assert.equal(findings[0].evidence.sentence, blocks[0].text);
});

test('a block the scanner skipped produces nothing', () => {
  assert.deepEqual(buildFindings(blocks, { blocks: [] }), []);
  assert.deepEqual(buildFindings([], scanned([])), []);
});

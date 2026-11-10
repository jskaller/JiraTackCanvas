import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildFindings, lintText } from './qaGrammar.js';

function rules(text) {
  return lintText(text).map((issue) => issue.rule).sort();
}

test('repeated words are caught once', () => {
  assert.deepEqual(rules('We shipped the the release.'), ['repeated-word']);
});

test('double spaces and missing spaces after punctuation', () => {
  assert.ok(rules('Two  spaces here.').includes('double-space'));
  assert.ok(rules('One.Two sentences.').includes('missing-space-after-punctuation'));
});

test('could of becomes could have', () => {
  const issues = lintText('We could of shipped it.');
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /could have/);
});

test('a/an agreement, and the u exception', () => {
  assert.ok(rules('This is a apple.').includes('a-vowel'));
  assert.ok(rules('This is an banana.').includes('an-consonant'));
  // "a user" is correct and must not be flagged.
  assert.ok(!rules('This is a user.').includes('a-vowel'));
});

test('their + is suggests there', () => {
  assert.deepEqual(rules('Their is a problem.'), ['their-is']);
});

test('clean prose produces nothing', () => {
  assert.deepEqual(rules('The release is ready and the team is happy.'), []);
});

test('a finding carries the sentence and the matched phrase', () => {
  const findings = buildFindings([
    { label: 'p#intro', text: 'We could of shipped it. Then we went home.' },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'could-of');
  assert.equal(findings[0].evidence.matched, 'could of');
  assert.equal(findings[0].evidence.sentence, 'We could of shipped it.');
});

test('identity follows the sentence, not the block', () => {
  const before = buildFindings([{ label: 'p', text: 'We could of shipped it. Then we went home.' }])[0];
  const otherSentence = buildFindings([{ label: 'p', text: 'We could of shipped it. A different ending.' }])[0];
  assert.equal(before.key, otherSentence.key);

  const reworded = buildFindings([{ label: 'p', text: 'We could of shipped the release. Then we went home.' }])[0];
  assert.notEqual(before.key, reworded.key);
});

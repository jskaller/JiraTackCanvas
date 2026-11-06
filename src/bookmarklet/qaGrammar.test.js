import { test } from 'node:test';
import assert from 'node:assert/strict';

import { lintText } from './qaGrammar.js';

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

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { diffWords } from './qaDiff.js';

function changes(actual, expected) {
  return diffWords(actual, expected).filter((change) => change.type !== 'same');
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

test('comparison ignores case', () => {
  assert.deepEqual(changes('The Quick Fox', 'the quick fox'), []);
});

test('an added phrase merges into one operation', () => {
  const result = changes('Hello world', 'Hello there big world');
  assert.deepEqual(result, [{ type: 'added', text: 'there big' }]);
});

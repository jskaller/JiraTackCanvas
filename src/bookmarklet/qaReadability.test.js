import { test } from 'node:test';
import assert from 'node:assert/strict';

import { measureReadability } from './qaReadability.js';

test('empty text has nothing to measure', () => {
  assert.equal(measureReadability(''), null);
  assert.equal(measureReadability('   '), null);
});

test('a short plain sentence scores as easy', () => {
  const metrics = measureReadability('The cat sat on the mat.');
  assert.equal(metrics.words, 6);
  assert.equal(metrics.sentences, 1);
  assert.ok(metrics.grade < 5, `grade ${metrics.grade}`);
});

test('dense prose scores harder than plain prose', () => {
  const plain = measureReadability('The dog ran to the park. It was a good day.');
  const dense = measureReadability(
    'Notwithstanding the aforementioned considerations, the implementation demonstrates considerable complexity throughout.',
  );
  assert.ok(dense.grade > plain.grade, `${dense.grade} vs ${plain.grade}`);
});

test('more words per sentence raises the grade', () => {
  const short = measureReadability('We went home. We ate food. We slept well.');
  const long = measureReadability(
    'We went home after the meeting concluded and then we ate food while discussing the results and finally we slept very well indeed.',
  );
  assert.ok(long.grade > short.grade, `${long.grade} vs ${short.grade}`);
});

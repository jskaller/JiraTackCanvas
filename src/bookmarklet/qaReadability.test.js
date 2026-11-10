import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildFindings, measureReadability, worstSentence } from './qaReadability.js';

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

const DENSE = 'Notwithstanding the aforementioned considerations, the implementation of '
  + 'comprehensive organisational restructuring initiatives necessitates considerable '
  + 'administrative deliberation and substantial interdisciplinary collaboration.';

test('a dense block is reported with its worst sentence', () => {
  const findings = buildFindings([{ label: 'p#intro', text: DENSE }]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'hard-block');
  assert.ok(findings[0].evidence.grade >= 14, `grade ${findings[0].evidence.grade}`);
  assert.ok(findings[0].evidence.sentence.length > 0);
  assert.ok(DENSE.includes(findings[0].evidence.sentence.replace(/\u2026/g, '').trim()));
});

test('plain prose is not reported', () => {
  assert.deepEqual(buildFindings([{ label: 'p', text: 'The cat sat on the mat. The dog ran.' }]), []);
});

test('identity is the block and its opening sentence', () => {
  const first = buildFindings([{ label: 'p#intro', text: DENSE }])[0];
  const extended = buildFindings([{ label: 'p#intro', text: `${DENSE} Short extra line.` }])[0];
  assert.equal(first.key, extended.key);

  const rewritten = buildFindings([{
    label: 'p#intro',
    text: 'Whereas the initiative requires deliberation, implementation continues.',
  }])[0];
  assert.notEqual(first.key, rewritten.key);

  const moved = buildFindings([{ label: 'p#other', text: DENSE }])[0];
  assert.notEqual(first.key, moved.key);
});

test('the worst sentence ignores fragments too short to judge', () => {
  const text = 'Tiny line. Notwithstanding the aforementioned interdisciplinary considerations, '
    + 'implementation necessitates substantial administrative deliberation.';
  const worst = worstSentence(text);
  assert.match(worst.sentence, /Notwithstanding/);
  assert.ok(worst.grade > 14);
});

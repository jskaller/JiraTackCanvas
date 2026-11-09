import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DECISION,
  annotate,
  clearDecision,
  decisionFor,
  emptyDecisions,
  isRuleSuppressed,
  keptFindings,
  pruneDecisions,
  setDecision,
  suppressRule,
  tally,
  unsuppressRule,
} from './qaDecisions.js';

const findings = [
  { key: 'k1', rule: 'dictionary', target: 'p#intro', message: 'teh' },
  { key: 'k2', rule: 'dictionary', target: 'p#intro', message: 'recieve' },
  { key: 'k3', rule: 'passive', target: 'p#body', message: 'was made' },
];

test('an empty state reports every finding open', () => {
  assert.equal(decisionFor(emptyDecisions(), 'k1'), DECISION.OPEN);
  assert.deepEqual(tally(findings, emptyDecisions()), {
    total: 3, kept: 0, stet: 0, open: 3, suppressed: 0,
  });
});

test('setting a decision leaves the previous state untouched', () => {
  const before = emptyDecisions();
  const after = setDecision(before, 'k1', DECISION.KEPT, { by: 'acc-1', at: '2026-11-09T10:00:00.000Z' });
  assert.equal(decisionFor(before, 'k1'), DECISION.OPEN);
  assert.equal(decisionFor(after, 'k1'), DECISION.KEPT);
  assert.equal(after.decisions.k1.by, 'acc-1');
});

test('setting open clears a decision', () => {
  const kept = setDecision(emptyDecisions(), 'k1', DECISION.KEPT);
  const cleared = clearDecision(kept, 'k1');
  assert.equal(decisionFor(cleared, 'k1'), DECISION.OPEN);
  assert.equal(Object.keys(cleared.decisions).length, 0);
});

test('an unknown decision value is ignored', () => {
  const state = setDecision(emptyDecisions(), 'k1', 'maybe');
  assert.equal(decisionFor(state, 'k1'), DECISION.OPEN);
});

test('tally separates kept, stet and open', () => {
  let state = setDecision(emptyDecisions(), 'k1', DECISION.KEPT);
  state = setDecision(state, 'k2', DECISION.STET);
  assert.deepEqual(tally(findings, state), {
    total: 3, kept: 1, stet: 1, open: 1, suppressed: 0,
  });
});

test('kept findings are the raise payload, in page order', () => {
  let state = setDecision(emptyDecisions(), 'k3', DECISION.KEPT);
  state = setDecision(state, 'k1', DECISION.KEPT);
  state = setDecision(state, 'k2', DECISION.STET);
  assert.deepEqual(keptFindings(findings, state).map((finding) => finding.key), ['k1', 'k3']);
});

test('a suppressed rule hides its findings and is counted', () => {
  const state = suppressRule(emptyDecisions(), 'dictionary', { reason: 'brand terms' });
  assert.equal(isRuleSuppressed(state, 'dictionary'), true);
  assert.deepEqual(tally(findings, state), {
    total: 1, kept: 0, stet: 0, open: 1, suppressed: 2,
  });
  assert.equal(annotate(findings, state).length, 1);
});

test('a rule can be unsuppressed', () => {
  const state = unsuppressRule(suppressRule(emptyDecisions(), 'passive'), 'passive');
  assert.equal(isRuleSuppressed(state, 'passive'), false);
});

test('pruning drops stale decisions for findings the page no longer has', () => {
  const now = Date.parse('2026-11-09T12:00:00.000Z');
  let state = setDecision(emptyDecisions(), 'gone', DECISION.STET, { at: '2026-09-01T00:00:00.000Z' });
  state = setDecision(state, 'recent', DECISION.STET, { at: '2026-11-08T00:00:00.000Z' });
  state = setDecision(state, 'live', DECISION.STET, { at: '2026-01-01T00:00:00.000Z' });

  const pruned = pruneDecisions(state, ['live'], { now });
  assert.equal(decisionFor(pruned, 'gone'), DECISION.OPEN);
  assert.equal(decisionFor(pruned, 'recent'), DECISION.STET);
  assert.equal(decisionFor(pruned, 'live'), DECISION.STET);
});

test('a decision with no readable timestamp is never pruned', () => {
  const state = {
    decisions: { undated: { state: DECISION.STET, at: 'not-a-date' } },
    suppressedRules: {},
  };
  const pruned = pruneDecisions(state, [], { now: Date.parse('2030-01-01T00:00:00.000Z') });
  assert.equal(decisionFor(pruned, 'undated'), DECISION.STET);
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  kvsStats,
  readKvs,
  resetKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import {
  ensureCanvasRecord,
  readCanvasRecord,
  readRegistryStamp,
} from '../../lib/canvasRegistry.js';
import { qaGetIgnore, qaSetIgnore } from './qaIgnore.js';

/**
 * M-10 / D106: the ignore list lives on the canvas record, which every setter
 * used to read and write back wholesale. Two reviewers adding a term at once
 * lost one term, and an add racing a remove resurrected or dropped a term.
 * Both now compute from the record *inside* its lock.
 */

let CANVAS = null;

function reviewer(extra = {}) {
  return {
    sub: 'acc-reviewer-1',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: '*',
    isAdmin: false,
    ...extra,
  };
}

function termsOf(entries) {
  return entries.map((entry) => entry.term).sort();
}

beforeEach(async () => {
  resetKvs();
  resetApi();
  const { record } = await ensureCanvasRecord({ name: 'Fixture canvas' });
  CANVAS = record.key;
});

test('two concurrent adds of different terms both land on the record', async () => {
  const [first, second] = await Promise.all([
    qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack' }, reviewer()),
    qaSetIgnore({ canvasId: CANVAS, term: 'Atlassian' }, reviewer()),
  ]);

  assert.equal(first.ok, true, `first add failed: ${JSON.stringify(first)}`);
  assert.equal(second.ok, true, `second add failed: ${JSON.stringify(second)}`);
  assert.equal(first.data.changed, true);
  assert.equal(second.data.changed, true);

  const record = await readCanvasRecord(CANVAS);
  assert.deepEqual(termsOf(record.qaIgnore), ['Atlassian', 'JiraTack']);
  assert.deepEqual(
    termsOf((await qaGetIgnore({ canvasId: CANVAS }, reviewer())).data.terms),
    ['Atlassian', 'JiraTack'],
  );
});

test('a concurrent add and remove of different terms compose', async () => {
  await qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack' }, reviewer());

  const [added, removed] = await Promise.all([
    qaSetIgnore({ canvasId: CANVAS, term: 'Atlassian' }, reviewer()),
    qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack', action: 'remove' }, reviewer()),
  ]);

  assert.equal(added.ok, true);
  assert.equal(removed.ok, true);
  // An unlocked pair leaves JiraTack behind (the add wrote a copy that still
  // had it) or loses Atlassian (the remove wrote its stale copy last).
  assert.deepEqual(termsOf((await readCanvasRecord(CANVAS)).qaIgnore), ['Atlassian']);
});

test('adding a term that is already present writes nothing', async () => {
  await qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack' }, reviewer());

  const before = readKvs(`canvas:${CANVAS}`);
  const stampBefore = await readRegistryStamp();
  const setsBefore = kvsStats().sets;

  const again = await qaSetIgnore({ canvasId: CANVAS, term: 'jiratack' }, reviewer());

  assert.equal(again.ok, true);
  assert.equal(again.data.changed, false);
  assert.deepEqual(again.data.terms, before.qaIgnore, 'the original casing and provenance are kept');
  assert.deepEqual(readKvs(`canvas:${CANVAS}`), before, 'the record was not rewritten');
  assert.equal(await readRegistryStamp(), stampBefore, 'the registry stamp did not move');

  // No canvas-record write happened. The lock token itself is one KVS write
  // (HEAD, with no lock, writes nothing here either); a record write would make
  // the delta 2, and the record comparison above would already have failed.
  assert.ok(kvsStats().sets - setsBefore <= 1, 'no canvas-record write');
});

test('removing a term that is not present writes nothing', async () => {
  await qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack' }, reviewer());

  const before = readKvs(`canvas:${CANVAS}`);
  const stampBefore = await readRegistryStamp();
  const setsBefore = kvsStats().sets;

  const result = await qaSetIgnore({ canvasId: CANVAS, term: 'Nope', action: 'remove' }, reviewer());

  assert.equal(result.ok, true);
  assert.equal(result.data.changed, false);
  assert.deepEqual(readKvs(`canvas:${CANVAS}`), before);
  assert.equal(await readRegistryStamp(), stampBefore);
  assert.ok(kvsStats().sets - setsBefore <= 1, 'no canvas-record write');
});

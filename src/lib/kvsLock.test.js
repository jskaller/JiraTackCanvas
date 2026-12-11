import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readKvs,
  resetKvs,
  seedKvs,
  setKvsGetFailure,
} from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { withLock } from './kvsLock.js';

/**
 * M-9: the per-epic lock behind the index rewrite.
 *
 * The store stub's `set` already honours `keyPolicy: 'FAIL_IF_EXISTS'` (it
 * throws when the key exists), and `delete` removes the key, so these tests
 * exercise the same compare-and-set the platform provides rather than a mock of
 * it. The lock key shape is the one qaRaise uses.
 */

const KEY = 'qaEpicIndex:DEV-1';

beforeEach(() => {
  resetKvs();
});

test('acquires the key, runs the callback and releases it', async () => {
  let seen = null;
  const outcome = await withLock(KEY, async () => {
    // The token is held for the duration of the callback: that is what makes
    // the key a lock rather than a marker.
    seen = readKvs(KEY);
    return 'done';
  });

  assert.deepEqual(outcome, { locked: true, value: 'done' });
  assert.equal(typeof seen, 'string');
  assert.ok(seen.length > 0);
  // Released: a later raise can take it.
  assert.equal(readKvs(KEY), undefined);
});

test('a second holder while the first is inside times out and reports locked:false', async () => {
  let second = null;
  let waitedMs = 0;

  await withLock(KEY, async () => {
    const started = Date.now();
    // Tiny timeout so the test proves the bound without waiting the default.
    second = await withLock(KEY, async () => 'never', { timeoutMs: 60, retryMs: 10 });
    waitedMs = Date.now() - started;
  });

  assert.deepEqual(second, { locked: false, value: null });
  // Bounded wait, not an indefinite block.
  assert.ok(waitedMs >= 50, `waited ${waitedMs}ms`);
  // And not the caller's function: an unacquired lock never runs the work.
  assert.equal(readKvs(KEY), undefined);
});

test('release does not delete a lock this call no longer owns', async () => {
  await withLock(KEY, async () => {
    // Another invocation's TTL expired and it took the key, or the entry was
    // replaced: this call must not delete a lock it does not hold.
    seedKvs({ [KEY]: 'a-different-token' });
    return 'ok';
  });

  assert.equal(readKvs(KEY), 'a-different-token');
});

test('a throwing callback still releases the lock and propagates', async () => {
  await assert.rejects(
    () => withLock(KEY, async () => { throw new Error('boom'); }),
    /boom/,
  );
  assert.equal(readKvs(KEY), undefined);
});

test('a release failure does not fail the caller', async () => {
  // The read inside the release throws; the TTL is the backstop, and the
  // caller's value must still come back (D105: the index never fails a raise).
  setKvsGetFailure([KEY]);
  const outcome = await withLock(KEY, async () => 42);

  assert.equal(outcome.locked, true);
  assert.equal(outcome.value, 42);
});

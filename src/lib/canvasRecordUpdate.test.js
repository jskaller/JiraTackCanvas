import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { readKvs, resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  ensureCanvasRecord,
  readCanvasRecord,
  readRegistryStamp,
  setCanvasFolder,
  updateCanvasRecord,
} from './canvasRegistry.js';

/**
 * M-10 / D106: `updateCanvasRecord` is the shared read-modify-write primitive
 * on top of `withLock`. It re-reads inside the lock, applies `mutate` to the
 * fresh record, and writes nothing when `mutate` answers null.
 *
 * This file covers the primitive itself; canvasSetters.concurrency.test.js
 * covers the public setters built on it. The primitive is new in this change,
 * so there is no HEAD version to run it against.
 */

let CANVAS = null;

beforeEach(async () => {
  resetKvs();
  const { record } = await ensureCanvasRecord({ name: 'Fixture canvas' });
  CANVAS = record.key;
});

test('two concurrent updates of different fields both survive', async () => {
  const [first, second] = await Promise.all([
    updateCanvasRecord(CANVAS, (record) => ({ ...record, folder: 'QA' })),
    updateCanvasRecord(CANVAS, (record) => ({ ...record, styleGuideId: 'sg-123' })),
  ]);

  assert.ok(first, 'the first update should report the written record');
  assert.ok(second, 'the second update should report the written record');

  const record = await readCanvasRecord(CANVAS);
  assert.equal(record.folder, 'QA');
  assert.equal(record.styleGuideId, 'sg-123');
});

test('mutate sees the record as another writer left it, not the caller\'s snapshot', async () => {
  await setCanvasFolder(CANVAS, 'QA');

  let seen = null;
  await updateCanvasRecord(CANVAS, (record) => {
    seen = record.folder;
    return { ...record, styleGuideId: 'sg-123' };
  });

  assert.equal(seen, 'QA');
});

test('a mutate that returns null writes nothing and bumps no stamp', async () => {
  await setCanvasFolder(CANVAS, 'QA');
  const before = readKvs(`canvas:${CANVAS}`);
  const stampBefore = await readRegistryStamp();

  const result = await updateCanvasRecord(CANVAS, () => null);

  assert.equal(result, null, 'a declined change reports no record');
  assert.deepEqual(readKvs(`canvas:${CANVAS}`), before, 'the record was not rewritten');
  assert.equal(await readRegistryStamp(), stampBefore, 'the registry stamp did not move');
});

test('an absent record runs no mutation and writes nothing', async () => {
  let called = false;
  const result = await updateCanvasRecord('c-doesnotexist', (record) => {
    called = true;
    return record;
  });

  assert.equal(result, null);
  assert.equal(called, false, 'mutate must not run for a missing record');
});

test('a null key is a no-op rather than a lock on "null"', async () => {
  let called = false;
  const result = await updateCanvasRecord(null, () => {
    called = true;
    return { key: 'x' };
  });

  assert.equal(result, null);
  assert.equal(called, false);
});

test('a throwing mutation releases the lock for the next writer', async () => {
  await assert.rejects(
    () => updateCanvasRecord(CANVAS, () => { throw new Error('boom'); }),
    /boom/,
  );

  assert.equal(readKvs(`canvasRecord:${CANVAS}`), undefined, 'the lock was released');

  // The next writer is not blocked by the failed one.
  const written = await setCanvasFolder(CANVAS, 'After the throw');
  assert.equal(written.folder, 'After the throw');
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readKvs,
  resetKvs,
  seedKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord, readCanvasRecord } from '../../lib/canvasRegistry.js';
import { qaSetIgnore } from './qaIgnore.js';

/**
 * M-10 / D106: the ignore list is written through the canvas record's lock.
 * A lock another invocation holds must stop the write, not wait forever and
 * not delete the holder's token. `withLock`'s default bound is 3 s, so one test
 * covers the whole refusal.
 */

let CANVAS = null;
const FOREIGN = 'foreign-token';

function reviewer() {
  return {
    sub: 'acc-reviewer-1',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: '*',
    isAdmin: false,
  };
}

beforeEach(async () => {
  resetKvs();
  resetApi();
  const { record } = await ensureCanvasRecord({ name: 'Fixture canvas' });
  CANVAS = record.key;
  seedKvs({ [`canvasRecord:${CANVAS}`]: FOREIGN });
});

test('a lock miss refuses the write and leaves the foreign lock in place', async () => {
  const before = readKvs(`canvas:${CANVAS}`);

  const result = await qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack' }, reviewer());

  // Safety first: whatever the caller is told, the record must be untouched and
  // the holder's token must survive.
  assert.deepEqual(readKvs(`canvas:${CANVAS}`), before, 'the record was not rewritten');
  assert.equal(readKvs(`canvasRecord:${CANVAS}`), FOREIGN, 'the holder still owns the lock');
  assert.deepEqual((await readCanvasRecord(CANVAS)).qaIgnore, undefined);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED', JSON.stringify(result));
});

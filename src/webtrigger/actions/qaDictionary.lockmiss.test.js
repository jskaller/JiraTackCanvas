import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readKvs,
  resetKvs,
  seedKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { qaDictionary } from './qaDictionary.js';

/**
 * M-10 / D106: add, remove and import are read-modify-write on one shared
 * dictionary document, so each runs under `qaDictionary:<dictionary key>`.
 *
 * A lock another invocation holds must *stop* the change. The previous shape
 * fell back to reading the dictionary and answered `ok: true` with a `words`
 * list, which told the reviewer their word was stored when it was not. Now a
 * missed lock is `null` from the library and `RATE_LIMITED` from the action.
 *
 * `withLock` spends its 3 s bound before refusing, so this file is slow by
 * design; each test covers one op end to end.
 */

const DATA_KEY = 'qaDictionary:words';
const LOCK_KEY = `qaDictionary:${DATA_KEY}`;
// A live lease record, not a bare string: strings are stale by definition now (W2).
const FOREIGN = { token: 'foreign-token', expiresAt: Date.now() + 60_000 };

function reviewer(extra = {}) {
  return {
    sub: 'acc-qa',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['ET'],
    ...extra,
  };
}

beforeEach(() => {
  resetKvs();
  seedKvs({ [LOCK_KEY]: FOREIGN });
});

function assertRefused(result) {
  assert.equal(result.ok, false, `expected a refusal, got ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'RATE_LIMITED', JSON.stringify(result));
  assert.equal(
    result.error.message,
    'Another dictionary change is in progress. Try again.',
  );
  assert.equal(readKvs(DATA_KEY), undefined, 'the dictionary was not written');
  assert.deepEqual(readKvs(LOCK_KEY), FOREIGN, 'the holder still owns the lock');
}

test('add refuses with RATE_LIMITED and stores nothing when the lock is held', async () => {
  assertRefused(await qaDictionary({ op: 'add', word: 'Montefiore' }, reviewer()));
});

test('remove refuses with RATE_LIMITED and stores nothing when the lock is held', async () => {
  assertRefused(await qaDictionary({ op: 'remove', word: 'Montefiore' }, reviewer({ isAdmin: true })));
});

test('import refuses with RATE_LIMITED and stores nothing when the lock is held', async () => {
  assertRefused(await qaDictionary({
    op: 'import',
    csv: 'word,definition\nPaclitaxel,Drug\n',
  }, reviewer({ isAdmin: true })));
});

test('a dry-run import takes no lock, so it still previews while one is held', async () => {
  // Documented in DECISIONS D106: the dry run never writes, so it must not be
  // refused by another writer's lock.
  const result = await qaDictionary({
    op: 'import',
    csv: 'word,definition\nPaclitaxel,Drug\n',
    dryRun: true,
  }, reviewer({ isAdmin: true }));

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.preview, true);
  assert.equal(result.data.added, 1);
  assert.equal(readKvs(DATA_KEY), undefined, 'a dry run does not store the words');
  assert.deepEqual(readKvs(LOCK_KEY), FOREIGN, 'the holder still owns the lock');
});

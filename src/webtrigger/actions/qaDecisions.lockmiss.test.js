import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readKvs,
  resetKvs,
  seedKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { decisionsStorageKey, qaSaveDecisions } from './qaDecisions.js';

/**
 * M-10 / D106: a lock that cannot be taken inside its bound must leave the
 * other writer's document alone. `withLock` takes 3 s to give up by default, so
 * one test covers the whole refusal.
 *
 * The foreign token stands in for a concurrent invocation that holds the lock:
 * it is a value this call did not write, so the token-checked release must not
 * delete it either.
 */

const CANVAS = 'Fixture canvas';
const PAGE = 'https://shopify.example/pricing?utm_source=mail&currency=USD';
const ACCOUNT = 'acc-reviewer-1';

const RECORD_KEY = decisionsStorageKey(ACCOUNT, CANVAS, normalizeUrl(PAGE), 'spelling');
const LOCK_KEY = `qaDecisions:${RECORD_KEY}`;
// A live lease record, not a bare string: strings are stale by definition now (W2).
const FOREIGN = { token: 'foreign-token', expiresAt: Date.now() + 60_000 };

function reviewer() {
  return {
    sub: ACCOUNT,
    scope: 'create',
    qaAvailable: true,
    permittedProjects: '*',
    isAdmin: false,
  };
}

beforeEach(() => {
  resetKvs();
  seedKvs({ [LOCK_KEY]: FOREIGN });
});

test('a save that cannot take the document lock refuses, writes nothing and leaves the lock', async () => {
  const started = Date.now();
  const result = await qaSaveDecisions({
    canvasId: CANVAS,
    pageUrl: PAGE,
    tool: 'spelling',
    decisions: { k1: { state: 'kept' } },
  }, reviewer());
  const waitedMs = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.message, 'Another save is in progress for this page. Try again.');
  assert.ok(waitedMs >= 2900, `the bounded wait should be spent before refusing (waited ${waitedMs}ms)`);

  assert.equal(readKvs(RECORD_KEY), undefined, 'no half-written document');
  assert.deepEqual(readKvs(LOCK_KEY), FOREIGN, 'the holder still owns the lock');
});

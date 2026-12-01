import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvs, resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  claimDedupe,
  releaseDedupe,
  rememberCreatedIssue,
  dedupeDetails,
  DEDUPE_WINDOW_MS,
} from './issueDedupe.js';

/**
 * The duplicate this file exists for (D81): two submissions milliseconds apart
 * both read "no ticket yet" and both created. The claim is a real
 * compare-and-set, so only one of them may proceed.
 */

beforeEach(() => {
  resetKvs();
});

function details(extra = {}) {
  return dedupeDetails({
    canvas: 'KAN-118',
    url: 'https://example.com/page',
    summary: '[JiraTack] Change this',
    textChange: { original: 'Montefiore Einstein', suggested: 'MONTE-THE-BEST' },
    selector: null,
    pinPosition: '12,34',
    ...extra,
  });
}

test('two claims for the same capture: one wins, the other waits and sees the ticket', async () => {
  const first = await claimDedupe(details());
  assert.equal(first.ok, true);

  // The second claim cannot take the key. It polls until the first records the
  // ticket, then reports that ticket instead of creating a second one.
  const secondResult = claimDedupe(details(), { waitMs: 5000 });
  // Simulate the first create finishing while the second is waiting.
  setTimeout(() => {
    rememberCreatedIssue(details(), { key: 'KAN-200', id: '200' });
  }, 50);
  const second = await secondResult;

  assert.equal(second.ok, undefined);
  assert.equal(second.duplicate.key, 'KAN-200');
});

test('a claim nobody completed is released so a retry can proceed', async () => {
  const claim = await claimDedupe(details());
  assert.equal(claim.ok, true);

  await releaseDedupe(claim);

  const again = await claimDedupe(details());
  assert.equal(again.ok, true);
});

test('a release cannot free a ticket that was actually filed', async () => {
  const claim = await claimDedupe(details());
  await rememberCreatedIssue(details(), { key: 'KAN-201', id: '201' });
  await releaseDedupe(claim);

  const again = await claimDedupe(details());
  assert.equal(again.duplicate.key, 'KAN-201');
});

test('an identical capture is a duplicate; a different summary is not', async () => {
  await claimDedupe(details());
  await rememberCreatedIssue(details(), { key: 'KAN-202', id: '202' });

  const same = await claimDedupe(details());
  assert.equal(same.duplicate.key, 'KAN-202');

  const other = await claimDedupe(details({ summary: '[JiraTack] Another change' }));
  assert.equal(other.ok, true);
});

test('a finished ticket older than the window is not a duplicate', async () => {
  const claim = await claimDedupe(details());
  assert.equal(claim.ok, true);
  await kvs.set(claim.key, {
    key: 'KAN-203',
    id: '203',
    at: Date.now() - DEDUPE_WINDOW_MS - 1000,
  });

  const again = await claimDedupe(details());
  assert.equal(again.ok, true);
});

test('a pending claim left by a dead invocation is taken over after the stale window', async () => {
  const claim = await claimDedupe(details());
  assert.equal(claim.ok, true);
  // A worker killed mid-create leaves a pending row with no ticket behind it.
  await kvs.set(claim.key, { state: 'pending', token: 'gone', at: Date.now() - 10 * 60 * 1000 });

  const again = await claimDedupe(details());
  assert.equal(again.ok, true);
});

test('a live pending claim makes the second caller refuse rather than create', async () => {
  const claim = await claimDedupe(details());
  assert.equal(claim.ok, true);

  const second = await claimDedupe(details(), { waitMs: 300 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'in-flight');
});

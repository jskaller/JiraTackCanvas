import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, readKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  urlIndexKey,
  canvasIndexKey,
  recordPinInIndex,
  readUrlEntry,
  readCanvasEntry,
  isCompleteUrlBucket,
  isCompleteCanvasEntry,
  healUrlBucket,
  healCanvasEntry,
  repairBudgetAllows,
  repairHour,
  REPAIR_PER_HOUR,
  MAX_KEYS_PER_ENTRY,
} from './readModel.js';

beforeEach(() => {
  resetKvs();
});

function urlKeys(canonical, canvasKey) {
  const entry = readKvs(urlIndexKey(canonical));
  return entry && entry.byCanvas && entry.byCanvas[canvasKey] ? entry.byCanvas[canvasKey].keys : undefined;
}

test('url keys are stable hashes, canvas keys are namespaced', () => {
  assert.equal(urlIndexKey('https://x.test/a'), urlIndexKey('https://x.test/a'));
  assert.notEqual(urlIndexKey('https://x.test/a'), urlIndexKey('https://x.test/b'));
  assert.ok(urlIndexKey('https://x.test/a').startsWith('rm:url:'));
  assert.equal(canvasIndexKey('abc'), 'rm:canvas:abc');
});

test('a created ticket lands in its canvas bucket and the canvas entry', async () => {
  const res = await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-1' });
  assert.deepEqual(res, { urlIndexed: true, canvasIndexed: true });
  assert.deepEqual(urlKeys('https://x.test/a', 'c1'), ['TEST-1']);
  assert.deepEqual(readKvs(canvasIndexKey('c1')).keys, ['TEST-1']);
  // The url entry carries no other canvas.
  assert.deepEqual(Object.keys(readKvs(urlIndexKey('https://x.test/a')).byCanvas), ['c1']);
});

test('repeat records do not duplicate the key', async () => {
  await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-1' });
  await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-2' });
  await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-1' });
  assert.deepEqual(urlKeys('https://x.test/a', 'c1'), ['TEST-1', 'TEST-2']);
});

test('missing canvas records nothing anywhere', async () => {
  const res = await recordPinInIndex({ canvasKey: '', url: 'https://x.test/a', issueKey: 'TEST-1' });
  assert.deepEqual(res, { urlIndexed: false, canvasIndexed: false });
  assert.equal(readKvs(urlIndexKey('https://x.test/a')), undefined);
});

test('missing issue key records nothing', async () => {
  const res = await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: '' });
  assert.deepEqual(res, { urlIndexed: false, canvasIndexed: false });
});

test('entries are capped, oldest first', async () => {
  const seed = Array.from({ length: MAX_KEYS_PER_ENTRY }, (_, i) => `K-${i}`);
  seedKvs({
    [urlIndexKey('https://x.test/a')]: { byCanvas: { c1: { keys: seed, complete: true } }, updatedAt: 0 },
    [canvasIndexKey('c1')]: { keys: seed, complete: true, updatedAt: 0 },
  });
  await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'K-NEW' });
  const bucket = urlKeys('https://x.test/a', 'c1');
  assert.equal(bucket.length, MAX_KEYS_PER_ENTRY);
  assert.equal(bucket[bucket.length - 1], 'K-NEW');
  assert.ok(!bucket.includes('K-0'));
  // Eviction demotes the entry so a dropped key is repaired rather than hidden.
  assert.equal(isCompleteUrlBucket(await readUrlEntry('https://x.test/a'), 'c1'), null);
});

test('concurrent appends do not lose keys on a completed entry (S3-04)', async () => {
  seedKvs({
    [urlIndexKey('https://x.test/a')]: { byCanvas: { c1: { keys: ['OLD-1'], complete: true } }, updatedAt: 0 },
    [canvasIndexKey('c1')]: { keys: ['OLD-1'], complete: true, updatedAt: 0 },
  });
  await Promise.all([
    recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-A' }),
    recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-B' }),
  ]);
  assert.deepEqual(urlKeys('https://x.test/a', 'c1').slice().sort(), ['OLD-1', 'TEST-A', 'TEST-B']);
  assert.deepEqual(isCompleteUrlBucket(await readUrlEntry('https://x.test/a'), 'c1').slice().sort(), ['OLD-1', 'TEST-A', 'TEST-B']);
  assert.deepEqual(isCompleteCanvasEntry(await readCanvasEntry('c1')).slice().sort(), ['OLD-1', 'TEST-A', 'TEST-B']);
});

test('incomplete entries are not served', async () => {
  seedKvs({
    [urlIndexKey('https://x.test/a')]: { byCanvas: { c1: { keys: ['TEST-1'], complete: false } }, updatedAt: 0 },
    [canvasIndexKey('c1')]: { keys: ['TEST-1'], updatedAt: 0 },
  });
  assert.equal(isCompleteUrlBucket(await readUrlEntry('https://x.test/a'), 'c1'), null);
  assert.equal(isCompleteCanvasEntry(await readCanvasEntry('c1')), null);
});

test('legacy flat entries are treated as absent', async () => {
  seedKvs({ [urlIndexKey('https://x.test/a')]: { keys: ['TEST-1'], updatedAt: 0 } });
  assert.equal(await readUrlEntry('https://x.test/a'), null);
});

test('a full scan heals the bucket and completes it', async () => {
  await healUrlBucket('https://x.test/a', 'c1', ['TEST-9', 'TEST-1']);
  assert.deepEqual(isCompleteUrlBucket(await readUrlEntry('https://x.test/a'), 'c1'), ['TEST-9', 'TEST-1']);
});

test('a wantAll scan replaces and completes the canvas entry', async () => {
  seedKvs({ [canvasIndexKey('c1')]: { keys: ['STALE-1'], complete: false, updatedAt: 0 } });
  await healCanvasEntry('c1', ['TEST-1', 'TEST-2'], true);
  assert.deepEqual(isCompleteCanvasEntry(await readCanvasEntry('c1')), ['TEST-1', 'TEST-2']);
});

test('a pair-scoped scan merges without completing', async () => {
  seedKvs({ [canvasIndexKey('c1')]: { keys: ['OLD-1'], complete: false, updatedAt: 0 } });
  await healCanvasEntry('c1', ['TEST-1'], false);
  const entry = await readCanvasEntry('c1');
  assert.deepEqual(entry.keys, ['OLD-1', 'TEST-1']);
  assert.equal(isCompleteCanvasEntry(entry), null);
});

test('appends preserve a completed canvas entry', async () => {
  seedKvs({ [canvasIndexKey('c1')]: { keys: ['TEST-1'], complete: true, updatedAt: 0 } });
  await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-2' });
  assert.deepEqual(isCompleteCanvasEntry(await readCanvasEntry('c1')), ['TEST-1', 'TEST-2']);
});

test('the repair budget caps per installation per hour', async () => {
  const hour = repairHour(Date.parse('2026-11-23T10:00:00Z'));
  assert.equal(hour, '2026112310');
  for (let i = 0; i < REPAIR_PER_HOUR; i += 1) {
    assert.equal(await repairBudgetAllows('inst-1'), true);
  }
  assert.equal(await repairBudgetAllows('inst-1'), false);
  // Another installation has its own budget.
  assert.equal(await repairBudgetAllows('inst-2'), true);
});

test('no installation id fails the budget open', async () => {
  assert.equal(await repairBudgetAllows(''), true);
});

test('a truncated scan heals keys without marking complete', async () => {
  await healUrlBucket('https://x.test/a', 'c1', ['TEST-1', 'TEST-2'], false);
  const entry = await readUrlEntry('https://x.test/a');
  assert.deepEqual(entry.byCanvas.c1.keys, ['TEST-1', 'TEST-2']);
  assert.equal(isCompleteUrlBucket(entry, 'c1'), null);
  // The next successful scan promotes it.
  await healUrlBucket('https://x.test/a', 'c1', ['TEST-1', 'TEST-2'], true);
  assert.deepEqual(isCompleteUrlBucket(await readUrlEntry('https://x.test/a'), 'c1'), ['TEST-1', 'TEST-2']);
});

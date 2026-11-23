import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, readKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  urlIndexKey,
  canvasIndexKey,
  recordPinInIndex,
  MAX_KEYS_PER_ENTRY,
} from './readModel.js';

beforeEach(() => {
  resetKvs();
});

test('url keys are stable hashes, canvas keys are namespaced', () => {
  assert.equal(urlIndexKey('https://x.test/a'), urlIndexKey('https://x.test/a'));
  assert.notEqual(urlIndexKey('https://x.test/a'), urlIndexKey('https://x.test/b'));
  assert.ok(urlIndexKey('https://x.test/a').startsWith('rm:url:'));
  assert.equal(canvasIndexKey('abc'), 'rm:canvas:abc');
});

test('a created ticket lands in both entries', async () => {
  const res = await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-1' });
  assert.deepEqual(res, { urlIndexed: true, canvasIndexed: true });
  assert.deepEqual(readKvs(urlIndexKey('https://x.test/a')).keys, ['TEST-1']);
  assert.deepEqual(readKvs(canvasIndexKey('c1')).keys, ['TEST-1']);
});

test('repeat records do not duplicate the key', async () => {
  await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-1' });
  await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-2' });
  await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: 'TEST-1' });
  assert.deepEqual(readKvs(urlIndexKey('https://x.test/a')).keys, ['TEST-1', 'TEST-2']);
});

test('missing canvas or url still records the other side', async () => {
  const res = await recordPinInIndex({ canvasKey: '', url: 'https://x.test/a', issueKey: 'TEST-1' });
  assert.deepEqual(res, { urlIndexed: true, canvasIndexed: false });
});

test('missing issue key records nothing', async () => {
  const res = await recordPinInIndex({ canvasKey: 'c1', url: 'https://x.test/a', issueKey: '' });
  assert.deepEqual(res, { urlIndexed: false, canvasIndexed: false });
});

test('entries are capped, oldest first', async () => {
  seedKvs({ [urlIndexKey('https://x.test/a')]: { keys: Array.from({ length: MAX_KEYS_PER_ENTRY }, (_, i) => `K-${i}`), updatedAt: 0 } });
  await recordPinInIndex({ canvasKey: '', url: 'https://x.test/a', issueKey: 'K-NEW' });
  const keys = readKvs(urlIndexKey('https://x.test/a')).keys;
  assert.equal(keys.length, MAX_KEYS_PER_ENTRY);
  assert.equal(keys[keys.length - 1], 'K-NEW');
  assert.ok(!keys.includes('K-0'));
});

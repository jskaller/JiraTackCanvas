import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { kvs, kvsStats, resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { getBindingSecret } from './secrets.js';

/**
 * D102: secret calls are counted separately from record calls.
 *
 * Before this change the stub's `gets`/`sets` counted only `kvs.get`/`kvs.set`,
 * so a secret read looked like no KVS traffic at all. The two new counters make
 * secret work visible without moving the existing numbers — the call-budget and
 * config tests assert on `gets`/`sets` and must keep meaning what they meant.
 */

const EMPTY_STATS = {
  gets: 0,
  sets: 0,
  deletes: 0,
  secretGets: 0,
  secretSets: 0,
  queries: {},
};

beforeEach(() => {
  resetKvs();
});

test('a fresh stub reports every counter at zero', () => {
  assert.deepEqual(kvsStats(), EMPTY_STATS);
});

test('secret reads and writes do not move the record counters', async () => {
  await kvs.get('installationConfig');
  await kvs.set('installationConfig', { projects: {} });
  await kvs.delete('installationConfig');
  await kvs.getSecret('bindingSecret');
  await kvs.setSecret('bindingSecret', 'abc');

  const stats = kvsStats();
  assert.equal(stats.gets, 1, 'a secret read is not a record read');
  assert.equal(stats.sets, 1, 'a secret write is not a record write');
  assert.equal(stats.deletes, 1);
  assert.equal(stats.secretGets, 1);
  assert.equal(stats.secretSets, 1);
});

test('record reads and writes do not move the secret counters', async () => {
  await kvs.get('canvasRegistry');
  await kvs.set('canvasRegistry', { canvases: [] });

  const stats = kvsStats();
  assert.equal(stats.secretGets, 0);
  assert.equal(stats.secretSets, 0);
});

test('resetKvs zeroes the secret counters', async () => {
  await kvs.getSecret('bindingSecret');
  await kvs.setSecret('bindingSecret', 'abc');
  assert.equal(kvsStats().secretGets, 1);
  assert.equal(kvsStats().secretSets, 1);

  resetKvs();

  assert.deepEqual(kvsStats(), EMPTY_STATS);
  // The store is emptied too, not just the counters.
  assert.equal(await kvs.getSecret('bindingSecret'), undefined);
});

test('a refused conditional secret create still counts the attempt', async () => {
  // The counter increments before the keyPolicy check: it counts attempts, not
  // successes, which is what a call budget needs.
  await kvs.setSecret('bindingSecret', 'first', { keyPolicy: 'FAIL_IF_EXISTS' });
  await assert.rejects(
    () => kvs.setSecret('bindingSecret', 'second', { keyPolicy: 'FAIL_IF_EXISTS' }),
    /already exists/,
  );

  assert.equal(kvsStats().secretSets, 2);
});

// Placed last: lib/secrets.js caches its promise for the process lifetime, so
// this path can only be observed once per test file.
test('getBindingSecret uses the secret counters, not the record ones', async () => {
  const secret = await getBindingSecret();

  assert.equal(typeof secret, 'string');
  assert.equal(secret.length, 64);
  const stats = kvsStats();
  assert.equal(stats.secretGets, 1, 'the secret is read as a secret');
  assert.equal(stats.secretSets, 1, 'a missing secret is created with setSecret');
  assert.equal(stats.gets, 0, 'a secret is never read as a record');
  assert.equal(stats.sets, 0, 'a secret is never written as a record');
});

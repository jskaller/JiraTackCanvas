import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  MAX_PAIRINGS,
  parentRefOf,
} from './credentialsModel.js';
import { createPairingService } from './pairingService.js';
import { pairingIdFor } from './credentialsModel.js';

/**
 * RA-7: the cap count and the pairing insert are one critical section under
 * `pairing:<ref>`. Production passes the real `withLock`; the Map store here is
 * not a KVS adapter, so the lock is a tiny serialising stub with the same
 * `{ locked, value }` contract.
 */

function createStore() {
  const map = new Map();
  return {
    map,
    async get(key) {
      return map.has(key) ? JSON.parse(map.get(key)) : undefined;
    },
    async set(key, value, options) {
      if (options && options.keyPolicy === 'FAIL_IF_EXISTS' && map.has(key)) {
        const err = new Error('key exists');
        err.code = 'CONFLICT';
        throw err;
      }
      map.set(key, JSON.stringify(value));
    },
    async remove(key) {
      map.delete(key);
    },
    async query(prefix) {
      return [...map.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, value]) => JSON.parse(value));
    },
  };
}

function serialisingLock(keys = []) {
  let tail = Promise.resolve();
  return async (key, fn) => {
    keys.push(key);
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    const value = await run;
    return { locked: true, value };
  };
}

const invite = 'a'.repeat(64);
const inviteRecord = { expiresAt: Date.UTC(2026, 9, 31, 18, 0) };
const now = Date.UTC(2026, 9, 31, 12, 0);
const ref = parentRefOf(invite);

const installId = (i) => i.toString(16).padStart(32, '0');

beforeEach(() => {
  resetKvs();
});

test('two concurrent pairings at one below the cap create exactly one', async () => {
  const store = createStore();
  const lockKeys = [];
  const svc = createPairingService(store, { lock: serialisingLock(lockKeys) });

  for (let i = 0; i < MAX_PAIRINGS - 1; i += 1) {
    const seeded = await svc.recordPairing({
      inviteToken: invite,
      installId: installId(i),
      inviteRecord,
      now,
    });
    assert.equal(seeded.ok, true, JSON.stringify(seeded));
  }
  assert.equal(await svc.countPairingsForInvite(ref), MAX_PAIRINGS - 1);

  const [first, second] = await Promise.all([
    svc.recordPairing({ inviteToken: invite, installId: installId(100), inviteRecord, now }),
    svc.recordPairing({ inviteToken: invite, installId: installId(101), inviteRecord, now }),
  ]);

  const outcomes = [first, second];
  const created = outcomes.filter((outcome) => outcome.ok && outcome.isNew);
  const refused = outcomes.filter((outcome) => !outcome.ok);
  assert.equal(created.length, 1, `exactly one device may pair at the cap: ${JSON.stringify(outcomes)}`);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].code, 'PAIRING_LIMIT');
  assert.equal(await svc.countPairingsForInvite(ref), MAX_PAIRINGS, 'the cap was not exceeded');
  assert.ok(
    lockKeys.includes(`pairing:${ref}`),
    `the invite lock was used: ${JSON.stringify(lockKeys)}`,
  );
  assert.equal(store.map.has(`pairings:${created[0].pairingId}`), true, 'the winner pairing is stored');
});

test('a lock miss answers RATE_LIMITED and writes nothing', async () => {
  const store = createStore();
  const lock = async (key, fn) => ({ locked: false, value: null });
  const svc = createPairingService(store, { lock });

  const result = await svc.recordPairing({
    inviteToken: invite,
    installId: installId(1),
    inviteRecord,
    now,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'RATE_LIMITED');
  assert.equal(store.map.size, 0, 'no pairing or index row was written');
  assert.equal(await svc.countPairingsForInvite(ref), 0);
});

test('an index write failure still rolls the pairing back under an injected lock', async () => {
  const base = createStore();
  const originalSet = base.set.bind(base);
  const store = {
    ...base,
    async set(key, value, options) {
      if (String(key).startsWith('pairingIndex:')) {
        throw new Error('Injected index write failure.');
      }
      return originalSet(key, value, options);
    },
  };
  const svc = createPairingService(store, { lock: serialisingLock() });
  const install = installId(2);
  const pairingId = pairingIdFor(invite, install);

  const result = await svc.recordPairing({
    inviteToken: invite,
    installId: install,
    inviteRecord,
    now,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'INTERNAL');
  assert.equal(store.map.has(`pairings:${pairingId}`), false, 'the pairing was removed');
  assert.equal(await svc.countPairingsForInvite(ref), 0);
  assert.equal(store.map.has(`pairingIndex:${ref}:${pairingId}`), false);
});

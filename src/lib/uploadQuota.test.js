import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  kvs,
  kvsKeys,
  kvsStats,
  readKvs,
  resetKvs,
  seedKvs,
  setKvsFailure,
  setKvsGetFailure,
} from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { UPLOAD_QUOTA, consumeUploadStart } from './uploadQuota.js';

/**
 * D103: upload starts are counted in a fixed 60-second window, per identity
 * (`guestId || sub`). The installation is deliberately not in the key: Forge
 * storage is already installation-scoped, and the installation ARI contains
 * `/`, which is outside the KVS key class. Keying on `aud` made every read
 * throw, fail-open swallow it, and the throttle a silent no-op in production.
 *
 * Every assertion here uses an explicit `now`, so the window boundary is a value
 * the test chooses rather than a property of when it happened to run.
 */

const WINDOW_MS = UPLOAD_QUOTA.windowSeconds * 1000;
// 30 s into a bucket, so a rollover is a known 30 s away.
const NOW = (WINDOW_MS * 1000) + 30_000;
const BUCKET = Math.floor(NOW / WINDOW_MS);

// The real installation ARI, `/` and all: the exact shape that made the first
// version of the key illegal. Every claim set below carries it, so a regression
// that puts `aud` back into the key fails on the key assertions instead of
// quietly passing through the fail-open path.
const AUD = 'ari:cloud:ecosystem::installation/21f733d7-9647-4549-bd0c-a42ebdfd4f9d';

const KEY = `uploadQuota:acc-reviewer:${BUCKET}`;

function claims(overrides = {}) {
  return { sub: 'acc-reviewer', aud: AUD, guestId: null, ...overrides };
}

async function useUp(claimSet, now = NOW, times = UPLOAD_QUOTA.maxStarts) {
  for (let i = 0; i < times; i += 1) {
    const result = await consumeUploadStart(claimSet, now);
    assert.deepEqual(result, { ok: true }, `start ${i + 1} of ${times} was refused`);
  }
}

beforeEach(() => {
  resetKvs();
});

test('the first window of starts is allowed and the next one is refused', async () => {
  await useUp(claims());

  const refused = await consumeUploadStart(claims(), NOW);
  assert.equal(refused.ok, false);
  assert.ok(
    Number.isInteger(refused.retryAfterSec) && refused.retryAfterSec >= 1 && refused.retryAfterSec <= 60,
    `retryAfterSec out of range: ${refused.retryAfterSec}`,
  );
  // 30 s into a 60 s window: 30 s left. The wait is to the window end, never
  // longer than the window itself.
  assert.equal(refused.retryAfterSec, 30);
});

test('the counter is one key per identity per window, and holds a bare number', async () => {
  await consumeUploadStart(claims(), NOW);
  assert.deepEqual(kvsKeys(), [KEY]);
  assert.equal(readKvs(KEY), 1);

  // The count is a number the next read understands, not a JSON blob.
  await consumeUploadStart(claims(), NOW);
  assert.equal(readKvs(KEY), 2);
});

test('a real installation ARI is not in the key, so the throttle can count and fire', async () => {
  // The Critical: `aud` is the installation ARI and its `/` is outside the KVS
  // key class. With `aud` in the key the read threw, the fail-open path returned
  // `{ ok: true }`, and the quota never fired in production.
  const realClaims = {
    sub: 'acc-1',
    aud: 'ari:cloud:ecosystem::installation/21f733d7-9647-4549-bd0c-a42ebdfd4f9d',
    guestId: null,
  };

  assert.deepEqual(await consumeUploadStart(realClaims), { ok: true });

  const keys = kvsKeys();
  assert.equal(keys.length, 1, keys.join(','));
  assert.match(keys[0], /^uploadQuota:acc-1:\d+$/, keys[0]);
  assert.ok(!keys[0].includes('ari'), `the ARI is in the key: ${keys[0]}`);
  assert.ok(!keys[0].includes('/'), `the key has a slash: ${keys[0]}`);
  // The stub rejects an out-of-class key on get, set and delete with
  // INVALID_KEY (mirroring Forge), so this read proves the key the throttle
  // wrote is one the platform would accept. Fail-open would hide a throw here,
  // which is why the count is asserted as well.
  await assert.doesNotReject(kvs.get(keys[0]));
  assert.equal(readKvs(keys[0]), 1);

  // And the counter is live for this exact claim shape: a full window is
  // allowed and the next start is refused, which is only possible if every
  // read and write reached the store.
  await useUp(realClaims);
  assert.equal((await consumeUploadStart(realClaims, NOW)).ok, false);
});

test('the installation is not part of the key: `aud` never changes the counter', async () => {
  // The stub is one store, so per-installation separation cannot be observed
  // here — Forge scopes storage per installation, which is why the ARI does not
  // belong in the key at all. What is asserted is that `aud` plays no part in
  // it: two claims differing only by `aud` are the same counter.
  await useUp(claims({ aud: AUD }));

  assert.equal((await consumeUploadStart(claims({ aud: 'ari:cloud:ecosystem::installation/other-installation' }), NOW)).ok, false);
  assert.deepEqual(kvsKeys(), [KEY]);
});

test('a guest spends their own guestId quota, not the sponsor sub', async () => {
  // Two guests on the same invitation share `sub` (the sponsor) and differ only
  // by `guestId`; the sponsor's own token has neither.
  const guestOne = claims({ sub: 'acc-sponsor', guestId: 'guest-one' });
  const guestTwo = claims({ sub: 'acc-sponsor', guestId: 'guest-two' });

  await useUp(guestOne);

  const refused = await consumeUploadStart(guestOne, NOW);
  assert.equal(refused.ok, false);
  assert.equal(refused.retryAfterSec, 30);

  // A second guest on the same invitation, and the sponsor's own session, both
  // still have a full window: keying on `sub` alone would have spent it.
  assert.equal((await consumeUploadStart(guestTwo, NOW)).ok, true);
  assert.equal((await consumeUploadStart(claims({ sub: 'acc-sponsor' }), NOW)).ok, true);

  const keys = kvsKeys();
  assert.ok(keys.includes(`uploadQuota:guest-one:${BUCKET}`), keys.join(','));
  assert.ok(keys.includes(`uploadQuota:guest-two:${BUCKET}`), keys.join(','));
  assert.ok(keys.includes(`uploadQuota:acc-sponsor:${BUCKET}`), keys.join(','));
  assert.equal(readKvs(`uploadQuota:acc-sponsor:${BUCKET}`), 1);
});

test('an identity with characters outside the key class is scrubbed, not dropped', async () => {
  // Scrubbing is what keeps a future identity format from silently disabling
  // the throttle the way the ARI did.
  const odd = claims({ sub: 'acc-sponsor', guestId: 'guest one/x@y' });

  await useUp(odd);

  const keys = kvsKeys();
  assert.deepEqual(keys, [`uploadQuota:guest_one_x_y:${BUCKET}`], keys.join(','));
  await assert.doesNotReject(kvs.get(keys[0]));
  assert.equal((await consumeUploadStart(odd, NOW)).ok, false, 'the scrubbed identity lost its count');
});

test('a claim set with no identity falls back to a legal key', async () => {
  await consumeUploadStart({}, NOW);
  const keys = kvsKeys();

  assert.deepEqual(keys, [`uploadQuota:unknown:${BUCKET}`], keys.join(','));
  await assert.doesNotReject(kvs.get(keys[0]));
  assert.equal(readKvs(keys[0]), 1);
});

test('the window rolls over: the next bucket is full again', async () => {
  await useUp(claims());
  assert.equal((await consumeUploadStart(claims(), NOW)).ok, false);

  // One millisecond into the following window is a fresh counter.
  const nextBucketNow = (BUCKET + 1) * WINDOW_MS + 1;
  assert.equal((await consumeUploadStart(claims(), nextBucketNow)).ok, true);
  assert.equal(readKvs(`uploadQuota:acc-reviewer:${BUCKET + 1}`), 1);
  // The old key is left to its TTL rather than rewritten.
  assert.equal(readKvs(KEY), UPLOAD_QUOTA.maxStarts);

  await useUp(claims(), nextBucketNow, UPLOAD_QUOTA.maxStarts - 1);
  const refused = await consumeUploadStart(claims(), nextBucketNow);
  assert.equal(refused.ok, false);
  // A wait is always at least a second and never past the end of the window.
  assert.equal(refused.retryAfterSec, 60);
});

test('a KVS read failure fails open: the upload is allowed, uncounted', async () => {
  setKvsGetFailure(['uploadQuota:']);

  const result = await consumeUploadStart(claims(), NOW);
  assert.deepEqual(result, { ok: true });
  // Fail-open returns before the write: nothing is stored and nothing throws.
  assert.deepEqual(kvsKeys(), []);
});

test('a KVS write failure is swallowed: the upload is still allowed', async () => {
  setKvsFailure(['uploadQuota:']);

  const result = await consumeUploadStart(claims(), NOW);
  assert.deepEqual(result, { ok: true });
});

test('an unreadable counter does not block the reviewer', async () => {
  // A stored value that is not a number is treated as "no count yet" rather
  // than as NaN, which would silently never reach the cap.
  seedKvs({ [KEY]: 'garbage' });

  assert.equal((await consumeUploadStart(claims(), NOW)).ok, true);
  assert.equal(readKvs(KEY), 1);
});

test('the advertised wait never drops below one second', async () => {
  // One millisecond before the window ends: the real wait is 0.001 s, which is
  // useless copy and a zero in Retry-After, so it is clamped.
  const lastMillisecond = (BUCKET + 1) * WINDOW_MS - 1;
  seedKvs({ [KEY]: UPLOAD_QUOTA.maxStarts });

  const refused = await consumeUploadStart(claims(), lastMillisecond);
  assert.equal(refused.ok, false);
  assert.equal(refused.retryAfterSec, 1);
});

test('a stored count at the cap is refused without an extra write', async () => {
  seedKvs({ [KEY]: UPLOAD_QUOTA.maxStarts });
  const setsBefore = kvsStats().sets;

  const refused = await consumeUploadStart(claims(), NOW);
  assert.equal(refused.ok, false);
  assert.equal(readKvs(KEY), UPLOAD_QUOTA.maxStarts);
  assert.equal(kvsStats().sets, setsBefore, 'a refused start still wrote the counter');
});

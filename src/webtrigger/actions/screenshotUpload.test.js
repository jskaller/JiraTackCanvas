import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  beginGetConcurrencyProbe,
  kvs,
  kvsKeys,
  kvsStats,
  peakGetsInFlight,
  readKvs,
  resetKvs,
  seedKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { handler } from '../api.js';
import { generateSessionJwt } from '../../lib/tokens.js';
import { UPLOAD_QUOTA, consumeUploadStart } from '../../lib/uploadQuota.js';
import { UPLOAD_CHUNK_SIZE as CHUNK_SIZE, UPLOAD_MAX_CHUNKS as MAX_CHUNKS, MAX_UPLOAD_BASE64_CHARS } from '../../../src/shared/attachmentLimits.js';
import {
  beginScreenshotUpload,
  deleteScreenshotUpload,
  readScreenshotUpload,
  uploadScreenshotChunk,
} from './screenshotUpload.js';

const ME = { sub: 'acc-1', scope: 'create', permittedProjects: '*' };
const OTHER = { sub: 'acc-2', scope: 'create', permittedProjects: '*' };

// A minimal valid start, used where the payload itself is not what is tested.
const UPLOAD_BODY = { mimeType: 'image/png', filename: 'shot.png', size: 10 };

beforeEach(() => {
  resetKvs();
  resetApi();
});

async function startUpload(overrides = {}) {
  const result = await beginScreenshotUpload({
    mimeType: 'image/png',
    filename: 'shot.png',
    size: 10,
    ...overrides,
  }, ME);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

/**
 * Spends the window and returns the refusal. The window is fixed in wall-clock
 * time, so the bucket is read back from the production path rather than
 * recomputed, and the count is seeded one below the cap instead of looping 60
 * times against a live clock (a loop that straddles a boundary over-counts). A
 * start that still lands in a fresh window re-seeds and retries.
 */
async function fillUploadWindow(claims = ME) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const key = await seedOneBelowCap(claims);

    const lastAllowed = await beginScreenshotUpload(UPLOAD_BODY, claims);
    if (!lastAllowed.ok) continue; // the seed hit a bucket that has rolled

    const storedBefore = kvsKeys().filter((stored) => stored.startsWith('screenshot:'));
    const refused = await beginScreenshotUpload(UPLOAD_BODY, claims);
    if (refused.ok) continue; // the boundary moved between the two calls

    return {
      key,
      refused,
      allowed: 1,
      storedBefore,
      storedAfter: kvsKeys().filter((stored) => stored.startsWith('screenshot:')),
    };
  }
  assert.fail('the upload quota never refused a start');
}

/**
 * The quota key for the window `claims` is about to be counted in, identified by
 * asking the production path (once) rather than by re-implementing its format:
 * only the counter the call touched changes value. Robust to a leftover key from
 * the previous window, and a key-legality probe — an out-of-class key writes
 * nothing, so no counter changes and this helper fails loudly.
 */
async function quotaKeyFor(claims) {
  const quotaKeys = () => kvsKeys().filter((key) => key.startsWith('uploadQuota:'));
  const before = new Map(quotaKeys().map((key) => [key, Number(readKvs(key)) || 0]));

  const result = await consumeUploadStart(claims);
  assert.deepEqual(result, { ok: true }, JSON.stringify(result));

  const counted = quotaKeys().filter((key) => Number(readKvs(key)) === (before.get(key) || 0) + 1);
  assert.equal(counted.length, 1, `could not identify the counter key: ${quotaKeys().join(',')}`);
  return counted[0];
}

async function seedOneBelowCap(claims) {
  const key = await quotaKeyFor(claims);
  seedKvs({ [key]: UPLOAD_QUOTA.maxStarts - 1 });
  return key;
}

function chunkData(index) {
  return `CHUNK-${index}-`;
}

test('a screenshot upload is chunked, owner-scoped and assembled back', async () => {
  const { uploadId, chunkSize } = await startUpload({ size: 'iVBORw0KGgo='.length });
  assert.match(uploadId, /^[a-f0-9]{32}$/);
  assert.equal(chunkSize, CHUNK_SIZE);

  const uploaded = await uploadScreenshotChunk({ uploadId, index: 0, data: 'iVBORw0KGgo=' }, ME);
  assert.equal(uploaded.ok, true);

  const read = await readScreenshotUpload(uploadId, ME);
  assert.equal(read.ok, true);
  assert.equal(read.dataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(read.filename, 'shot.png');
  assert.equal(read.chunkCount, 1);
});

test('another account cannot see or append to an upload', async () => {
  const { uploadId } = await startUpload();

  const read = await readScreenshotUpload(uploadId, OTHER);
  assert.equal(read.ok, false);
  assert.equal(read.error.error.code, 'VALIDATION_ERROR');

  const append = await uploadScreenshotChunk({ uploadId, index: 0, data: 'AAAA' }, OTHER);
  assert.equal(append.ok, false);
  assert.equal(append.error.code, 'NOT_FOUND');
});

test('S2-07: two guests of one sponsor cannot read or append each other’s uploads', async () => {
  const sponsor = { sub: 'acc-sponsor', scope: 'guest_create', permittedProjects: '*' };
  const guestOne = { ...sponsor, guestId: 'guest-one' };
  const guestTwo = { ...sponsor, guestId: 'guest-two' };

  const started = await beginScreenshotUpload(UPLOAD_BODY, guestOne);
  assert.equal(started.ok, true, JSON.stringify(started));
  const { uploadId } = started.data;
  assert.equal((await uploadScreenshotChunk({ uploadId, index: 0, data: 'AAAA' }, guestOne)).ok, true);

  const stolenRead = await readScreenshotUpload(uploadId, guestTwo);
  assert.equal(stolenRead.ok, false);
  const stolenAppend = await uploadScreenshotChunk({ uploadId, index: 1, data: 'BBBB' }, guestTwo);
  assert.equal(stolenAppend.ok, false);
  assert.equal(stolenAppend.error.code, 'NOT_FOUND');

  const ownRead = await readScreenshotUpload(uploadId, guestOne);
  assert.equal(ownRead.ok, true);
});

test('a chunk outside the declared range is refused', async () => {
  const { uploadId } = await startUpload();

  const tooFar = await uploadScreenshotChunk({ uploadId, index: 3, data: 'AAAA' }, ME);
  assert.equal(tooFar.ok, false);
  assert.equal(tooFar.error.code, 'BAD_REQUEST');

  const tooBig = await uploadScreenshotChunk({ uploadId, index: 0, data: 'A'.repeat(CHUNK_SIZE + 1) }, ME);
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.error.code, 'VALIDATION_ERROR');

  const empty = await uploadScreenshotChunk({ uploadId, index: 0, data: '' }, ME);
  assert.equal(empty.ok, false);
});

test('a missing chunk reads as incomplete, not as a short file', async () => {
  const { uploadId } = await startUpload({ size: CHUNK_SIZE + 10 });
  await uploadScreenshotChunk({ uploadId, index: 0, data: 'A'.repeat(CHUNK_SIZE) }, ME);

  const read = await readScreenshotUpload(uploadId, ME);
  assert.equal(read.ok, false);
  assert.equal(read.error.error.code, 'VALIDATION_ERROR');
  assert.match(read.error.error.message, /incomplete/i);
});

test('upload metadata is validated before anything is stored', async () => {
  const badMime = await beginScreenshotUpload({ mimeType: 'not a mime', filename: 'x', size: 10 }, ME);
  assert.equal(badMime.error.code, 'VALIDATION_ERROR');

  const noSize = await beginScreenshotUpload({ mimeType: 'image/png', filename: 'x', size: 0 }, ME);
  assert.equal(noSize.error.code, 'VALIDATION_ERROR');

  const tooLarge = await beginScreenshotUpload({
    mimeType: 'image/png',
    filename: 'x',
    size: CHUNK_SIZE * MAX_CHUNKS + 1,
  }, ME);
  assert.equal(tooLarge.error.code, 'VALIDATION_ERROR');
});

test('RC-5: the product base64 ceiling refuses a manifest one character over', async () => {
  const over = await beginScreenshotUpload({
    mimeType: 'image/png',
    filename: 'shot.png',
    size: MAX_UPLOAD_BASE64_CHARS + 1,
  }, ME);

  assert.equal(over.ok, false, JSON.stringify(over));
  assert.equal(over.error.code, 'VALIDATION_ERROR', 'the 10 MiB product limit applies before the transport ceiling');
});

test('RC-5: a chunk that exceeds the declared manifest size is refused', async () => {
  const { uploadId } = await startUpload({ size: 10 });

  const over = await uploadScreenshotChunk({ uploadId, index: 0, data: 'A'.repeat(11) }, ME);

  assert.equal(over.ok, false, JSON.stringify(over));
  assert.equal(over.error.code, 'VALIDATION_ERROR');
  assert.match(over.error.message, /declared upload size/);
  assert.deepEqual(
    kvsKeys().filter((key) => key.startsWith(`screenshot:${uploadId}:`)),
    [],
    'the over-long chunk was not stored',
  );
});

test('a hostile filename is sanitised, not trusted', async () => {
  const { uploadId } = await startUpload({ filename: '../../etc/passwd?.png' });
  await uploadScreenshotChunk({ uploadId, index: 0, data: 'AAAA' }, ME);
  const read = await readScreenshotUpload(uploadId, ME);

  assert.equal(read.ok, true);
  // Separators, quotes and control characters are the header-injection and
  // traversal risks; `..` without a separator is just dots in a name.
  assert.ok(!/[\\/]/.test(read.filename), `filename kept a separator: ${read.filename}`);
  assert.ok(!/["'\r\n\0]/.test(read.filename), `filename kept a header character: ${read.filename}`);
  assert.match(read.filename, /\.png$/);
});

test('deleting an upload removes the manifest and every chunk', async () => {
  const { uploadId } = await startUpload({ size: CHUNK_SIZE + 10 });
  await uploadScreenshotChunk({ uploadId, index: 0, data: 'A'.repeat(CHUNK_SIZE) }, ME);
  await uploadScreenshotChunk({ uploadId, index: 1, data: 'BBBB' }, ME);

  assert.ok(kvsKeys().some((key) => key.startsWith(`screenshot:${uploadId}`)));
  await deleteScreenshotUpload(uploadId, 2);

  assert.equal(kvsKeys().some((key) => key.startsWith(`screenshot:${uploadId}`)), false);
  assert.equal(readKvs(`screenshot:${uploadId}`), undefined);
});

// D103: the quota key is the only key on this path that is computed rather than
// derived from a hex id, and its first version embedded the installation ARI,
// whose `/` is outside the KVS key class. Every read then failed, the throttle
// failed open, and it could never fire in production. The stub enforces the same
// key class as Forge on get, set and delete, so an end-to-end flow completing is
// the assertion.
test('every key the upload path writes is a legal KVS key', async () => {
  const { uploadId } = await startUpload({ size: CHUNK_SIZE + 10 });
  assert.equal((await uploadScreenshotChunk({ uploadId, index: 0, data: 'A'.repeat(CHUNK_SIZE) }, ME)).ok, true);
  assert.equal((await uploadScreenshotChunk({ uploadId, index: 1, data: 'BBBB' }, ME)).ok, true);

  const assembled = await readScreenshotUpload(uploadId, ME);
  assert.equal(assembled.ok, true, JSON.stringify(assembled));
  await deleteScreenshotUpload(uploadId, 2);

  const keys = kvsKeys();
  const quotaKeys = keys.filter((key) => key.startsWith('uploadQuota:'));
  assert.equal(quotaKeys.length, 1, keys.join(','));
  assert.match(quotaKeys[0], /^uploadQuota:acc-1:\d+$/, quotaKeys[0]);

  for (const key of keys) {
    assert.match(key, /^[a-zA-Z0-9:._\s#-]+$/, `illegal KVS key: ${key}`);
    assert.ok(!key.includes('/'), `key kept a slash: ${key}`);
    // `kvs.get` runs the stub's guard (INVALID_KEY), not just the regex above.
    await assert.doesNotReject(kvs.get(key));
  }
  // The delete removed the manifest and both chunks.
  assert.deepEqual(keys.filter((key) => key.startsWith('screenshot:')), []);
});

// D103: a start writes a manifest that can then take ~14 MB of chunks, so an
// unthrottled loop is unbounded storage pressure from one token.
test('upload starts are throttled, and the refusal writes no manifest', async () => {
  const { key, refused, allowed, storedBefore, storedAfter } = await fillUploadWindow();

  // One start filled a window seeded one below the cap. The 60-start allowance
  // itself is asserted deterministically, with no wall clock, in
  // uploadQuota.test.js; here the subject is the rejection path.
  assert.equal(allowed, 1, 'the last start under the cap was refused');
  assert.equal(readKvs(key), UPLOAD_QUOTA.maxStarts, 'the count did not reach the cap');
  assert.equal(refused.error.code, 'RATE_LIMITED');
  assert.ok(
    Number.isInteger(refused.error.details.retryAfterSec)
      && refused.error.details.retryAfterSec >= 1
      && refused.error.details.retryAfterSec <= 60,
    `retryAfterSec out of range: ${refused.error.details.retryAfterSec}`,
  );
  assert.match(refused.error.message, /^Too many uploads\. Wait about \d+ second(s)?, then try again\.$/);
  // The throttle is checked before the manifest is written: a refused call must
  // not leave a row behind (that is the leak the quota exists to bound).
  assert.deepEqual(storedAfter, storedBefore, 'a refused start wrote a manifest');
});

test('validation runs before the quota, so a malformed call at the cap is a validation error', async () => {
  const { refused } = await fillUploadWindow();
  assert.equal(refused.error.code, 'RATE_LIMITED');

  const quotaKeysBefore = kvsKeys().filter((key) => key.startsWith('uploadQuota:'));

  const badMime = await beginScreenshotUpload({ mimeType: 'not a mime', filename: 'x', size: 10 }, ME);
  assert.equal(badMime.error.code, 'VALIDATION_ERROR');
  const noSize = await beginScreenshotUpload({ mimeType: 'image/png', filename: 'x', size: 0 }, ME);
  assert.equal(noSize.error.code, 'VALIDATION_ERROR');

  // A rejected request neither spends quota nor resets the window, so the next
  // well-formed call is still refused.
  assert.deepEqual(kvsKeys().filter((key) => key.startsWith('uploadQuota:')), quotaKeysBefore);
  const stillRefused = await beginScreenshotUpload({ mimeType: 'image/png', filename: 'x', size: 10 }, ME);
  assert.equal(stillRefused.error.code, 'RATE_LIMITED');
});

test('the throttle follows guestId, so one guest does not spend the sponsor or another guest', async () => {
  const sponsor = { sub: 'acc-sponsor', scope: 'guest_create', permittedProjects: '*' };
  const guestOne = { ...sponsor, guestId: 'guest-one' };
  const guestTwo = { ...sponsor, guestId: 'guest-two' };

  await fillUploadWindow(guestOne);
  // guestOne is now refused; the other two identities are untouched.
  assert.equal((await beginScreenshotUpload({ mimeType: 'image/png', filename: 'x', size: 10 }, guestOne)).error.code, 'RATE_LIMITED');
  assert.equal((await beginScreenshotUpload({ mimeType: 'image/png', filename: 'x', size: 10 }, guestTwo)).ok, true);
  assert.equal((await beginScreenshotUpload({ mimeType: 'image/png', filename: 'x', size: 10 }, sponsor)).ok, true);
});

// D103: assembly is one batch of reads, not one round trip per chunk.
test('many chunks are read once each and joined in index order', async () => {
  const { uploadId } = await startUpload({ size: CHUNK_SIZE * 2 + 10 });
  for (const index of [0, 1, 2]) {
    const uploaded = await uploadScreenshotChunk({ uploadId, index, data: chunkData(index) }, ME);
    assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
  }

  const getsBefore = kvsStats().gets;
  const read = await readScreenshotUpload(uploadId, ME);
  const getsAfter = kvsStats().gets;

  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.dataUrl, `data:image/png;base64,${chunkData(0)}${chunkData(1)}${chunkData(2)}`);
  assert.equal(read.chunkCount, 3);
  // One manifest read plus exactly one read per chunk: no chunk is read twice
  // and none is skipped.
  assert.equal(getsAfter - getsBefore, 4);
});

test('chunk reads are issued together rather than one round trip at a time', async () => {
  const { uploadId } = await startUpload({ size: CHUNK_SIZE * 2 + 10 });
  for (const index of [0, 1, 2]) {
    await uploadScreenshotChunk({ uploadId, index, data: chunkData(index) }, ME);
  }

  // A synchronous in-memory store settles before the next call is made, so the
  // probe makes each read yield once; only a caller that issues them together
  // has more than one in flight.
  beginGetConcurrencyProbe();
  const read = await readScreenshotUpload(uploadId, ME);

  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(peakGetsInFlight(), 3, `peak concurrent reads: ${peakGetsInFlight()}`);
});

test('a hole anywhere in a multi-chunk upload is reported incomplete', async () => {
  const { uploadId } = await startUpload({ size: CHUNK_SIZE * 2 + 10 });
  await uploadScreenshotChunk({ uploadId, index: 0, data: chunkData(0) }, ME);
  await uploadScreenshotChunk({ uploadId, index: 2, data: chunkData(2) }, ME);

  const read = await readScreenshotUpload(uploadId, ME);
  assert.equal(read.ok, false);
  assert.equal(read.error.error.code, 'VALIDATION_ERROR');
  assert.match(read.error.error.message, /incomplete/i);
  // Never a short data URL: a partial image would be accepted as a screenshot.
  assert.equal(read.dataUrl, undefined);
});

test('an empty or non-string chunk is incomplete, not concatenated away', async () => {
  const { uploadId } = await startUpload({ size: CHUNK_SIZE * 2 + 10 });
  await uploadScreenshotChunk({ uploadId, index: 0, data: chunkData(0) }, ME);
  await uploadScreenshotChunk({ uploadId, index: 2, data: chunkData(2) }, ME);
  // uploadScreenshotChunk refuses empty data, so the hole is seeded directly.
  seedKvs({ [`screenshot:${uploadId}:001`]: '' });

  const emptyMiddle = await readScreenshotUpload(uploadId, ME);
  assert.equal(emptyMiddle.ok, false);
  assert.equal(emptyMiddle.error.error.code, 'VALIDATION_ERROR');
  assert.match(emptyMiddle.error.error.message, /incomplete/i);
  // L-4: the unreadable upload is dropped at once, not left to the TTL.
  assert.equal(readKvs(`screenshot:${uploadId}`), undefined, 'the failed read cleans up');

  const second = await startUpload({ size: CHUNK_SIZE * 2 + 10 });
  await uploadScreenshotChunk({ uploadId: second.uploadId, index: 0, data: chunkData(0) }, ME);
  await uploadScreenshotChunk({ uploadId: second.uploadId, index: 2, data: chunkData(2) }, ME);
  seedKvs({ [`screenshot:${second.uploadId}:001`]: 42 });
  const wrongType = await readScreenshotUpload(second.uploadId, ME);
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.error.error.code, 'VALIDATION_ERROR');
  assert.match(wrongType.error.error.message, /incomplete/i);
});

test('a single-chunk upload still assembles through the batched read', async () => {
  const { uploadId } = await startUpload({ size: 'iVBORw0KGgo='.length });
  await uploadScreenshotChunk({ uploadId, index: 0, data: 'iVBORw0KGgo=' }, ME);

  const getsBefore = kvsStats().gets;
  const read = await readScreenshotUpload(uploadId, ME);
  assert.equal(read.ok, true);
  assert.equal(read.dataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(read.chunkCount, 1);
  assert.equal(kvsStats().gets - getsBefore, 2, 'manifest plus the one chunk');
});

// The throttle's contract is what the browser sees: HTTP 429 with the wait, so
// the client can say "wait N seconds" instead of showing a generic failure.
test('a throttled start reaches the client as 429 with the wait in details', async () => {
  const AUD = 'ari:cloud:ecosystem::installation/stub-installation';
  const now = Math.floor(Date.now() / 1000);
  const token = await generateSessionJwt({
    iss: 'jiratack',
    sub: 'acc-http',
    aud: AUD,
    scope: 'create',
    isAdmin: false,
    permittedProjects: '*',
    iat: now,
    exp: now + 3600,
  });
  const request = {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    context: { installContext: AUD },
    body: JSON.stringify({
      action: 'beginScreenshotUpload',
      payload: { mimeType: 'image/png', filename: 'shot.png', size: 10 },
    }),
  };

  let refused = null;
  // Seed the window one below the cap rather than making ~60 requests against a
  // live clock; a request that lands in a fresh window re-seeds and retries.
  for (let attempt = 0; attempt < 3 && !refused; attempt += 1) {
    await seedOneBelowCap({ sub: 'acc-http' });
    const accepted = await handler(request, {});
    if (accepted.statusCode !== 200) {
      assert.fail(`a start under the cap was refused: ${accepted.statusCode} ${accepted.body}`);
    }
    const response = await handler(request, {});
    if (response.statusCode !== 200) refused = response;
  }

  assert.ok(refused, 'the dispatcher never refused a start');
  assert.equal(refused.statusCode, 429);
  const parsed = JSON.parse(refused.body);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'RATE_LIMITED');
  assert.ok(
    Number.isInteger(parsed.error.details.retryAfterSec)
      && parsed.error.details.retryAfterSec >= 1
      && parsed.error.details.retryAfterSec <= 60,
    `retryAfterSec out of range: ${parsed.error.details.retryAfterSec}`,
  );
  assert.match(parsed.error.message, /Too many uploads/);
});

test('a full-size upload assembles every chunk through the batched read', async () => {
  // The product ceiling (10 MiB, RC-5) is what bounds a full upload now; the
  // batch must handle every chunk it implies and preserve order.
  const size = MAX_UPLOAD_BASE64_CHARS;
  const fullChunks = Math.ceil(size / CHUNK_SIZE);
  assert.ok(fullChunks <= MAX_CHUNKS);
  const { uploadId } = await startUpload({ size });
  for (let index = 0; index < fullChunks; index += 1) {
    const data = index === fullChunks - 1
      ? 'x'.repeat(size - (fullChunks - 1) * CHUNK_SIZE)
      : `c${index}-`;
    const uploaded = await uploadScreenshotChunk({ uploadId, index, data }, ME);
    assert.equal(uploaded.ok, true, `chunk ${index}: ${JSON.stringify(uploaded)}`);
  }

  const read = await readScreenshotUpload(uploadId, ME);
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.chunkCount, fullChunks);
  const expected = Array.from({ length: fullChunks - 1 }, (_, i) => `c${i}-`).join('')
    + 'x'.repeat(size - (fullChunks - 1) * CHUNK_SIZE);
  assert.equal(read.dataUrl, `data:image/png;base64,${expected}`);
});

// L-4: an incomplete upload used to leave its manifest and chunks until the
// 15-minute TTL. Every key for the upload must be gone immediately.
test('an incomplete read drops the manifest and every chunk key at once (L-4)', async () => {
  const { uploadId } = await startUpload({ size: CHUNK_SIZE * 2 + 10 });
  await uploadScreenshotChunk({ uploadId, index: 0, data: chunkData(0) }, ME);
  await uploadScreenshotChunk({ uploadId, index: 2, data: chunkData(2) }, ME);
  // Index 1 was never uploaded; the stored chunks are 0 and 2.
  assert.ok(kvsKeys().some((key) => key.startsWith(`screenshot:${uploadId}`)));

  const read = await readScreenshotUpload(uploadId, ME);

  assert.equal(read.ok, false);
  assert.match(read.error.error.message, /incomplete/i);
  assert.deepEqual(
    kvsKeys().filter((key) => key.startsWith(`screenshot:${uploadId}`)),
    [],
    'the remaining chunks are deleted too',
  );
  assert.deepEqual(
    kvsKeys().filter((key) => key.startsWith('screenshot:')),
    [],
    'no orphaned screenshot keys remain',
  );
  assert.equal(readKvs(`screenshot:${uploadId}`), undefined, 'the manifest is deleted');
});

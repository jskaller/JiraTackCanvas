import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  kvs,
  kvsKeys,
  kvsStats,
  readKvs,
  readKvsTtl,
  resetKvs,
  seedKvs,
  setKvsFailure,
  setKvsGetFailure,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  jsonResponse,
  onPath,
  resetApi,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import {
  clearCanvasThumbnail,
  deleteCanvasRecord,
  ensureCanvasRecord,
  setCanvasThumbnail,
} from '../../lib/canvasRegistry.js';
// Namespace import as well, because `ensurePreviewCache` did not exist before
// D110: a named import would make this whole file fail to load at HEAD, hiding
// the per-test scan deltas the RED run is meant to show.
import * as canvasRegistry from '../../lib/canvasRegistry.js';
import { dashboardAggregate } from './dashboard.js';
import { ADMIN_CONTEXT, THUMBNAIL } from '../../../scripts/test-support/fixtures.mjs';

/**
 * M-15 / D110 regression: the dashboard's preview map used to be invalidated by
 * a global `canvasPreviewStamp`, so **any** thumbnail write made the next view
 * rebuild the map by calling `loadCanvasRecords()` inline — the scan the review
 * finding cites. The map is now patched on write under `canvasPreviewCacheLock`,
 * so a capture is visible without reading a single record.
 *
 * The document is either `{ at, previews }` (served for one hour, checked on
 * read) or `{ rebuild: true }`, the marker a capture writes when it has no map
 * to patch. A marker makes the next read rebuild under the same lock, and
 * `ensurePreviewCache` refuses to overwrite a marker, so a capture can never be
 * stranded by a build that started before it — the (o) finding.
 *
 * The finding is (a): a warm read, a `setCanvasThumbnail`, then a read again must
 * show the new preview with a **zero** delta in `canvas:` queries. At HEAD the
 * second read found a stale stamp and scanned, so the delta is 1.
 *
 * Case map:
 *   a  finding — a capture costs no registry scan on the next view
 *   b  a clear patches the entry instead of invalidating the map
 *   c  a record delete removes the entry immediately
 *   d  no stamp key; the document is exactly `{ at, previews }` with a live `at`
 *   e  a patch with no map writes the marker; the first view rebuilds once
 *   f  cold path scans once, warm path scans zero
 *   g  ensurePreviewCache prefers a live map that appeared while computing
 *   h  the 120k size guard drops the map and the panel still renders (via a scan)
 *   h2 the practical limit: two 90k previews do not fit
 *   i  a write refused by the record lock patches nothing
 *   j  two concurrent patches keep both entries (no lost update)
 *   k  a capture during the first cold build is picked up by the retry
 *   l  a double lock miss leaves the marker; the next view rebuilds the new preview
 *   m  an aged / ageless / non-numeric map is ignored and rebuilt
 *   n  an unwritable store still deletes the map, logs, and the panel works
 *   o  closed (o) finding: the capture survives a busy install past 60 minutes
 *   p  warm view: a marker is rebuilt once, the capture is served, marker gone
 *   q  ensurePreviewCache refuses to overwrite a marker
 *   r  the retry is bounded: a capture on every attempt leaves the marker, no loop
 *   s  W1: same-canvas captures converge on the record, not patch arrival order
 *   t  W2: a stalled holder cannot restore a map without the capture
 *   u  W1 residual closed: an unreadable record writes the marker, not a no-op
 *   v  the converse: a deleted record clears the entry and writes no marker
 *   w  a refused recovery delete falls through to the marker, does not throw
 *   x  capacity succeeds quietly; a genuine failure logs with the canvas key
 */

const CACHE_KEY = 'canvasPreviewCache';
const CACHE_LOCK = 'canvasPreviewCacheLock';
const STAMP_KEY = 'canvasPreviewStamp';
const OTHER_THUMBNAIL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQAB';
// A live lease record, not a bare string: strings are stale by definition now (W2).
const FOREIGN = { token: 'foreign-token', expiresAt: Date.now() + 60_000 };
/** PREVIEW_CACHE_TTL_MINUTES in canvasRegistry.js. */
const TTL_MS = 60 * 60 * 1000;

/** Registry scans issued so far (`loadCanvasRecords` pages the `canvas:` prefix). */
function scans() {
  return kvsStats().queries['canvas:'] || 0;
}

function cachedPreviews() {
  const cache = readKvs(CACHE_KEY);
  return cache ? cache.previews : null;
}

/** The rebuild marker, the map, or null — `loadPreviewCache`'s three shapes. */
function isMarker() {
  const cache = readKvs(CACHE_KEY);
  return Boolean(cache && cache.rebuild === true);
}

beforeEach(() => {
  resetKvs();
  resetApi();
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://stub.atlassian.net' }));
  // A record-only canvas is enough: an admin sees it without a ticket.
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, { issues: [], isLast: true }), { method: 'POST' });
});

async function seedCanvas(name = 'Preview canvas') {
  const { record } = await ensureCanvasRecord({ name });
  return record;
}

/** One cold dashboard read (no summary, no preview map existed). */
async function firstView() {
  const before = scans();
  const result = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(result.ok, true, JSON.stringify(result));
  return { result, delta: scans() - before };
}

test('M-15: a thumbnail written after a warm view appears without rescanning the records', async () => {
  const record = await seedCanvas();
  await firstView();
  const warm = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(warm.data.canvases[0].thumbnail, null);

  const before = scans();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  const after = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(after.data.canvases[0].thumbnail, THUMBNAIL, 'the capture is visible');
  assert.equal(cachedPreviews()[record.key], THUMBNAIL, 'the map was patched on write');
  const delta = scans() - before;
  assert.equal(delta, 0, `a capture made the next view scan the registry ${delta} time(s)`);
});

test('D110: clearing a preview patches the entry and does not rescan', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  // The cold build fills the map from the record, so the cache holds this
  // entry whichever model wrote it — the clear is what must remove it.
  const withPreview = await firstView();
  assert.equal(withPreview.result.data.canvases[0].thumbnail, THUMBNAIL);
  assert.equal(cachedPreviews()[record.key], THUMBNAIL);

  const before = scans();
  const cleared = await clearCanvasThumbnail(record.key);
  assert.ok(cleared, 'the record was written');
  assert.equal(cachedPreviews()[record.key], undefined, 'the cached entry is gone immediately');

  const after = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(after.data.canvases[0].thumbnail, null);
  const delta = scans() - before;
  assert.equal(delta, 0, `clearing a capture made the next view scan the registry ${delta} time(s)`);
});

test('D110: deleting a canvas removes its cached preview without a rescan', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  const withPreview = await firstView();
  assert.equal(withPreview.result.data.canvases[0].thumbnail, THUMBNAIL);
  assert.equal(cachedPreviews()[record.key], THUMBNAIL);

  const before = scans();
  await deleteCanvasRecord(record.key);
  assert.equal(cachedPreviews()[record.key], undefined, 'a deleted canvas keeps no cached preview');

  const after = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(after.data.canvases[0].thumbnail, null);
  const delta = scans() - before;
  assert.equal(delta, 0, `a delete made the next view scan the registry ${delta} time(s)`);
});

test('D110: no canvasPreviewStamp key is written and the map is `{ at, previews }` with a live age', async () => {
  const record = await seedCanvas();
  await firstView();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await clearCanvasThumbnail(record.key);
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await deleteCanvasRecord(record.key);

  assert.ok(
    !kvsKeys().includes(STAMP_KEY),
    `no ${STAMP_KEY} key may be written; keys: ${kvsKeys().join(', ')}`,
  );
  const cache = readKvs(CACHE_KEY);
  assert.ok(cache, 'the map document exists');
  assert.deepEqual(
    Object.keys(cache).sort(),
    ['at', 'previews'],
    'the document is `{ at, previews }` and nothing else',
  );
  assert.ok(Number.isFinite(cache.at), 'the document carries a numeric age');
  assert.ok(Date.now() - cache.at < TTL_MS, 'and the age is inside the served window');
  assert.deepEqual(
    readKvsTtl(CACHE_KEY),
    { value: 60, unit: 'MINUTES' },
    'stored for the dashboard summary hour (D95)',
  );
});

test('D110: a patch with no map writes the marker, and the first view rebuilds once', async () => {
  const record = await seedCanvas();
  assert.equal(readKvs(CACHE_KEY), undefined);

  const written = await setCanvasThumbnail(record.key, THUMBNAIL);
  assert.ok(written, 'the record was written');
  assert.deepEqual(
    readKvs(CACHE_KEY),
    { rebuild: true },
    'with nothing to patch the capture writes the marker, not a partial map',
  );

  // The cold view reads the records for the aggregate, finds the marker and
  // rebuilds: one extra read, and the capture is in the summary it returns.
  const { result, delta } = await firstView();
  assert.equal(delta, 2, `expected the aggregate read plus one rebuild, got ${delta} scans`);
  assert.equal(result.data.canvases[0].thumbnail, THUMBNAIL);
  assert.equal(isMarker(), false, 'the marker is gone');
  assert.deepEqual(cachedPreviews(), { [record.key]: THUMBNAIL }, 'and the map holds the capture');
  assert.ok(Number.isFinite(readKvs(CACHE_KEY).at), 'with a live age');
});

test('D110: a warm view rebuilds a marker once, serves the capture and clears it', async () => {
  const record = await seedCanvas();
  await firstView();

  // The map is gone (an oversize or failed patch deletes it) while the summary
  // stays warm: this is the case that used to make a capture a silent no-op.
  await kvs.delete(CACHE_KEY);
  await setCanvasThumbnail(record.key, THUMBNAIL);
  assert.equal(isMarker(), true, 'the capture marks the absence instead of dropping the change');

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(view.data.canvases[0].thumbnail, THUMBNAIL, 'the capture is served');
  const delta = scans() - before;
  assert.equal(delta, 1, `the warm rebuild costs one scan, got ${delta}`);
  assert.equal(isMarker(), false, 'the marker is gone');
  assert.deepEqual(cachedPreviews(), { [record.key]: THUMBNAIL }, 'and the map holds the capture');
});

test('M-15: the cold path scans once and the warm path scans zero', async () => {
  await seedCanvas();
  const cold = await firstView();
  assert.equal(cold.delta, 1, `the cold view scanned the registry ${cold.delta} time(s), expected 1`);

  const before = scans();
  const warm = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(warm.data.canvases[0].thumbnail, null);
  const delta = scans() - before;
  assert.equal(delta, 0, `the warm view scanned the registry ${delta} time(s)`);
});

test('D110: ensurePreviewCache keeps a live map that appeared while it was computing', async () => {
  const fresher = { 'canvas:existing': 'data:image/png;base64,EXISTING' };
  const seeded = { at: Date.now(), previews: fresher };
  seedKvs({ [CACHE_KEY]: seeded });

  const saved = await canvasRegistry.ensurePreviewCache({
    'canvas:computed': 'data:image/png;base64,COMPUTED',
  });

  assert.deepEqual(saved, { previews: fresher, rebuild: false }, 'the live map is what the caller renders');
  assert.deepEqual(readKvs(CACHE_KEY), seeded, 'the live map was not overwritten');
});

test('D110: ensurePreviewCache refuses to overwrite a marker and asks for a retry', async () => {
  seedKvs({ [CACHE_KEY]: { rebuild: true } });
  const computed = { 'canvas:computed': 'data:image/png;base64,COMPUTED' };

  const saved = await canvasRegistry.ensurePreviewCache(computed);

  assert.deepEqual(saved, { previews: computed, rebuild: true }, 'the caller is told a capture outran it');
  assert.deepEqual(readKvs(CACHE_KEY), { rebuild: true }, 'and the marker is left in place for the retry');
});

// --- RA-3: an unreadable preview map is not "no map" ---

test('RA-3: ensurePreviewCache does not overwrite a stored map when its read fails', async () => {
  const seeded = { at: Date.now(), previews: { 'canvas:existing': THUMBNAIL } };
  seedKvs({ [CACHE_KEY]: seeded });
  const computed = { 'canvas:computed': OTHER_THUMBNAIL };

  setKvsGetFailure([CACHE_KEY]);
  const saved = await canvasRegistry.ensurePreviewCache(computed);
  const loaded = await canvasRegistry.loadPreviewCache();

  assert.deepEqual(saved, { previews: computed, rebuild: false }, 'the caller serves its computed map');
  assert.deepEqual(loaded, { failed: true }, 'a failed read is reported as failed, not absent');
  assert.deepEqual(readKvs(CACHE_KEY), seeded, 'the stored map was not overwritten');
});

test('RD-1/RA-3: ensurePreviewCache degrades to its computed map when the lock write fails', async () => {
  setKvsFailure([CACHE_LOCK]);
  const computed = { 'canvas:computed': OTHER_THUMBNAIL };

  const saved = await canvasRegistry.ensurePreviewCache(computed);

  assert.deepEqual(saved, { previews: computed, rebuild: false }, 'a store lock failure does not throw');
});

test('RA-3: a capture with an unreadable preview map writes the rebuild marker', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await firstView();
  assert.equal(cachedPreviews()[record.key], THUMBNAIL, 'the map exists first');

  setKvsGetFailure([CACHE_KEY]);
  const written = await setCanvasThumbnail(record.key, OTHER_THUMBNAIL);

  assert.ok(written, 'the record write succeeded');
  assert.equal(readKvs(`canvas:${record.key}`).thumbnail, OTHER_THUMBNAIL);
  assert.deepEqual(readKvs(CACHE_KEY), { rebuild: true }, 'the unreadable map is marked for a rebuild');
});

test('RA-3: the dashboard rebuilds instead of serving when the preview map read fails', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await firstView();
  const cachedMap = readKvs(CACHE_KEY);
  assert.equal(cachedPreviews()[record.key], THUMBNAIL);

  setKvsGetFailure([CACHE_KEY]);
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(view.ok, true, JSON.stringify(view));
  assert.equal(view.data.canvases[0].thumbnail, THUMBNAIL, 'the preview is rebuilt from the records');
  assert.deepEqual(readKvs(CACHE_KEY), cachedMap, 'the failed read did not overwrite the stored map');
});

test('D110: an oversize patch drops the map, and the panel still renders from the records', async () => {
  const record = await seedCanvas();
  await firstView();
  assert.ok(readKvs(CACHE_KEY), 'a small map is cached');

  const oversize = `data:image/jpeg;base64,${'A'.repeat(130000)}`;
  const before = scans();
  await setCanvasThumbnail(record.key, oversize);
  assert.equal(
    readKvs(CACHE_KEY),
    undefined,
    'a map over 120k characters is deleted, not left holding the old entry',
  );

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(result.ok, true);
  assert.equal(result.data.canvases[0].thumbnail, oversize, 'the preview still renders');
  const delta = scans() - before;
  assert.equal(delta, 1, `with no map the panel paid ${delta} registry scan(s), expected 1`);
  assert.equal(readKvs(CACHE_KEY), undefined, 'still too large to store');
});

test('D110 limit: the map survives only while all previews fit 120k together (two 90k captures do not)', async () => {
  const first = await seedCanvas('First canvas');
  const second = await seedCanvas('Second canvas');
  await firstView();

  // THUMBNAIL_MAX_CHARS in bookmarklet/screenshot.js is 90,000 per preview, so
  // this is the realistic size a capture can reach — not a synthetic 130k.
  const big = `data:image/jpeg;base64,${'A'.repeat(89000)}`;
  await setCanvasThumbnail(first.key, big);
  assert.ok(readKvs(CACHE_KEY), 'one full-size preview still fits the document');
  assert.equal(cachedPreviews()[first.key], big, 'and is patched in');

  const before = scans();
  await setCanvasThumbnail(second.key, big);
  assert.equal(
    readKvs(CACHE_KEY),
    undefined,
    'a second full-size preview exceeds 120k and drops the whole map',
  );

  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  const thumbnails = Object.fromEntries(view.data.canvases.map((canvas) => [canvas.canvasKey, canvas.thumbnail]));
  assert.equal(thumbnails[first.key], big);
  assert.equal(thumbnails[second.key], big);
  const delta = scans() - before;
  assert.equal(delta, 1, `with the map gone every view rescans, which is the M-15 cost (${delta} scan)`);
});

test('D106/D110: a thumbnail write refused by the record lock patches nothing', async () => {
  const record = await seedCanvas();
  await firstView();
  const previewsBefore = readKvs(CACHE_KEY);

  seedKvs({ [`canvasRecord:${record.key}`]: FOREIGN });

  const written = await setCanvasThumbnail(record.key, THUMBNAIL);

  assert.equal(written, null, 'the write was refused');
  assert.deepEqual(readKvs(CACHE_KEY), previewsBefore, 'a refused write must not patch the map');
  assert.equal(readKvs(`canvas:${record.key}`).thumbnail, undefined, 'the record has no thumbnail');
  assert.deepEqual(readKvs(`canvasRecord:${record.key}`), FOREIGN, 'the holder still owns the lock');
});

test('D110: two concurrent patches keep both entries rather than losing one', async () => {
  const first = await seedCanvas('First canvas');
  const second = await seedCanvas('Second canvas');
  await firstView();
  assert.deepEqual(cachedPreviews(), {}, 'the cold view cached an empty map');

  await Promise.all([
    setCanvasThumbnail(first.key, THUMBNAIL),
    setCanvasThumbnail(second.key, OTHER_THUMBNAIL),
  ]);

  const previews = cachedPreviews();
  assert.equal(previews[first.key], THUMBNAIL, 'the first entry was not clobbered');
  assert.equal(previews[second.key], OTHER_THUMBNAIL, 'the second entry landed');
});

/**
 * The marker + retry protocol: the cold path reads the records at the start of
 * the request; a capture that lands before `ensurePreviewCache` finds no map and
 * writes the marker, so the build refuses to overwrite it and the dashboard
 * rebuilds once in the same request. The capture is in the response, not one
 * hour later.
 */
test('D110: a capture during the first cold build is picked up by the retry in the same response', async () => {
  const record = await seedCanvas();
  let patched = null;
  resetApi();
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://stub.atlassian.net' }));
  onPath('/rest/api/3/search/jql', async () => {
    // Between the record read at the start of computeAggregate and the
    // ensurePreviewCache write at its end.
    if (!patched) patched = await setCanvasThumbnail(record.key, THUMBNAIL);
    return jsonResponse(200, { issues: [], isLast: true });
  }, { method: 'POST' });

  const before = scans();
  const cold = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(cold.ok, true, JSON.stringify(cold));
  assert.ok(patched, 'the capture happened during the build');
  assert.equal(
    cold.data.canvases[0].thumbnail,
    THUMBNAIL,
    'the same response retried and served the capture',
  );
  const delta = scans() - before;
  assert.equal(delta, 2, `the aggregate read plus at most one retry, got ${delta} scans`);
  assert.equal(isMarker(), false, 'no marker is left behind');
  assert.deepEqual(cachedPreviews(), { [record.key]: THUMBNAIL }, 'and the map holds the capture');

  const after = scans();
  const later = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(later.data.canvases[0].thumbnail, THUMBNAIL);
  assert.equal(scans() - after, 0, 'the next view does not scan again');
});

/**
 * A double lock miss: the first wait (3 s) cannot patch and the recovery wait
 * (2 s) cannot delete the map under the lock either. The outcome must still be
 * safe: the marker asks for a rebuild (the map is not left claiming to be
 * complete), and the next view serves the record's current preview.
 */
test('D110: a double lock miss leaves the marker, and the next view serves the new preview', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  // Build the map from the record, so the entry exists under either model.
  const withPreview = await firstView();
  assert.equal(withPreview.result.data.canvases[0].thumbnail, THUMBNAIL);
  assert.equal(cachedPreviews()[record.key], THUMBNAIL);

  seedKvs({ [CACHE_LOCK]: FOREIGN });
  const written = await setCanvasThumbnail(record.key, OTHER_THUMBNAIL);

  assert.ok(written, 'the record write itself succeeded');
  assert.equal(readKvs(`canvas:${record.key}`).thumbnail, OTHER_THUMBNAIL, 'the record is current');
  assert.deepEqual(
    readKvs(CACHE_KEY),
    { rebuild: true },
    'the map could not be cleared under the lock, so it is replaced by the marker (no stale map survives)',
  );

  // The foreign holder releases the lock (its TTL would do the same in Forge).
  await kvs.delete(CACHE_LOCK);

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(view.data.canvases[0].thumbnail, OTHER_THUMBNAIL, 'the new preview is served');
  const delta = scans() - before;
  assert.equal(delta, 1, `the rebuild cost ${delta} scan(s), expected 1`);
  assert.equal(isMarker(), false, 'the marker is gone');
  assert.equal(cachedPreviews()[record.key], OTHER_THUMBNAIL, 'and the rebuilt map holds it');
  assert.ok(Number.isFinite(readKvs(CACHE_KEY).at), 'with a fresh age');
});

/**
 * W1: the record is the source of truth, not patch arrival order.
 *
 * Two captures of the same canvas: the second takes the record while the first
 * is still waiting for the preview lock, so the patches arrive in the opposite
 * order to the record writes. The older patch must no-op — the map ends on the
 * record's value. Before W1 it wrote its own (older) value, and since every
 * patch refreshes `at`, the hour bound never corrected it on a busy install.
 */
test('D110: two captures of one canvas converge on the record, not on patch arrival order', async () => {
  const record = await seedCanvas();
  await firstView();
  assert.deepEqual(cachedPreviews(), {}, 'a map to patch');

  // Stall the first preview-lock acquisition: the first capture's record write
  // has landed, but its patch has not taken the lock. The second capture then
  // takes the record and patches the map first.
  const realSet = kvs.set;
  let delayed = false;
  kvs.set = async (key, value, options) => {
    if (!delayed && key === CACHE_LOCK && options && options.keyPolicy === 'FAIL_IF_EXISTS') {
      delayed = true;
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
    return realSet(key, value, options);
  };
  try {
    const written = await Promise.all([
      setCanvasThumbnail(record.key, THUMBNAIL),
      setCanvasThumbnail(record.key, OTHER_THUMBNAIL),
    ]);
    assert.ok(written[0] && written[1], 'both record writes succeeded');
  } finally {
    kvs.set = realSet;
  }

  assert.equal(delayed, true, 'the first patch really was stalled');
  assert.equal(
    readKvs(`canvas:${record.key}`).thumbnail,
    OTHER_THUMBNAIL,
    'the record holds the second capture',
  );
  assert.equal(
    cachedPreviews()[record.key],
    OTHER_THUMBNAIL,
    'the map converged on the record, not on the older patch',
  );

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(view.data.canvases[0].thumbnail, OTHER_THUMBNAIL, 'and the panel shows the record');
  assert.equal(scans() - before, 0, 'with no rebuild');
});

/**
 * W2: the recovery delete runs under the preview lock.
 *
 * A writer that was stalled inside the critical section finishes late — after
 * the patch's first wait gave up — and writes the map it computed before the
 * capture. Because the recovery takes the lock, that stale map is deleted after
 * it appears; the next view rebuilds and serves the record. Before W2 the delete
 * happened outside the lock, before the stalled write, so the stale map survived.
 */
test('D110: a stalled holder cannot restore a map without the capture', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await firstView();
  assert.equal(cachedPreviews()[record.key], THUMBNAIL, 'the map holds the first preview');

  seedKvs({ [CACHE_LOCK]: FOREIGN });
  const staleMap = { at: Date.now(), previews: { [record.key]: THUMBNAIL } };
  let release;
  const stalledDone = new Promise((resolve) => { release = resolve; });
  const timer = setTimeout(async () => {
    try {
      // What the stalled invocation computed before the capture, written only
      // after the patch's first wait (3 s) has already given up.
      await kvs.set(CACHE_KEY, staleMap, { ttl: { value: 60, unit: 'MINUTES' } });
      await kvs.delete(CACHE_LOCK);
    } finally {
      release();
    }
  }, 3300);

  const written = await setCanvasThumbnail(record.key, OTHER_THUMBNAIL);
  await stalledDone;
  clearTimeout(timer);

  assert.ok(written, 'the record write succeeded');
  assert.equal(readKvs(`canvas:${record.key}`).thumbnail, OTHER_THUMBNAIL, 'the record is current');
  const doc = readKvs(CACHE_KEY);
  assert.ok(
    doc === undefined || doc.rebuild === true,
    `the stale map must not survive: ${JSON.stringify(doc)}`,
  );

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(view.data.canvases[0].thumbnail, OTHER_THUMBNAIL, 'the next view serves the record');
  const delta = scans() - before;
  assert.equal(delta, 1, `one rebuild scan, got ${delta}`);
  assert.deepEqual(cachedPreviews(), { [record.key]: OTHER_THUMBNAIL }, 'and the rebuilt map holds it');
});

/**
 * The age is the truth, not the KVS TTL (D108): an expired-but-unswept document
 * can still be read, so it must not be served. Each shape below would serve a
 * wrong (empty) map if trusted; every one must cost one rebuild scan instead.
 */
test('D110: an aged, ageless or non-numeric map is ignored and rebuilt with current values', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await firstView();
  const current = readKvs(CACHE_KEY);
  assert.equal(cachedPreviews()[record.key], THUMBNAIL, 'the record and the map agree first');

  // Each shape keeps whatever invalidation field the implementation writes (the
  // old `stamp`, today's `at`) so only the age rule can reject it: the point is
  // that a document the KVS TTL may not have swept is not served on its age.
  const withoutAt = () => {
    const copy = { ...current, previews: {} };
    delete copy.at;
    return copy;
  };
  const shapes = [
    ['older than 60 minutes', { ...current, at: Date.now() - 61 * 60 * 1000, previews: {} }],
    ['a non-numeric age', { ...current, at: 'yesterday', previews: {} }],
    ['no age at all', withoutAt()],
  ];

  for (const [label, shape] of shapes) {
    seedKvs({ [CACHE_KEY]: shape });
    const before = scans();
    const view = await dashboardAggregate(ADMIN_CONTEXT, {});
    assert.equal(view.data.canvases[0].thumbnail, THUMBNAIL, `${label}: the bogus map is not served`);
    const delta = scans() - before;
    assert.equal(delta, 1, `${label}: expected one rebuild scan, got ${delta}`);
    assert.equal(cachedPreviews()[record.key], THUMBNAIL, `${label}: the rebuild holds the current value`);
    assert.ok(Number.isFinite(readKvs(CACHE_KEY).at), `${label}: the rebuild carries a fresh age`);
    assert.deepEqual(
      readKvsTtl(CACHE_KEY),
      { value: 60, unit: 'MINUTES' },
      `${label}: the rebuilt map is stored for the summary hour`,
    );
  }
});

/**
 * The store refuses every write for the preview document (the prefix covers the
 * lock, the map and the marker). The only recovery left is the plain delete; the
 * failure must be logged with the canvas key and must not throw, and the next
 * view must still work.
 */
test('D110: an unwritable store still deletes the map, logs, and the panel works', async (t) => {
  const log = t.mock.method(console, 'error');
  const record = await seedCanvas();
  await firstView();
  assert.ok(readKvs(CACHE_KEY), 'a small map is cached');

  setKvsFailure(['canvasPreviewCache']);
  let written;
  try {
    written = await setCanvasThumbnail(record.key, THUMBNAIL);
  } finally {
    setKvsFailure([]);
  }

  assert.ok(written, 'the call resolved with the record write, it must not throw');
  assert.equal(readKvs(CACHE_KEY), undefined, 'the un-writable map is deleted, so nothing stale is served');
  const messages = log.mock.calls.map((call) => call.arguments.map(String).join(' '));
  assert.ok(
    messages.some((message) => message.includes('preview cache could not be patched')
      && message.includes(record.key)),
    `the failure is logged with the canvas key; got: ${JSON.stringify(messages)}`,
  );

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(view.data.canvases[0].thumbnail, THUMBNAIL, 'the new preview is served');
  const delta = scans() - before;
  assert.equal(delta, 1, `the rebuild cost ${delta} scan(s), expected 1`);
  assert.equal(cachedPreviews()[record.key], THUMBNAIL, 'and the rebuilt map holds it');
});

/**
 * The (o) hole, closed.
 *
 * With only a document-level age, a capture dropped while no map existed stayed
 * missing as long as other captures kept refreshing `at`. The marker closes it:
 * the capture writes `{ rebuild: true }`, the cold build refuses to overwrite it
 * and rebuilds in the same request. This repeats the original 151-minute busy
 * install and expects the capture present throughout.
 */
test('D110 closed: a capture during the cold build survives a busy install past 60 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const start = Date.now();

  const first = await seedCanvas('First canvas');
  const second = await seedCanvas('Second canvas');
  let patched = null;
  resetApi();
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://stub.atlassian.net' }));
  onPath('/rest/api/3/search/jql', async () => {
    if (!patched) patched = await setCanvasThumbnail(first.key, THUMBNAIL);
    return jsonResponse(200, { issues: [], isLast: true });
  }, { method: 'POST' });

  const cold = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(cold.ok, true, JSON.stringify(cold));
  assert.ok(patched, 'the capture for the first canvas happened during the build');
  const firstSeen = Object.fromEntries(cold.data.canvases.map((canvas) => [canvas.canvasKey, canvas.thumbnail]));
  assert.equal(firstSeen[first.key], THUMBNAIL, 'the retry served it in the same response');
  assert.deepEqual(cachedPreviews(), { [first.key]: THUMBNAIL }, 'and the map holds it');

  // The team keeps working: a capture of another canvas every 50 minutes for
  // two and a half hours. Each one refreshes the document age.
  for (let step = 1; step <= 3; step += 1) {
    t.mock.timers.setTime(start + step * 50 * 60 * 1000);
    await setCanvasThumbnail(second.key, OTHER_THUMBNAIL);
  }
  t.mock.timers.setTime(start + 151 * 60 * 1000);

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  const byKey = Object.fromEntries(view.data.canvases.map((canvas) => [canvas.canvasKey, canvas.thumbnail]));
  assert.equal(byKey[first.key], THUMBNAIL, '151 minutes later the capture is still served');
  assert.equal(byKey[second.key], OTHER_THUMBNAIL, 'and the refreshed canvas is current');
  assert.equal(cachedPreviews()[first.key], THUMBNAIL, 'the map still holds it');
  assert.equal(isMarker(), false, 'no marker is pending');
  const delta = scans() - before;
  assert.equal(delta, 1, 'the stale summary costs one aggregate read; the live map is then served');
});

/**
 * The retry is bounded at two attempts. A capture landing on every attempt is
 * simulated by writing a fresh marker after each records read, which is exactly
 * what `rebuildPreviews` must not loop on: it answers with what it just read,
 * leaves the marker, and the next view tries again.
 */
test('D110: the retry is bounded — a capture on every attempt leaves the marker and still answers', async () => {
  const record = await seedCanvas();
  await firstView();
  await kvs.delete(CACHE_KEY);
  await setCanvasThumbnail(record.key, THUMBNAIL);
  assert.equal(isMarker(), true, 'a capture is pending');

  const originalQuery = kvs.query;
  kvs.query = (...args) => {
    const query = originalQuery.apply(kvs, args);
    const getMany = query.getMany;
    query.getMany = async () => {
      const page = await getMany();
      // A capture that lands between the clear and the write of each attempt.
      await kvs.set(CACHE_KEY, { rebuild: true }, { ttl: { value: 60, unit: 'MINUTES' } });
      return page;
    };
    return query;
  };

  let before = 0;
  let delta = 0;
  let view;
  try {
    before = scans();
    view = await dashboardAggregate(ADMIN_CONTEXT, {});
    delta = scans() - before;
  } finally {
    kvs.query = originalQuery;
  }

  assert.equal(view.ok, true, `the view must still answer: ${JSON.stringify(view)}`);
  assert.equal(
    view.data.canvases[0].thumbnail,
    THUMBNAIL,
    'the records read on the final attempt are still served',
  );
  assert.equal(delta, 2, `two attempts and no loop, got ${delta} scans`);
  assert.equal(isMarker(), true, 'the marker stays for the next view');

  const after = scans();
  const next = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(next.data.canvases[0].thumbnail, THUMBNAIL);
  assert.equal(isMarker(), false, 'the next view clears it');
  assert.equal(scans() - after, 1, 'at the cost of one rebuild');
});

/**
 * W1 residual, closed: "unreadable" is not "cleared".
 *
 * The patch re-reads the record and only writes a value it still holds. A KVS
 * get failure used to look like "the record has no thumbnail", so a capture's
 * value "differed" and the patch returned success without patching or marking.
 * `readCanvasRecordForPatch` now distinguishes a failed read from a missing
 * record, and a failed read asks for a rebuild.
 */
test('D110/W1: an unreadable record makes the patch write the marker, not a silent success', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await firstView();
  assert.equal(cachedPreviews()[record.key], THUMBNAIL, 'the map holds the first preview');

  // The store accepts the record write and then cannot read it back. Wrapping
  // the set (rather than `setKvsGetFailure(['canvas:'])`) arms the failure only
  // after the write: the prefix would also fail the writer's own read of the
  // record, so `setCanvasThumbnail` would return before patching at all.
  const realGet = kvs.get;
  const realSet = kvs.set;
  let recordUnreadable = false;
  kvs.set = async (key, value, options) => {
    const result = await realSet(key, value, options);
    if (key === `canvas:${record.key}`) recordUnreadable = true;
    return result;
  };
  kvs.get = async (key, ...rest) => {
    if (recordUnreadable && key === `canvas:${record.key}`) {
      throw new Error('Injected KVS read failure.');
    }
    return realGet(key, ...rest);
  };
  let written;
  try {
    written = await setCanvasThumbnail(record.key, OTHER_THUMBNAIL);
  } finally {
    kvs.get = realGet;
    kvs.set = realSet;
  }

  assert.ok(written, 'the call resolves with the record write, it must not throw');
  assert.equal(readKvs(`canvas:${record.key}`).thumbnail, OTHER_THUMBNAIL, 'the record is current');
  assert.deepEqual(
    readKvs(CACHE_KEY),
    { rebuild: true },
    'an unreadable record is marked for a rebuild instead of returning success',
  );

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(view.data.canvases[0].thumbnail, OTHER_THUMBNAIL, 'the next view rebuilds and serves the capture');
  assert.equal(isMarker(), false, 'and clears the marker');
  const delta = scans() - before;
  assert.equal(delta, 1, `one rebuild scan, got ${delta}`);
  assert.deepEqual(cachedPreviews(), { [record.key]: OTHER_THUMBNAIL }, 'the rebuilt map holds it');
});

/**
 * The converse of the unreadable-record rule: a record that is genuinely gone
 * is a cleared preview, so the entry is removed in place and no marker is
 * written. The strict read exists only to tell these two apart.
 */
test('D110/W1: a deleted record clears its entry in place and writes no marker', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await firstView();
  assert.equal(cachedPreviews()[record.key], THUMBNAIL, 'the map holds the preview');

  await deleteCanvasRecord(record.key);

  assert.equal(readKvs(`canvas:${record.key}`), undefined, 'the record is gone');
  assert.equal(isMarker(), false, 'a missing record is not an unreadable one: no marker');
  assert.deepEqual(cachedPreviews(), {}, 'the entry is cleared in place');
  assert.ok(Number.isFinite(readKvs(CACHE_KEY).at), 'and the document is still a map with a live age');

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(view.data.canvases[0].thumbnail, null, 'the canvas has no preview');
  assert.equal(scans() - before, 0, 'and no rebuild was asked for');
});

/**
 * A refused delete must not escape the recovery.
 *
 * One map write fails (a genuine fault), so the recovery runs; its `kvsDelete`
 * is refused too. Before the guard, that threw out of `setPreviewEntry`, skipping
 * the marker fallback and surfacing an error from a capture. Now the delete is
 * exception-safe and the fallback writes the marker.
 */
test('D110: a refused recovery delete falls through to the marker and does not throw', async () => {
  const record = await seedCanvas();
  await firstView();
  assert.ok(readKvs(CACHE_KEY), 'a small map is cached');

  const realSet = kvs.set;
  const realDelete = kvs.delete;
  let failedMapWrite = false;
  kvs.set = async (key, value, options) => {
    // Only the map payload, not the lock key or the marker.
    if (!failedMapWrite && key === CACHE_KEY && value && value.previews) {
      failedMapWrite = true;
      throw new Error('Injected KVS write failure.');
    }
    return realSet(key, value, options);
  };
  kvs.delete = async (key) => {
    if (key === CACHE_KEY) throw new Error('Injected KVS delete failure.');
    return realDelete(key);
  };

  let written;
  try {
    written = await setCanvasThumbnail(record.key, THUMBNAIL);
  } finally {
    kvs.set = realSet;
    kvs.delete = realDelete;
  }

  assert.ok(written, 'the call resolves with the record, it must not throw');
  assert.equal(readKvs(`canvas:${record.key}`).thumbnail, THUMBNAIL, 'the record is current');
  assert.deepEqual(
    readKvs(CACHE_KEY),
    { rebuild: true },
    'the refused delete fell through to the marker instead of escaping',
  );

  const before = scans();
  const view = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(view.data.canvases[0].thumbnail, THUMBNAIL, 'the next view rebuilds and serves the record');
  assert.equal(isMarker(), false, 'and clears the marker');
  const delta = scans() - before;
  assert.equal(delta, 1, `one rebuild scan, got ${delta}`);
  assert.deepEqual(cachedPreviews(), { [record.key]: THUMBNAIL }, 'the rebuilt map holds it');
});

/**
 * Capacity is not a fault. A map that cannot hold the preview is dropped and the
 * patch reports success without logging — before this, every >120k capture
 * logged "could not be patched" in normal operation. A genuine write failure
 * still logs, with the canvas key.
 */
test('D110: an oversize patch succeeds quietly, while a genuine failure logs the canvas key', async (t) => {
  const log = t.mock.method(console, 'error');
  const record = await seedCanvas();
  await firstView();
  assert.ok(readKvs(CACHE_KEY), 'a small map is cached');

  const oversize = `data:image/jpeg;base64,${'A'.repeat(130000)}`;
  const written = await setCanvasThumbnail(record.key, oversize);

  assert.ok(written, 'the call resolves with the record write');
  assert.equal(readKvs(CACHE_KEY), undefined, 'the map cannot hold it and is dropped');
  assert.equal(
    log.mock.callCount(),
    0,
    `capacity is not a failure and must not log: ${JSON.stringify(log.mock.calls.map((call) => call.arguments.map(String).join(' ')))}`,
  );

  // Shrink the record, rebuild a small map, then make one map write fail: this
  // is the genuine fault the log exists for.
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.ok(readKvs(CACHE_KEY), 'a small map is back');

  const mark = log.mock.callCount();
  const realSet = kvs.set;
  let failed = false;
  kvs.set = async (key, value, options) => {
    if (!failed && key === CACHE_KEY && value && value.previews) {
      failed = true;
      throw new Error('Injected KVS write failure.');
    }
    return realSet(key, value, options);
  };
  let second;
  try {
    second = await setCanvasThumbnail(record.key, OTHER_THUMBNAIL);
  } finally {
    kvs.set = realSet;
  }

  assert.ok(second, 'a failed patch still resolves with the record');
  const messages = log.mock.calls.slice(mark).map((call) => call.arguments.map(String).join(' '));
  assert.ok(
    messages.some((message) => message.includes('preview cache could not be patched')
      && message.includes(record.key)),
    `a genuine failure is logged with the canvas key; got: ${JSON.stringify(messages)}`,
  );
});

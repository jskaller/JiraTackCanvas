import crypto from 'node:crypto';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  apiCalls,
  jsonResponse,
  onPath,
  resetApi,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import {
  readKvs,
  resetKvs,
  seedKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  ensureCanvasRecord,
  setCanvasThumbnail,
} from '../../lib/canvasRegistry.js';
import { normaliseCanvasName } from '../../lib/canvasNames.js';
import {
  archiveCanvas,
  assignCanvasFolder,
  clearCanvasPreview,
  renameCanvas,
  setCanvasStyleGuide,
} from './admin.js';
import { ADMIN_CONTEXT, THUMBNAIL } from '../../../scripts/test-support/fixtures.mjs';

/**
 * M-10 / D106: a canvas action that cannot take its lock must refuse, not
 * succeed.
 *
 * `updateCanvasRecord` (the wrapper these actions used to call) reported a lock
 * miss as `null` — the same answer as "the mutate changed nothing" — so
 * `archiveCanvas` and `clearCanvasPreview` answered `ok: true` and ran their
 * side effects while the record went untouched. Both now use the result-shaped
 * primitive and map `busy` to RATE_LIMITED. `renameCanvas` reaches the same
 * refusal through `renameCanvasRecord`'s `BUSY`, which the resolver maps too.
 *
 * `withLock`'s wait is bounded at 3 s, so one pre-seeded foreign token covers
 * the whole refusal without a clock.
 */

// A live lease record, not a bare string: strings are stale by definition now (W2).
const FOREIGN = { token: 'foreign-token', expiresAt: Date.now() + 60_000 };
const REFUSAL = 'Another change to this canvas is in progress. Try again.';

/** A canvas addressed by a seed ticket key, so it also has a Jira ticket. */
async function seedCanvas({ name = 'Shopify + Example.com', seedKey = null } = {}) {
  const { record } = await ensureCanvasRecord({ name, seedKey });
  return record;
}

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('archiveCanvas with the record lock held refuses, archives nothing and marks nothing', async () => {
  const record = await seedCanvas({ seedKey: 'TEST-9' });
  assert.equal(record.key, 'TEST-9');

  // The dashboard's cached summary, so "the summary was patched" is observable
  // rather than inferred.
  const cacheKey = `canvasSummary:${ADMIN_CONTEXT.accountId}`;
  seedKvs({
    [cacheKey]: {
      at: Date.now(),
      canvases: [{ canvasKey: record.key, canvasName: record.name, archived: false }],
    },
    // Another invocation owns the record lock.
    [`canvasRecord:${record.key}`]: FOREIGN,
  });

  // The seed-ticket marker path: a GET of the labels then a PUT. Both are
  // registered so that "the archive proceeded" would be recorded, not 404ed.
  onPath('/rest/api/3/issue/TEST-9?fields=labels', () => jsonResponse(200, {
    fields: { labels: ['jiratack'] },
  }), { method: 'GET' });
  onPath('/rest/api/3/issue/TEST-9', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await archiveCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, false, `archiveCanvas must refuse: ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.message, REFUSAL);

  assert.equal(readKvs(`canvas:${record.key}`).archived, false, 'the record is not archived');

  const labelWrites = apiCalls().filter(
    (call) => call.method === 'PUT' && call.path.includes('/rest/api/3/issue/TEST-9'),
  );
  assert.deepEqual(labelWrites, [], 'the seed ticket was not marked');

  assert.equal(
    readKvs(cacheKey).canvases[0].archived,
    false,
    'the cached summary was not patched to archived',
  );

  assert.deepEqual(readKvs(`canvasRecord:${record.key}`), FOREIGN, 'the holder still owns the lock');
});

test('clearCanvasPreview with the record lock held refuses and keeps the thumbnail', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);
  const previewsBefore = readKvs('canvasPreviewCache');

  seedKvs({ [`canvasRecord:${record.key}`]: FOREIGN });

  const result = await clearCanvasPreview(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, false, `clearCanvasPreview must refuse: ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.message, REFUSAL);

  const stored = readKvs(`canvas:${record.key}`);
  assert.equal(stored.thumbnail, THUMBNAIL, 'the thumbnail is still on the record');
  assert.equal(stored.thumbnailVersion, 2);
  assert.ok(stored.thumbnailAt, 'the capture time survived');

  assert.deepEqual(
    readKvs('canvasPreviewCache'),
    previewsBefore,
    'the preview cache was not patched, because the record was not written',
  );
  assert.deepEqual(readKvs(`canvasRecord:${record.key}`), FOREIGN, 'the holder still owns the lock');
});

test('assignCanvasFolder with the record lock held refuses with RATE_LIMITED, not NOT_FOUND', async () => {
  const record = await seedCanvas();
  seedKvs({ [`canvasRecord:${record.key}`]: FOREIGN });

  const result = await assignCanvasFolder(ADMIN_CONTEXT, { canvasKey: record.key, folder: 'QA' });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'RATE_LIMITED', 'a busy lock is retryable, not a missing canvas');
  assert.equal(result.error.message, REFUSAL);
  assert.equal(readKvs(`canvas:${record.key}`).folder, null, 'the folder is unchanged');
  assert.equal(readKvs('canvasFolders'), undefined, 'the folder registry was not touched');
  assert.deepEqual(readKvs(`canvasRecord:${record.key}`), FOREIGN, 'the holder still owns the lock');
});

test('setCanvasStyleGuide with the record lock held refuses with RATE_LIMITED, not NOT_FOUND', async () => {
  const record = await seedCanvas();
  seedKvs({ [`canvasRecord:${record.key}`]: FOREIGN });

  const result = await setCanvasStyleGuide(ADMIN_CONTEXT, { canvasKey: record.key, styleGuideId: null });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.message, REFUSAL);
  assert.equal(readKvs(`canvas:${record.key}`).styleGuideId, undefined);
  assert.deepEqual(readKvs(`canvasRecord:${record.key}`), FOREIGN, 'the holder still owns the lock');
});

test('renameCanvas with the label lock held refuses and keeps the old label', async () => {
  // The label, not the record, is the contended resource (two canvases must not
  // both rename to one label), and the label lock is taken before the record
  // lock — so holding it alone refuses the rename. The key is the hash of the
  // normalised label, because a canvas name is free text and `+` is not a legal
  // KVS key character.
  const record = await seedCanvas({ name: 'Old label' });
  const labelKey = crypto.createHash('sha1').update(normaliseCanvasName('New label')).digest('hex');
  seedKvs({ [`canvasName:${labelKey}`]: FOREIGN });

  const result = await renameCanvas(ADMIN_CONTEXT, {
    canvasKey: record.key,
    canvasName: 'New label',
  });

  assert.equal(result.ok, false, `renameCanvas must refuse: ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.message, 'Another rename is in progress. Try again.');
  assert.equal(readKvs(`canvas:${record.key}`).name, 'Old label', 'the label did not change');
  assert.deepEqual(readKvs(`canvasName:${labelKey}`), FOREIGN, 'the holder still owns the lock');
});

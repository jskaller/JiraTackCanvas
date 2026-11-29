import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvs, kvsStats, resetKvs, seedKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, onRequest, jsonResponse, unmatchedRequests, apiCalls } from '../../../scripts/test-support/stubs/forge-api.mjs';
import {
  canvasNameIndexKey,
  ensureCanvasRecord,
  setCanvasThumbnail,
} from '../../lib/canvasRegistry.js';
import { getPinsForCanvasAndUrl } from './getPins.js';
import { canonicalUrl } from '../../shared/urlNormalize.js';
import { urlIndexKey, healUrlBucket, healCanvasEntry, repairHour, REPAIR_PER_HOUR } from '../../lib/readModel.js';
import { hashId } from '../../lib/usage.js';
import {
  CREATE_CLAIMS,
  THUMBNAIL,
  jiraIssue,
  pinMetadata,
  searchPage,
} from '../../../scripts/test-support/fixtures.mjs';

beforeEach(() => {
  resetKvs();
  resetApi();
});

function stubSearch(issues) {
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage(issues)), { method: 'POST' });
}

test('returns the pins for the canvas and page', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cancer Pages' });
  stubSearch([
    jiraIssue({
      key: 'TEST-1',
      metadata: pinMetadata({
        canvas: 'Cancer Pages',
        canvasId: record.key,
        url: 'https://montefioreeinstein.org/cancer',
        selector: '#hero',
      }),
    }),
  ]);

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: 'https://montefioreeinstein.org/cancer', all: true },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.equal(result.data.pins.length, 1);
  assert.equal(result.data.pins[0].key, 'TEST-1');
  assert.equal(result.data.canvasKey, record.key);
  assert.equal(result.data.truncated, false);
  assert.deepEqual(unmatchedRequests(), []);
});

test('reports the canvas home project for the pin form default (D62)', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([]);

  const seeded = await getPinsForCanvasAndUrl(
    { canvasId: 'KAN-118', url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );
  assert.equal(seeded.ok, true);
  assert.equal(seeded.data.canvasKey, record.key);
  assert.equal(seeded.data.seedProject, 'KAN');

  const { record: generated } = await ensureCanvasRecord({ name: 'Free canvas' });
  const free = await getPinsForCanvasAndUrl(
    { canvasId: generated.key, url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );
  assert.equal(free.ok, true);
  assert.equal(free.data.seedProject, null);
});

test('reports whether the canvas has a preview, from the record', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cancer Pages' });
  stubSearch([]);

  const before = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );
  assert.equal(before.data.canvasHasThumbnail, false);

  await setCanvasThumbnail(record.key, THUMBNAIL);
  const after = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );
  assert.equal(after.data.canvasHasThumbnail, true);
});

/**
 * The `canvasName:` row can be missing for an old canvas. Resolving only
 * through that row returned no canvas key at all, which is how the launcher
 * ended up with a keyless duplicate.
 */
test('resolves the canvas key by record name when the name index row is missing', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Shopify + Example.com' });
  await kvs.delete(canvasNameIndexKey('Shopify + Example.com'));
  stubSearch([]);

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Shopify + Example.com', url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );

  assert.equal(result.data.canvasKey, record.key);
});

test('filters pins to the requested page unless all is set', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Pages' });
  stubSearch([
    jiraIssue({
      key: 'TEST-2',
      metadata: pinMetadata({ canvas: 'Pages', canvasId: record.key, url: 'https://example.com/a' }),
    }),
    jiraIssue({
      key: 'TEST-3',
      metadata: pinMetadata({ canvas: 'Pages', canvasId: record.key, url: 'https://example.com/b' }),
    }),
  ]);

  const onePage = await getPinsForCanvasAndUrl(
    { canvasId: 'Pages', url: 'https://example.com/a' },
    CREATE_CLAIMS,
  );
  assert.deepEqual(onePage.data.pins.map((pin) => pin.key), ['TEST-2']);

  const allPages = await getPinsForCanvasAndUrl(
    { canvasId: 'Pages', url: 'https://example.com/a', all: true },
    CREATE_CLAIMS,
  );
  assert.deepEqual(allPages.data.pins.map((pin) => pin.key).sort(), ['TEST-2', 'TEST-3']);
});

test('removed tickets never reach the client', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Removed' });
  stubSearch([
    jiraIssue({
      key: 'TEST-4',
      metadata: pinMetadata({ canvas: 'Removed', canvasId: record.key, url: 'https://example.com/' }),
      statusName: 'Removed',
      statusCategory: 'done',
    }),
  ]);

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Removed', url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );

  assert.deepEqual(result.data.pins, []);
});

/**
 * Clients may identify the canvas by key. Matching on the raw id alone then
 * returned no pins at all, because tickets store the label in `pin.canvas`.
 */
test('a canvas identified by key returns its pins and the current label', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Shopify + Example.com', seedKey: 'KAN-90' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({
        canvas: 'Shopify + Example.com',
        canvasId: record.key,
        url: 'https://example.com/',
      }),
    }),
  ]);

  const result = await getPinsForCanvasAndUrl(
    { canvasId: record.key, url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.equal(result.data.pins.length, 1);
  assert.equal(result.data.canvasName, 'Shopify + Example.com');
  assert.equal(result.data.canvasKey, record.key);
});

test('a ticket carrying a stale canvas key still matches by name', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Renamed canvas' });
  stubSearch([
    jiraIssue({
      key: 'TEST-10',
      metadata: pinMetadata({
        canvas: 'Renamed canvas',
        canvasId: 'c-00000000',
        url: 'https://example.com/',
      }),
    }),
  ]);

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Renamed canvas', url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );

  assert.deepEqual(result.data.pins.map((pin) => pin.key), ['TEST-10']);
  assert.equal(result.data.canvasKey, record.key);
});

/**
 * A seed-key canvas with a lost index row can only be found by scanning. The
 * first call repairs the row; later polls must not scan again.
 */
test('a lost index row is repaired so polling stops scanning every record', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cancer Pages', seedKey: 'KAN-90' });
  await kvs.delete(canvasNameIndexKey('Cancer Pages'));
  stubSearch([
    jiraIssue({
      key: 'TEST-30',
      metadata: pinMetadata({
        canvas: 'Cancer Pages',
        canvasId: record.key,
        url: 'https://example.com/',
      }),
    }),
  ]);

  const first = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );
  assert.equal(first.data.canvasKey, record.key);
  assert.equal((await kvs.get(canvasNameIndexKey('Cancer Pages'))).canvasKey, record.key);

  const before = kvsStats();
  const second = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: 'https://example.com/', all: true },
    CREATE_CLAIMS,
  );
  const after = kvsStats();

  assert.equal(second.data.pins.length, 1);
  assert.equal(
    (after.queries['canvas:'] || 0) - (before.queries['canvas:'] || 0),
    0,
    'the second poll must not scan the records',
  );
});

/**
 * Phase 3b: the read model serves renders. A complete bucket answers with a
 * key-scoped search instead of the full scan; a complete-but-empty bucket
 * answers with zero Jira calls.
 */
test('a complete pair bucket serves without a full scan', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cancer Pages' });
  const pageUrl = 'https://montefioreeinstein.org/cancer';
  await healUrlBucket(canonicalUrl(pageUrl), record.key, ['TEST-1']);
  await healCanvasEntry(record.key, ['TEST-1'], true);

  onRequest(
    (request) => request.body && typeof request.body.jql === 'string' && request.body.jql.includes('key in'),
    () => jsonResponse(200, searchPage([
      jiraIssue({
        key: 'TEST-1',
        metadata: pinMetadata({
          canvas: 'Cancer Pages',
          canvasId: record.key,
          url: pageUrl,
          selector: '#hero',
        }),
      }),
    ])),
  );

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: pageUrl },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.equal(result.data.pins.length, 1);
  assert.equal(result.data.pins[0].key, 'TEST-1');
  assert.equal(result.data.truncated, false);
  const jqls = apiCalls().map((call) => call.body && call.body.jql);
  assert.ok(jqls.length > 0, 'expected at least one Jira call');
  assert.ok(
    jqls.every((jql) => jql !== 'labels = "jiratack" ORDER BY created ASC'),
    'must not run the full scan',
  );
  assert.deepEqual(unmatchedRequests(), []);
});

test('a complete-but-empty bucket answers with zero Jira calls', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cancer Pages' });
  await healUrlBucket(canonicalUrl('https://example.com/empty'), record.key, []);

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: 'https://example.com/empty' },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.pins, []);
  assert.equal(result.data.truncated, false);
  assert.deepEqual(apiCalls(), []);
});

test('an exhausted repair budget serves truncated instead of scanning', async () => {
  await ensureCanvasRecord({ name: 'Cancer Pages' });
  seedKvs({
    [`rm:repair:${hashId('inst-9')}:${repairHour(Date.now())}`]: { count: REPAIR_PER_HOUR },
  });

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: 'https://example.com/new-page' },
    { ...CREATE_CLAIMS, aud: 'inst-9' },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.pins, []);
  assert.equal(result.data.truncated, true);
  assert.deepEqual(apiCalls(), []);
});

test('a 429 during repair degrades to truncated instead of failing', async () => {
  await ensureCanvasRecord({ name: 'Cancer Pages' });
  // No index entries at all: the repair scan runs straight into the storm.
  onPath('/rest/api/3/search/jql', () => jsonResponse(429, {
    errorMessages: ['Rate limit exceeded'],
  }, { 'Retry-After': '30' }), { method: 'POST' });

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: 'https://example.com/storm' },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.pins, []);
  assert.equal(result.data.truncated, true);
});

test('a 429 mid-render keeps the pins that already arrived', async () => {
  const { healUrlBucket } = await import('../../lib/readModel.js');
  const { canonicalUrl } = await import('../../shared/urlNormalize.js');

  const { record } = await ensureCanvasRecord({ name: 'Cancer Pages' });
  const pageUrl = 'https://montefioreeinstein.org/cancer';
  await healUrlBucket(canonicalUrl(pageUrl), record.key, ['TEST-1', 'TEST-2']);
  await healCanvasEntry(record.key, ['TEST-1', 'TEST-2'], true);

  let calls = 0;
  onPath('/rest/api/3/search/jql', () => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse(200, searchPage([
        jiraIssue({
          key: 'TEST-1',
          metadata: pinMetadata({
            canvas: 'Cancer Pages',
            canvasId: record.key,
            url: pageUrl,
            selector: '#hero',
          }),
        }),
      ], { isLast: false, nextPageToken: 'tok' }));
    }
    return jsonResponse(429, { errorMessages: ['Rate limit exceeded'] });
  }, { method: 'POST' });

  const result = await getPinsForCanvasAndUrl(
    { canvasId: 'Cancer Pages', url: pageUrl },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.equal(result.data.pins.length, 1);
  assert.equal(result.data.pins[0].key, 'TEST-1');
  assert.equal(result.data.truncated, true);
});

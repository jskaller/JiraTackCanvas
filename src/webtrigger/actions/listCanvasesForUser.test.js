import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvsStats, readKvs, resetKvs, setKvsQueryFailure } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls, unmatchedRequests } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { listCanvasesForUser } from './listCanvasesForUser.js';
import { CREATE_CLAIMS, jiraIssue, pinMetadata, searchPage } from '../../../scripts/test-support/fixtures.mjs';

// One handler reading a mutable list, so a test can change what Jira reports
// between calls (registering a second handler would never be reached).
let issues = [];

beforeEach(() => {
  resetKvs();
  resetApi();
  issues = [];
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage(issues)), { method: 'POST' });
});

function setIssues(next) {
  issues = next;
}

test('the launcher lists a canvas from its tickets with the current label and default page', async () => {
  const { record } = await ensureCanvasRecord({
    name: 'Shopify + Example.com',
    targetUrl: 'https://shopify.example/',
  });
  setIssues([
    jiraIssue({
      key: 'TEST-1',
      metadata: pinMetadata({
        canvas: 'Shopify + Example.com',
        canvasId: record.key,
        url: 'https://shopify.example/',
      }),
    }),
  ]);

  const result = await listCanvasesForUser({}, CREATE_CLAIMS);

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  assert.equal(result.data.canvases[0].canvasKey, record.key);
  assert.equal(result.data.canvases[0].canvasName, 'Shopify + Example.com');
  assert.equal(result.data.canvases[0].targetUrl, 'https://shopify.example/');
  assert.deepEqual(unmatchedRequests(), []);
});

test('a canvas without a target URL falls back to its first recorded page', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Legacy canvas' });
  setIssues([
    jiraIssue({
      key: 'TEST-5',
      metadata: pinMetadata({
        canvas: 'Legacy canvas',
        canvasId: record.key,
        url: 'https://legacy.example/first',
      }),
    }),
  ]);

  const result = await listCanvasesForUser({}, CREATE_CLAIMS);

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases[0].targetUrl, 'https://legacy.example/first');
});

test('a keyed canvas carries its seed ticket key in the launcher list', async () => {
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  setIssues([
    jiraIssue({
      key: 'KAN-118',
      metadata: pinMetadata({
        canvas: 'Seeded canvas',
        canvasId: 'KAN-118',
        url: 'https://example.com/',
      }),
    }),
  ]);

  const result = await listCanvasesForUser({}, CREATE_CLAIMS);

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  assert.equal(result.data.canvases[0].seedKey, 'KAN-118');
  assert.deepEqual(unmatchedRequests(), []);
});

/**
 * Opening the overlay used to rebuild the registry every time: up to 40 record
 * queries plus 100 index queries at the caps. One stamped snapshot replaces
 * both, and a registry write invalidates it.
 */
test('a second open is served from the registry snapshot, and a new canvas invalidates it', async () => {
  const { record } = await ensureCanvasRecord({ name: 'First canvas' });
  setIssues([
    jiraIssue({
      key: 'TEST-2',
      metadata: pinMetadata({
        canvas: 'First canvas',
        canvasId: record.key,
        url: 'https://example.com/',
      }),
    }),
  ]);

  await listCanvasesForUser({}, CREATE_CLAIMS);

  const before = kvsStats();
  const warm = await listCanvasesForUser({}, CREATE_CLAIMS);
  const after = kvsStats();

  assert.equal(warm.data.canvases.length, 1);
  assert.equal((after.queries['canvas:'] || 0), (before.queries['canvas:'] || 0));
  assert.equal((after.queries['canvasName:'] || 0), (before.queries['canvasName:'] || 0));

  // A registry write bumps the stamp, so the next open sees the new canvas.
  await ensureCanvasRecord({ name: 'Second canvas' });
  const rebuilt = await listCanvasesForUser({}, CREATE_CLAIMS);
  assert.equal(rebuilt.data.canvases.length, 1, 'the second canvas has no tickets yet');

  setIssues([
    jiraIssue({
      key: 'TEST-2',
      metadata: pinMetadata({
        canvas: 'First canvas',
        canvasId: record.key,
        url: 'https://example.com/',
      }),
    }),
    jiraIssue({
      key: 'TEST-3',
      metadata: pinMetadata({
        canvas: 'Second canvas',
        canvasId: (await ensureCanvasRecord({ name: 'Second canvas' })).record.key,
        url: 'https://example.com/two',
      }),
    }),
  ]);
  const withTicket = await listCanvasesForUser({}, CREATE_CLAIMS);
  assert.deepEqual(
    withTicket.data.canvases.map((canvas) => canvas.canvasName).sort(),
    ['First canvas', 'Second canvas'],
  );
});

test('an admin launcher shows a canvas whose seed ticket is not indexed yet', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Fresh canvas', seedKey: 'KAN-149' });
  setIssues([]);

  const result = await listCanvasesForUser({}, { ...CREATE_CLAIMS, isAdmin: true });

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  assert.equal(result.data.canvases[0].canvasKey, record.key);
  assert.equal(result.data.canvases[0].canvasName, 'Fresh canvas');
  assert.deepEqual(result.data.canvases[0].urls, []);
});

test('a non-admin launcher still waits for a visible ticket', async () => {
  await ensureCanvasRecord({ name: 'Fresh canvas', seedKey: 'KAN-149' });
  setIssues([]);

  const result = await listCanvasesForUser({}, CREATE_CLAIMS);

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.canvases, []);
});

test('the launcher carries each canvas folder for grouping', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Foldered canvas', folder: 'Production -Nero' });
  setIssues([
    jiraIssue({
      key: 'TEST-40',
      metadata: pinMetadata({ canvas: 'Foldered canvas', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const result = await listCanvasesForUser({}, CREATE_CLAIMS);

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases[0].folder, 'Production -Nero');
});

/**
 * H-5: a swallowed KVS query failure produced an empty registry, an empty
 * stamped snapshot, and an empty launcher list. Fail closed and do not cache
 * the empty result.
 */
test('a failed registry read fails the launcher without saving an empty snapshot', async () => {
  await ensureCanvasRecord({ name: 'Registry canvas', seedKey: 'KAN-118' });
  setKvsQueryFailure(['canvas:']);

  const result = await listCanvasesForUser({}, CREATE_CLAIMS);

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'REGISTRY_UNAVAILABLE');
  assert.match(result.error.message, /registry is unavailable/i);
  assert.equal(result.data, undefined);
  assert.equal(readKvs('canvasRegistryCache'), undefined, 'no snapshot saved on failure');
  assert.ok(
    !apiCalls().some((call) => call.path.includes('/rest/api/3/search/jql')),
    'no Jira ticket scan on a failed registry read',
  );
});

test('with no injected failure the launcher still lists the canvas', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Healthy canvas' });
  setIssues([
    jiraIssue({
      key: 'TEST-41',
      metadata: pinMetadata({ canvas: 'Healthy canvas', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const result = await listCanvasesForUser({}, CREATE_CLAIMS);

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  assert.equal(result.data.canvases[0].canvasKey, record.key);
});

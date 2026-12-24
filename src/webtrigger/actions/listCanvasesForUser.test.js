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

// The launcher session must carry the confinement minted at exchange (D43/D46).
// CREATE_CLAIMS models a create token, which has no permittedCanvasKeys claim.
function launcherClaims(extra = {}) {
  return { ...CREATE_CLAIMS, permittedCanvasKeys: 'all', ...extra };
}

// Seed a canvas record and one matching Jira ticket so a fail-open launcher
// would return a canvas rather than an empty, vacuously-passing list.
async function seedVisibleCanvas() {
  const { record } = await ensureCanvasRecord({ name: 'H-8 canvas' });
  setIssues([
    jiraIssue({
      key: 'TEST-808',
      metadata: pinMetadata({
        canvas: 'H-8 canvas',
        canvasId: record.key,
        url: 'https://h8.example/',
      }),
    }),
  ]);
  return record;
}

// Denial must happen before the config read, registry snapshot load, any KVS
// query/write, or the Jira scan. Seeding already touched KVS, so compare the
// counters across the call rather than expecting absolute zeroes.
function assertNoSideEffects(before) {
  assert.deepEqual(kvsStats(), before, 'no KVS reads, writes or queries after denial');
  assert.deepEqual(apiCalls(), [], 'no Jira call after denial');
  assert.deepEqual(unmatchedRequests(), []);
  assert.equal(readKvs('canvasRegistryCache'), undefined, 'no registry snapshot cached');
}

function assertDenied(result) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.equal(result.data, undefined);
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

  const result = await listCanvasesForUser({}, launcherClaims());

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

  const result = await listCanvasesForUser({}, launcherClaims());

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

  const result = await listCanvasesForUser({}, launcherClaims());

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

  await listCanvasesForUser({}, launcherClaims());

  const before = kvsStats();
  const warm = await listCanvasesForUser({}, launcherClaims());
  const after = kvsStats();

  assert.equal(warm.data.canvases.length, 1);
  assert.equal((after.queries['canvas:'] || 0), (before.queries['canvas:'] || 0));
  assert.equal((after.queries['canvasName:'] || 0), (before.queries['canvasName:'] || 0));

  // A registry write bumps the stamp, so the next open sees the new canvas.
  await ensureCanvasRecord({ name: 'Second canvas' });
  const rebuilt = await listCanvasesForUser({}, launcherClaims());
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
  const withTicket = await listCanvasesForUser({}, launcherClaims());
  assert.deepEqual(
    withTicket.data.canvases.map((canvas) => canvas.canvasName).sort(),
    ['First canvas', 'Second canvas'],
  );
});

test('an admin launcher shows a canvas whose seed ticket is not indexed yet', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Fresh canvas', seedKey: 'KAN-149' });
  setIssues([]);

  const result = await listCanvasesForUser({}, launcherClaims({ isAdmin: true }));

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  assert.equal(result.data.canvases[0].canvasKey, record.key);
  assert.equal(result.data.canvases[0].canvasName, 'Fresh canvas');
  assert.deepEqual(result.data.canvases[0].urls, []);
});

test('a non-admin launcher still waits for a visible ticket', async () => {
  await ensureCanvasRecord({ name: 'Fresh canvas', seedKey: 'KAN-149' });
  setIssues([]);

  const result = await listCanvasesForUser({}, launcherClaims());

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.canvases, []);
});

test('S2-05: tickets in projects the viewer cannot access contribute no URLs or project keys', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Mixed canvas' });
  setIssues([
    jiraIssue({
      key: 'TEST-1',
      projectKey: 'TEST',
      metadata: pinMetadata({
        canvas: 'Mixed canvas',
        canvasId: record.key,
        url: 'https://visible.example/page',
      }),
    }),
    jiraIssue({
      key: 'SECRET-1',
      projectKey: 'SECRET',
      metadata: pinMetadata({
        canvas: 'Mixed canvas',
        canvasId: record.key,
        url: 'https://secret.example/leak',
      }),
    }),
  ]);

  const result = await listCanvasesForUser({}, launcherClaims({ permittedProjects: ['TEST'] }));

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.canvases.length, 1);
  assert.deepEqual(result.data.canvases[0].urls, ['https://visible.example/page']);
  assert.equal(result.data.canvases[0].urlCount, 1);
  assert.ok(!JSON.stringify(result).includes('secret.example'));
});

test('the launcher carries each canvas folder for grouping', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Foldered canvas', folder: 'Production -Nero' });
  setIssues([
    jiraIssue({
      key: 'TEST-40',
      metadata: pinMetadata({ canvas: 'Foldered canvas', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const result = await listCanvasesForUser({}, launcherClaims());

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

  const result = await listCanvasesForUser({}, launcherClaims());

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

  const result = await listCanvasesForUser({}, launcherClaims());

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  assert.equal(result.data.canvases[0].canvasKey, record.key);
});

/**
 * H-8: a verified JWT without the minted launcher claims used to default
 * permittedProjects to '*' and permittedCanvasKeys to 'all', failing open.
 * Refuse it before the config read, registry snapshot load, KVS queries/writes
 * and the Jira scan — not just in the final filter.
 */
test('H-8: missing claims are denied before any read, write or Jira call', async () => {
  await seedVisibleCanvas();

  for (const claims of [undefined, {}]) {
    const before = kvsStats();
    const result = await listCanvasesForUser({}, claims);

    assertDenied(result);
    assertNoSideEffects(before);
  }
});

test('H-8: a missing permittedProjects claim is denied, not defaulted to *', async () => {
  await seedVisibleCanvas();
  const claims = { sub: 'acc-admin', scope: 'create', permittedCanvasKeys: 'all' };

  const before = kvsStats();
  const result = await listCanvasesForUser({}, claims);

  assertDenied(result);
  assertNoSideEffects(before);
});

test('H-8: a missing permittedCanvasKeys claim is denied, not defaulted to all', async () => {
  await seedVisibleCanvas();

  const before = kvsStats();
  const result = await listCanvasesForUser({}, CREATE_CLAIMS);

  assertDenied(result);
  assertNoSideEffects(before);
});

test('H-8: foreign or malformed claims are denied without a Jira call', async () => {
  await seedVisibleCanvas();
  const base = launcherClaims();
  const cases = [
    ['permittedProjects:TEST', { ...base, permittedProjects: 'TEST' }],
    ['permittedProjects:null', { ...base, permittedProjects: null }],
    ['permittedCanvasKeys:TEST', { ...base, permittedCanvasKeys: 'TEST' }],
    ['permittedCanvasKeys:null', { ...base, permittedCanvasKeys: null }],
    ['missing sub', { scope: 'create', permittedProjects: '*', permittedCanvasKeys: 'all' }],
    ['empty sub', { ...base, sub: '' }],
    ['non-string scope', { ...base, scope: 42 }],
    ['missing scope', { sub: 'acc-admin', permittedProjects: '*', permittedCanvasKeys: 'all' }],
    ['empty scope', { ...base, scope: '' }],
    ['admin with no confinement', { sub: 'acc-admin', scope: 'create', isAdmin: true }],
    ['claims is a string', 'launcher-session'],
    ['claims is an array', []],
    ['claims is null', null],
  ];

  for (const [label, claims] of cases) {
    const before = kvsStats();
    const result = await listCanvasesForUser({}, claims);

    assertDenied(result);
    assertNoSideEffects(before);
    assert.equal(result.error.code, 'INSUFFICIENT_SCOPE', label);
  }
});

test('H-8: minted wildcard claims still enumerate canvases', async () => {
  const record = await seedVisibleCanvas();

  const result = await listCanvasesForUser({}, launcherClaims());

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.canvases.length, 1);
  assert.equal(result.data.canvases[0].canvasKey, record.key);
  assert.equal(
    apiCalls().filter((call) => call.path.includes('/rest/api/3/search/jql')).length,
    1,
    'the healthy launcher still scans Jira',
  );
});

test('H-8: a selected canvas key list still limits the launcher to those canvases', async () => {
  const first = await seedVisibleCanvas();
  const { record: second } = await ensureCanvasRecord({ name: 'Other canvas' });
  setIssues([
    jiraIssue({
      key: 'TEST-808',
      metadata: pinMetadata({ canvas: 'H-8 canvas', canvasId: first.key, url: 'https://h8.example/' }),
    }),
    jiraIssue({
      key: 'TEST-809',
      metadata: pinMetadata({ canvas: 'Other canvas', canvasId: second.key, url: 'https://other.example/' }),
    }),
  ]);

  const result = await listCanvasesForUser({}, launcherClaims({
    permittedProjects: ['TEST'],
    permittedCanvasKeys: [first.key],
  }));

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.canvases.length, 1, 'only the selected canvas');
  assert.equal(result.data.canvases[0].canvasKey, first.key);
  assert.deepEqual(unmatchedRequests(), []);
});

test('H-8: an empty permittedCanvasKeys denies every canvas, not allow-all', async () => {
  await seedVisibleCanvas();

  const result = await listCanvasesForUser({}, launcherClaims({ permittedCanvasKeys: [] }));

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.canvases, []);
});

test('H-8: an empty permittedProjects list does not leak a canvas from an out-of-scope project', async () => {
  await seedVisibleCanvas(); // jiraIssue defaults to project key TEST

  const result = await listCanvasesForUser({}, launcherClaims({ permittedProjects: [] }));

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.canvases, [], 'no canvas whose project key is TEST');
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetKvs,
  kvsKeys,
  readKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  resetApi,
  onRequest,
  jsonResponse,
  unmatchedRequests,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import {
  generateCanvasToken,
  renameCanvas,
} from './admin.js';
import {
  ADMIN_CONTEXT,
  USER_CONTEXT,
  jiraIssue,
  pinMetadata,
  searchPage,
} from '../../../scripts/test-support/fixtures.mjs';

/**
 * M-11 (admin half): `computePermittedProjects` decided the canvas intersection
 * from `metadata.pin.canvas` — the display label. After a rename the canvas
 * looked ticket-less, so `pinProjectKeys` was empty, the `NO_CANVAS_ACCESS`
 * gate was skipped and the token carried every project the viewer can browse.
 * That is a permission widening, not a display bug.
 *
 * Both reads here go through asUser() and both are stubbed by shape:
 *   - GET  /rest/api/3/project/search?action=browse…  (the browse snapshot)
 *   - POST /rest/api/3/search/jql  `labels = "jiratack"` (the canvas scan)
 */

const CART = 'https://shop.example/cart';
const VIEWER_PROJECTS = ['AAA', 'BBB'];

const isProjectBrowse = (r) => r.as === 'user' && r.method === 'GET'
  && r.path.includes('/rest/api/3/project/search');
const isCanvasScan = (r) => r.as === 'user' && r.method === 'POST'
  && r.path.includes('/search/jql')
  && typeof (r.body && r.body.jql) === 'string' && r.body.jql.includes('labels =');

async function seedCanvas(name = 'Old label') {
  const { record } = await ensureCanvasRecord({ name });
  return record;
}

function stubViewer({ projects = VIEWER_PROJECTS, issues = [] } = {}) {
  onRequest(isProjectBrowse, () => jsonResponse(200, { values: projects.map((key) => ({ key })) }));
  onRequest(isCanvasScan, () => jsonResponse(200, searchPage(issues)));
}

function tokenKeys() {
  return kvsKeys().filter((key) => key.startsWith('canvasTokens:'));
}

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('M-11(a) admin: a renamed canvas still gates on its tickets — unviewable project is NO_CANVAS_ACCESS', async () => {
  const record = await seedCanvas();
  // The record's label changes; tickets keep the label captured at creation.
  await renameCanvas(ADMIN_CONTEXT, { canvasKey: record.key, canvasName: 'New label' });

  stubViewer({
    projects: ['AAA'],
    issues: [
      jiraIssue({
        key: 'TEST-2',
        projectKey: 'ZZZ',
        metadata: pinMetadata({ canvas: 'Old label', canvasId: record.key, url: CART }),
      }),
    ],
  });

  const result = await generateCanvasToken(USER_CONTEXT, { canvasKey: record.key, scope: 'create' });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'NO_CANVAS_ACCESS');
  assert.deepEqual(tokenKeys(), [], 'no token may be minted when the canvas has no browsable project');
  assert.deepEqual(unmatchedRequests(), []);
});

test('M-11(b) admin: a browsable canvas ticket still issues a token, scoped to the viewer list', async () => {
  const record = await seedCanvas();
  await renameCanvas(ADMIN_CONTEXT, { canvasKey: record.key, canvasName: 'New label' });

  stubViewer({
    projects: VIEWER_PROJECTS,
    issues: [
      jiraIssue({
        key: 'TEST-2',
        projectKey: 'AAA',
        metadata: pinMetadata({ canvas: 'Old label', canvasId: record.key, url: CART }),
      }),
    ],
  });

  const result = await generateCanvasToken(USER_CONTEXT, { canvasKey: record.key, scope: 'create' });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.canvasId, record.key);
  assert.equal(result.data.canvasName, 'New label', 'the token names the current label');
  // CONTRACTS §4.1 step 3 defines the intersection as the access *gate*; the
  // claim itself is the viewer's browse list (D1), never "*" when < 100 projects.
  assert.notEqual(result.data.permittedProjects, '*');
  assert.deepEqual(result.data.permittedProjects, ['AAA', 'BBB']);
  assert.ok(result.data.permittedProjects.includes('AAA'), 'the canvas ticket project stays permitted');

  const [storedKey] = tokenKeys();
  assert.ok(storedKey, 'a token record is written');
  assert.deepEqual(JSON.parse(readKvs(storedKey).permittedProjectsJson), ['AAA', 'BBB']);
  assert.deepEqual(unmatchedRequests(), []);
});

test('M-11(c) admin: the same label on another canvas key does not contribute its project', async () => {
  // No rename here: the canvas keeps the label the tickets carry, which is the
  // shape the old label match accepted.
  const record = await seedCanvas('Shared label');

  stubViewer({
    // The viewer can browse only the *foreign* project. The canvas's own ticket
    // is in AAA, which they cannot browse, so the gate must deny.
    projects: ['ZZZ'],
    issues: [
      jiraIssue({
        key: 'TEST-2',
        projectKey: 'AAA',
        metadata: pinMetadata({ canvas: 'Shared label', canvasId: record.key, url: CART }),
      }),
      jiraIssue({
        key: 'TEST-3',
        projectKey: 'ZZZ',
        metadata: pinMetadata({ canvas: 'Shared label', canvasId: 'c-other', url: CART }),
      }),
    ],
  });

  const result = await generateCanvasToken(USER_CONTEXT, { canvasKey: record.key, scope: 'create' });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(
    result.error.code,
    'NO_CANVAS_ACCESS',
    'a label match on another canvas key must not make this canvas look accessible',
  );
  assert.deepEqual(tokenKeys(), []);
  assert.deepEqual(unmatchedRequests(), []);
});

test('M-11(c2) admin: a candidate with no pin.canvasId does not contribute its project', async () => {
  const record = await seedCanvas('Shared label');

  stubViewer({
    projects: ['ZZZ'],
    issues: [
      jiraIssue({
        key: 'TEST-2',
        projectKey: 'AAA',
        metadata: pinMetadata({ canvas: 'Shared label', canvasId: record.key, url: CART }),
      }),
      jiraIssue({
        key: 'TEST-4',
        projectKey: 'ZZZ',
        // Legacy pin: label only, no key. It must not join a bucket by name.
        metadata: pinMetadata({ canvas: 'Shared label', url: CART }),
      }),
    ],
  });

  const result = await generateCanvasToken(USER_CONTEXT, { canvasKey: record.key, scope: 'create' });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'NO_CANVAS_ACCESS');
  assert.deepEqual(tokenKeys(), []);
  assert.deepEqual(unmatchedRequests(), []);
});

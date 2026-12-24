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

test('S3-03: a viewer with 120 browsable projects gets the full list, not "*"', async () => {
  const record = await seedCanvas('Old label');
  const page1 = Array.from({ length: 100 }, (_, index) => `P-${index}`);
  const page2 = Array.from({ length: 20 }, (_, index) => `P-${100 + index}`);
  const starts = [];
  onRequest(isProjectBrowse, (request) => {
    const start = Number(new URL(request.path, 'https://x.test').searchParams.get('startAt') || 0);
    starts.push(start);
    if (start === 0) {
      return jsonResponse(200, {
        values: page1.map((key) => ({ key })), total: 120, startAt: 0, maxResults: 100, isLast: false,
      });
    }
    return jsonResponse(200, {
      values: page2.map((key) => ({ key })), total: 120, startAt: 100, maxResults: 100, isLast: true,
    });
  });
  onRequest(isCanvasScan, () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-9',
      projectKey: 'P-115',
      metadata: pinMetadata({ canvas: 'Old label', canvasId: record.key, url: CART }),
    }),
  ])));

  const result = await generateCanvasToken(USER_CONTEXT, { canvasKey: record.key, scope: 'create' });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(starts, [0, 100], 'browse pages were followed to completion');
  assert.equal(Array.isArray(result.data.permittedProjects), true, 'never collapses to "*"');
  assert.equal(result.data.permittedProjects.length, 120);
  assert.deepEqual(result.data.permittedProjects.slice(-3), ['P-117', 'P-118', 'P-119']);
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

test('D-11/RD-4: a canvas ticket on page 2 is still found by the paged scan', async () => {
  const record = await seedCanvas('Old label');

  const firstPage = Array.from({ length: 100 }, (_, index) => jiraIssue({
    key: `OTHER-${index + 1}`,
    projectKey: 'ZZZ',
    metadata: pinMetadata({ canvas: 'Other canvas', canvasId: `c-other-${index}`, url: CART }),
  }));
  const secondPage = [
    jiraIssue({
      key: 'TEST-9',
      projectKey: 'AAA',
      metadata: pinMetadata({ canvas: 'Old label', canvasId: record.key, url: CART }),
    }),
  ];

  const tokens = [];
  onRequest(isProjectBrowse, () => jsonResponse(200, { values: [{ key: 'ZZZ' }] }));
  onRequest(isCanvasScan, (request) => {
    const token = request.body && request.body.nextPageToken;
    tokens.push(token || null);
    if (!token) return jsonResponse(200, { issues: firstPage, isLast: false, nextPageToken: 'page-2' });
    return jsonResponse(200, { issues: secondPage, isLast: true });
  });

  const result = await generateCanvasToken(USER_CONTEXT, { canvasKey: record.key, scope: 'create' });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'NO_CANVAS_ACCESS', 'the page-2 ticket gates the token');
  assert.deepEqual(tokens, [null, 'page-2'], 'the scanner followed the next page token');
  assert.deepEqual(tokenKeys(), [], 'no token may be minted when the canvas has no browsable project');
});

test('D-11/RD-4: a capped scan that never found the canvas fails closed with INTERNAL', async () => {
  const record = await seedCanvas('Old label');
  const unrelated = (page, index) => jiraIssue({
    key: `OTHER-${page}-${index}`,
    projectKey: 'ZZZ',
    metadata: pinMetadata({ canvas: `Other ${page}`, canvasId: `c-other-${page}-${index}`, url: CART }),
  });

  let scans = 0;
  onRequest(isProjectBrowse, () => jsonResponse(200, { values: [{ key: 'ZZZ' }] }));
  onRequest(isCanvasScan, () => {
    scans += 1;
    const page = scans - 1;
    const issues = Array.from({ length: 100 }, (_, index) => unrelated(page, index));
    return jsonResponse(200, {
      issues,
      isLast: false,
      nextPageToken: `page-${page + 1}`,
    });
  });

  const result = await generateCanvasToken(USER_CONTEXT, { canvasKey: record.key, scope: 'create' });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'INTERNAL', 'a truncated scan cannot prove the canvas ticket-less');
  assert.match(result.error.message, /Something went wrong/);
  assert.equal(scans, 20, 'the scan stops at its 2,000-issue cap');
  assert.deepEqual(tokenKeys(), []);
});

test('D-11/RD-4: a failed canvas scan is INTERNAL, not an empty canvas', async () => {
  const record = await seedCanvas('Old label');

  onRequest(isProjectBrowse, () => jsonResponse(200, { values: [{ key: 'ZZZ' }] }));
  onRequest(isCanvasScan, () => jsonResponse(500, { errorMessages: ['injected failure'] }));

  const result = await generateCanvasToken(USER_CONTEXT, { canvasKey: record.key, scope: 'create' });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'INTERNAL');
  assert.deepEqual(tokenKeys(), []);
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

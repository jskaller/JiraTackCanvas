import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetApi,
  onRequest,
  jsonResponse,
  apiCalls,
  unmatchedRequests,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { issuePanelData } from './issue.js';

/**
 * M-11 regression: `relatedTickets` used to match `metadata.pin.canvas` (the
 * display label). Canvas identity is the key (D42/D93), so a rename broke the
 * list and two same-named canvases bled into each other.
 *
 * The search handler is shared by two reads, distinguished by identity:
 *   - readMetadataBySearch: as:app, jql `key = "<key>"`
 *   - loadRelatedTickets:   as:user, jql `labels = "jiratack" ...`
 * Both are stubbed separately here, which is also what lets test (c) prove the
 * related scan is never issued for a ticket with no `pin.canvasId`.
 */

const CURRENT_KEY = 'TEST-1';
const PROPERTY_KEY = 'com.jiratack.metadata';
const CART = 'https://shop.example/cart';
const CHECKOUT = 'https://shop.example/checkout';

const isUserIssueGet = (r) => r.as === 'user' && r.method === 'GET'
  && r.path.startsWith(`/rest/api/3/issue/${CURRENT_KEY}`);
const isAppMetadataSearch = (r) => r.as === 'app' && r.method === 'POST'
  && r.path.includes('/search/jql')
  && typeof (r.body && r.body.jql) === 'string' && r.body.jql.startsWith('key =');
const isUserRelatedSearch = (r) => r.as === 'user' && r.method === 'POST'
  && r.path.includes('/search/jql')
  && typeof (r.body && r.body.jql) === 'string' && r.body.jql.includes('labels =');
const isUserServerInfo = (r) => r.as === 'user' && r.method === 'GET'
  && r.path.includes('/serverInfo');

// A pin exactly as it is stored. `canvasId` is omitted (not set to undefined)
// for the legacy shape, so the property is genuinely absent after normalising.
function pin({ canvas, canvasId, url = CART }) {
  const stored = { canvas, url, position: '120,340', selector: null };
  if (canvasId !== undefined) stored.canvasId = canvasId;
  return stored;
}

function currentIssuePage(currentPin) {
  return {
    issues: [{
      key: CURRENT_KEY,
      properties: { [PROPERTY_KEY]: { pin: currentPin, version: 1 } },
    }],
    isLast: true,
  };
}

function relatedIssue(key, candidatePin) {
  return {
    key,
    properties: { [PROPERTY_KEY]: { pin: candidatePin, version: 1 } },
    fields: { summary: `Related ${key}`, status: { name: 'To Do' }, issuetype: { name: 'Bug' } },
  };
}

/**
 * Register the full panel stub set. `relatedIssues` is stubbed even for tests
 * whose expectation is "the scan must not happen": an unstubbed scan would 404
 * and silently return `[]`, which is indistinguishable from the fix working.
 */
function stubPanel(currentPin, relatedIssues) {
  onRequest(isUserIssueGet, () => jsonResponse(200, { fields: {} }));
  onRequest(isAppMetadataSearch, () => jsonResponse(200, currentIssuePage(currentPin)));
  onRequest(isUserRelatedSearch, () => jsonResponse(200, { issues: relatedIssues, isLast: true }));
  onRequest(isUserServerInfo, () => jsonResponse(200, { baseUrl: 'https://example.atlassian.net' }));
}

function relatedSearchCalls() {
  return apiCalls().filter((call) => call.as === 'user' && call.method === 'POST'
    && call.path.includes('/search/jql'));
}

async function panelFor(currentPin, relatedIssues) {
  stubPanel(currentPin, relatedIssues);
  const result = await issuePanelData({}, { issueKey: CURRENT_KEY });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.isJiraTack, true);
  assert.deepEqual(unmatchedRequests(), []);
  return result.data;
}

beforeEach(() => {
  resetApi();
});

test('M-11(a): a renamed canvas still relates — the key did not change', async () => {
  const data = await panelFor(
    pin({ canvas: 'Old label', canvasId: 'c-abc' }),
    [relatedIssue('TEST-2', pin({ canvas: 'New label', canvasId: 'c-abc' }))],
  );

  assert.deepEqual(data.relatedTickets, [{
    key: 'TEST-2',
    summary: 'Related TEST-2',
    status: { name: 'To Do' },
    issueType: { name: 'Bug' },
  }]);
});

test('M-11(b): the same label on a different canvas is not related', async () => {
  const data = await panelFor(
    pin({ canvas: 'Old label', canvasId: 'c-abc' }),
    [relatedIssue('TEST-3', pin({ canvas: 'Old label', canvasId: 'c-other' }))],
  );

  assert.deepEqual(data.relatedTickets, [], 'a label match on another canvas key must not be included');
});

test('M-11(c): a ticket with no pin.canvasId has no related tickets and issues no scan', async () => {
  const data = await panelFor(
    pin({ canvas: 'Old label' }),
    [relatedIssue('TEST-4', pin({ canvas: 'Old label', canvasId: 'c-abc' }))],
  );

  assert.equal(data.pin.canvasId, undefined, 'fixture must really be the legacy (no-key) shape');
  assert.deepEqual(data.relatedTickets, [], 'no key means no identity, so nothing may be name-matched');
  assert.deepEqual(relatedSearchCalls(), [], 'the related scan must not be issued at all');
  // The app-side metadata lookup still ran, so the empty list is the early
  // return rather than a failed panel.
  assert.equal(apiCalls().filter((c) => isAppMetadataSearch(c)).length, 1);
});

test('M-11(d): a candidate with no pin.canvasId is excluded', async () => {
  const data = await panelFor(
    pin({ canvas: 'Old label', canvasId: 'c-abc' }),
    [relatedIssue('TEST-5', pin({ canvas: 'Old label' }))],
  );

  assert.deepEqual(data.relatedTickets, [], 'a keyless candidate must never join a canvas bucket by label');
});

test('M-11(e): same canvas key on a different page is not related', async () => {
  const data = await panelFor(
    pin({ canvas: 'Old label', canvasId: 'c-abc', url: CART }),
    [relatedIssue('TEST-6', pin({ canvas: 'Old label', canvasId: 'c-abc', url: CHECKOUT }))],
  );

  assert.deepEqual(data.relatedTickets, [], 'URL identity still gates the canvas match');
});

test('M-11(e2): same canvas key and page still relates when only tracking noise differs', async () => {
  const data = await panelFor(
    pin({ canvas: 'Old label', canvasId: 'c-abc', url: CART }),
    [relatedIssue('TEST-7', pin({ canvas: 'Old label', canvasId: 'c-abc', url: `${CART}?utm_source=nav` }))],
  );

  assert.deepEqual(
    data.relatedTickets.map((t) => t.key),
    ['TEST-7'],
    'normative URL comparison must survive the switch to key matching',
  );
});

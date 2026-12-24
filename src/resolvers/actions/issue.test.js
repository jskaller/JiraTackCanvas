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
 * C-2 regression: issuePanelData must prove the *viewer* can read the issue
 * (api.asUser) before any app-identity lookup runs. `readMetadataBySearch` is
 * asApp() and carries guest name/email, so if it ran before the permission gate
 * a viewer who cannot browse the issue could still pull that PII. The fix also
 * moved the screenshot attachment read to asUser().
 *
 * These tests stand up "trap" asApp handlers that would happily return PII and
 * bytes, then assert they are never reached when the viewer's issue read is
 * denied, and assert the exact call ordering on the happy path.
 */

const ISSUE_KEY = 'TEST-1';
const PROPERTY_KEY = 'com.jiratack.metadata';
const ISSUE_PATH = `/rest/api/3/issue/${ISSUE_KEY}?fields=summary,status,issuetype,attachment,project`;

const GUEST = { name: 'Guest PII Name', email: 'guest.pii@example.com' };
const PIN = {
  canvas: 'Checkout',
  canvasId: 'c-abcdef12',
  url: 'https://shop.example/cart',
  position: '120,340',
  selector: null,
};
const METADATA = { guest: GUEST, pin: PIN, version: 1 };

// A search/jql page whose single issue carries the JiraTack entity property.
function metadataSearchPage() {
  return {
    issues: [{ key: ISSUE_KEY, properties: { [PROPERTY_KEY]: METADATA } }],
    isLast: true,
  };
}

// Small raw-byte response for attachment/content (jsonResponse would encode its
// body as text, which is fine, but explicit bytes keep the intent clear).
function bytesResponse(bytes) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'image/png' },
    async json() { return {}; },
    async text() { return ''; },
    async arrayBuffer() { return Uint8Array.from(bytes).buffer; },
  };
}

// --- precise matchers -------------------------------------------------------
const isUserIssueGet = (r) => r.as === 'user' && r.method === 'GET'
  && r.path.startsWith(`/rest/api/3/issue/${ISSUE_KEY}`);
const isAppMetadataSearch = (r) => r.as === 'app' && r.method === 'POST'
  && r.path.includes('/search/jql')
  && typeof (r.body && r.body.jql) === 'string' && r.body.jql.startsWith('key =');
const isAppAttachment = (r) => r.as === 'app' && r.method === 'GET'
  && r.path.includes('/attachment/content/');
const isUserAttachment = (r) => r.as === 'user' && r.method === 'GET'
  && r.path.includes('/attachment/content/');
const isUserRelatedSearch = (r) => r.as === 'user' && r.method === 'POST'
  && r.path.includes('/search/jql')
  && typeof (r.body && r.body.jql) === 'string' && r.body.jql.includes('labels =');
const isUserServerInfo = (r) => r.as === 'user' && r.method === 'GET'
  && r.path.includes('/serverInfo');

beforeEach(() => {
  resetApi();
});

/**
 * Register the viewer-denial stubs plus the asApp "trap" handlers. The traps
 * return PII/bytes specifically so that a pre-fix build (which runs the app
 * metadata/screenshot reads before the viewer gate) would leak and be caught.
 */
function stubViewerDenied(status) {
  onRequest(isUserIssueGet, () => jsonResponse(status, { errorMessages: ['Forbidden'] }));
  onRequest(isAppMetadataSearch, () => jsonResponse(200, metadataSearchPage()));
  onRequest(isAppAttachment, () => bytesResponse([1, 2, 3, 4]));
}

function assertNoAppLeak(result) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'NOT_FOUND');
  assert.equal(result.data, undefined, 'no guest PII data may leak on a denied read');

  // The whole point: no app-identity read at all before viewer access is proven.
  const appCalls = apiCalls().filter((c) => c.as === 'app');
  assert.deepEqual(appCalls, [], 'no as:app metadata/screenshot read may run before the viewer gate');

  // loadScreenshot is now asUser too, so a denial must not fetch content as user.
  const userContent = apiCalls().filter((c) => isUserAttachment(c));
  assert.deepEqual(userContent, [], 'no viewer attachment/content read on a denied issue');
}

test('permission denial (403): app-identity metadata/screenshot reads never run before the viewer gate', async () => {
  stubViewerDenied(403);

  const result = await issuePanelData({}, { issueKey: ISSUE_KEY });

  assertNoAppLeak(result);
  assert.deepEqual(unmatchedRequests(), []);
});

test('permission denial (404): app-identity metadata/screenshot reads never run before the viewer gate', async () => {
  stubViewerDenied(404);

  const result = await issuePanelData({}, { issueKey: ISSUE_KEY });

  assertNoAppLeak(result);
  assert.deepEqual(unmatchedRequests(), []);
});

test('S3-06: related tickets report truncation when the scan or result cap stops the list', async () => {
  const rows = Array.from({ length: 21 }, (_, index) => ({
    key: `REL-${index}`,
    properties: { 'com.jiratack.metadata': METADATA },
  }));
  onRequest(isUserIssueGet, () => jsonResponse(200, { fields: { attachment: [] } }));
  onRequest(isAppMetadataSearch, () => jsonResponse(200, metadataSearchPage()));
  onRequest(isUserRelatedSearch, () => jsonResponse(200, { issues: rows, isLast: true }));
  onRequest(isUserServerInfo, () => jsonResponse(200, { baseUrl: 'https://example.atlassian.net' }));

  const result = await issuePanelData({}, { issueKey: ISSUE_KEY });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.relatedTickets.length, 20);
  assert.equal(result.data.relatedTicketsTruncated, true);
});

test('happy path: viewer issue GET first, then app metadata search, then viewer reads (in order)', async () => {
  // A superseding screenshot filename that screenshotTimestamp() recognises.
  // NOTE: the originally suggested `jiratack-TEST-1.1000.png` is the pre-D33
  // original format; newestScreenshot() intentionally skips it (stamped===null),
  // so loadScreenshot() would return null. A recognised timestamp is required to
  // exercise the asUser() attachment/content read and its ordering.
  const image = {
    id: '1',
    filename: 'jiratack-TEST-1-1700000000000.png',
    mimeType: 'image/png',
  };

  onRequest(isUserIssueGet, () => jsonResponse(200, { fields: { attachment: [image] } }));
  onRequest(isAppMetadataSearch, () => jsonResponse(200, metadataSearchPage()));
  onRequest(isUserAttachment, () => bytesResponse([137, 80, 78, 71]));
  onRequest(isUserRelatedSearch, () => jsonResponse(200, { issues: [], isLast: true }));
  onRequest(isUserServerInfo, () => jsonResponse(200, { baseUrl: 'https://example.atlassian.net' }));

  const result = await issuePanelData({}, { issueKey: ISSUE_KEY });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.isJiraTack, true);
  assert.deepEqual(result.data.guest, GUEST);
  assert.ok(result.data.screenshot, 'screenshot should be loaded on the happy path');
  assert.ok(
    result.data.screenshot.dataUrl.startsWith('data:image/png;base64,'),
    `unexpected dataUrl: ${result.data.screenshot.dataUrl}`,
  );
  assert.equal(result.data.jiraBaseUrl, 'https://example.atlassian.net');
  assert.deepEqual(unmatchedRequests(), []);

  // Exact ordering proves the asUser() viewer read is the gate that runs FIRST,
  // and the asApp() metadata lookup is only reached after it succeeds.
  assert.deepEqual(
    apiCalls().map((c) => `${c.as} ${c.method} ${c.path}`),
    [
      `user GET ${ISSUE_PATH}`,
      'app POST /rest/api/3/search/jql',
      'user GET /rest/api/3/attachment/content/1',
      'user POST /rest/api/3/search/jql',
      'user GET /rest/api/3/serverInfo',
    ],
  );
});

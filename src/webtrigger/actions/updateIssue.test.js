import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, apiCalls, jsonResponse } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { updateIssue } from './updateIssue.js';
import { DESCRIPTION_LIMITS, buildIssueDescription } from '../../lib/issueDescription.js';
import { CREATE_CLAIMS, jiraIssue, pinMetadata, searchPage } from '../../../scripts/test-support/fixtures.mjs';

const METADATA = pinMetadata({
  canvas: 'Shopify + Example.com',
  canvasId: 'c-abcdef12',
  url: 'https://shopify.example/page',
  position: '10,20',
  selector: '#old',
});

function stubContext() {
  onPath('/rest/api/3/issue/TEST-1?fields=', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { project: { key: 'TEST' }, labels: ['jiratack'] },
  }), { method: 'GET' });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({ key: 'TEST-1', metadata: METADATA, statusCategory: 'new' }),
  ])), { method: 'POST' });
}

// stubContext() issues a GET issue lookup and a POST /search/jql. Only the
// writes matter for the H-6 ordering assertions, so filter to those.
function writeOrder() {
  return apiCalls()
    .filter((call) => call.method === 'PUT'
      || (call.method === 'POST' && call.path.includes('/transitions')))
    .map((call) => (call.path.includes('/transitions') ? 'POST transitions' : 'PUT issue'));
}

function transitionCalls() {
  return apiCalls().filter((call) => call.method === 'POST' && call.path.includes('/transitions'));
}

function successWrites() {
  onPath('/rest/api/3/issue/TEST-1', () => jsonResponse(200, {}), { method: 'PUT' });
  onPath('/transitions', () => jsonResponse(200, {}), { method: 'POST' });
}

function failingTransition(status, headers) {
  onPath('/rest/api/3/issue/TEST-1', () => jsonResponse(200, {}), { method: 'PUT' });
  onPath('/transitions', () => jsonResponse(status, {}, headers), { method: 'POST' });
}

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('a 429 on transition fails as retryable', async () => {
  stubContext();
  onPath('/transitions', () => jsonResponse(429, {}, { 'Retry-After': '20' }), { method: 'POST' });

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.deepEqual(result.error.details, { retryAfterSec: 20 });
});

test('a 429 on the field update fails as retryable', async () => {
  stubContext();
  onPath('/rest/api/3/issue/TEST-1', () => jsonResponse(429, {}), { method: 'PUT' });

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
});

// H-6: the transition used to run before the field PUT, so a rejected field
// PUT left the status already moved with no compensation.
test('H-6 order: the field PUT runs before a successful transition', async () => {
  stubContext();
  successWrites();

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3', statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.deepEqual(writeOrder(), ['PUT issue', 'POST transitions']);
});

test('H-6 exploit: a 400 field PUT never reaches the transition', async () => {
  stubContext();
  onPath('/rest/api/3/issue/TEST-1', () => jsonResponse(400, { errorMessages: ['bad priority'] }), { method: 'PUT' });
  onPath('/transitions', () => jsonResponse(200, {}), { method: 'POST' });

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3', statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.deepEqual(transitionCalls(), []);
  assert.ok(!result.error.details || !('partialUpdate' in result.error.details));
  assert.deepEqual(writeOrder(), ['PUT issue', 'PUT issue']); // override-flag retry only
});

test('S2-04: a rejected update does not echo the raw Jira body to the client', async () => {
  stubContext();
  onPath('/rest/api/3/issue/TEST-1', () => jsonResponse(400, {
    errorMessages: ['SECRET-JIRA-RAW-BODY'],
  }), { method: 'PUT' });

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.ok(!JSON.stringify(result).includes('SECRET-JIRA-RAW-BODY'));
  assert.equal(result.error.details, null);
});

test('H-6 exploit: a 429 field PUT never reaches the transition', async () => {
  stubContext();
  onPath('/rest/api/3/issue/TEST-1', () => jsonResponse(429, {}, { 'Retry-After': '20' }), { method: 'PUT' });
  onPath('/transitions', () => jsonResponse(200, {}), { method: 'POST' });

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3', statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.details.retryAfterSec, 20);
  assert.deepEqual(transitionCalls(), []);
  assert.ok(!('partialUpdate' in result.error.details));
  assert.deepEqual(writeOrder(), ['PUT issue']);
});

test('second-write failure reports the field changes already applied (400)', async () => {
  stubContext();
  failingTransition(400);

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3', statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.ok(result.error.message.endsWith('The other changes were already applied.'));
  assert.deepEqual(result.error.details, {
    partialUpdate: { appliedFields: ['priority'], failed: 'statusId' },
  });
  assert.deepEqual(writeOrder(), ['PUT issue', 'POST transitions']);
});

test('second-write failure keeps Retry-After and adds partialUpdate (429)', async () => {
  stubContext();
  failingTransition(429, { 'Retry-After': '20' });

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3', statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.details.retryAfterSec, 20);
  assert.deepEqual(result.error.details.partialUpdate, {
    appliedFields: ['priority'], failed: 'statusId',
  });
  assert.ok(result.error.message.endsWith('The other changes were already applied.'));
  assert.deepEqual(writeOrder(), ['PUT issue', 'POST transitions']);
});

test('second-write failure reports partial state for an INTERNAL transition error (500)', async () => {
  stubContext();
  failingTransition(500);

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3', statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INTERNAL');
  assert.ok(result.error.message.endsWith('The other changes were already applied.'));
  assert.deepEqual(result.error.details, {
    partialUpdate: { appliedFields: ['priority'], failed: 'statusId' },
  });
  assert.deepEqual(writeOrder(), ['PUT issue', 'POST transitions']);
});

test('status-only transition failure keeps its exact old shape (400)', async () => {
  stubContext();
  onPath('/transitions', () => jsonResponse(400, {}), { method: 'POST' });

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.equal(result.error.details, null);
  assert.equal(result.error.message, 'Jira rejected the transition.');
  assert.deepEqual(writeOrder(), ['POST transitions']);
});

test('status-only INTERNAL transition failure keeps its exact old shape (500)', async () => {
  stubContext();
  onPath('/transitions', () => jsonResponse(500, {}), { method: 'POST' });

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INTERNAL');
  assert.equal(result.error.details, null);
  assert.equal(result.error.message, 'Jira transition failed with HTTP 500.');
  assert.deepEqual(writeOrder(), ['POST transitions']);
});

test('partialUpdate.appliedFields lists multiple field writes in insertion order', async () => {
  stubContext();
  failingTransition(400);

  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { priorityId: '3', summary: 'Fix the bug', statusId: '31' } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.deepEqual(result.error.details.partialUpdate, {
    appliedFields: ['priority', 'summary'], failed: 'statusId',
  });
  const put = apiCalls().find((call) => call.method === 'PUT');
  assert.deepEqual(Object.keys(put.body.fields), ['priority', 'summary']);
  assert.deepEqual(writeOrder(), ['PUT issue', 'POST transitions']);
});

test('partialUpdate.appliedFields follows the action assignment order', async () => {
  stubContext();
  failingTransition(400);

  const result = await updateIssue(
    {
      issueKey: 'TEST-1',
      fields: {
        summary: 'Fix the bug',
        statusId: '31',
        assigneeAccountId: 'acc-user',
        priorityId: '3',
      },
    },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.deepEqual(result.error.details.partialUpdate, {
    appliedFields: ['priority', 'assignee', 'summary'], failed: 'statusId',
  });
  const put = apiCalls().find((call) => call.method === 'PUT');
  assert.deepEqual(Object.keys(put.body.fields), ['priority', 'assignee', 'summary']);
});

// --- M-3/W-B: the update path has the same description ceiling as create ---

const UPDATE_DESCRIPTION = buildIssueDescription({
  bodyText: 'The button does nothing.',
  consoleLog: 'a short log line',
  capture: {
    viewport: { width: 1440, height: 900, devicePixelRatio: 2 },
    environment: { browser: 'Chrome', os: 'macOS' },
  },
  pageUrl: 'https://shopify.example/page',
});

// Same issue context as stubContext(), but with a JiraTack description the
// update path can split: a description edit needs the stored description.
function stubContextWithDescription(description) {
  onPath('/rest/api/3/issue/TEST-1?fields=', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { project: { key: 'TEST' }, labels: ['jiratack'], description },
  }), { method: 'GET' });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({ key: 'TEST-1', metadata: METADATA, statusCategory: 'new' }),
  ])), { method: 'POST' });
}

test('a description of exactly 20,000 characters is written', async () => {
  assert.equal(DESCRIPTION_LIMITS.bodyChars, 20000);
  stubContextWithDescription(UPDATE_DESCRIPTION);
  onPath('/rest/api/3/issue/TEST-1', () => jsonResponse(200, {}), { method: 'PUT' });

  const text = 'a'.repeat(DESCRIPTION_LIMITS.bodyChars);
  const result = await updateIssue(
    { issueKey: 'TEST-1', fields: { descriptionText: text } },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  const put = apiCalls().find((call) => call.method === 'PUT');
  assert.ok(put, 'the update was written');
  const content = put.body.fields.description.content;

  // header, the 20,000-character body, console header, code, capture, footer.
  assert.deepEqual(
    content.map((node) => node.type),
    ['paragraph', 'paragraph', 'paragraph', 'codeBlock', 'paragraph', 'paragraph'],
  );
  assert.equal(content[1].content[0].text, text);
  assert.equal(content[1].content[0].text.length, DESCRIPTION_LIMITS.bodyChars);
  // The server-owned blocks survive an edit at the cap.
  assert.match(JSON.stringify(content[4]), /Viewport 1440/);
  assert.equal(content[5].content[0].text, 'Page: ');
});

test('a description over 20,000 characters is refused before any Jira call', async () => {
  // No issue-context stub: the refusal must happen before the lookup, so a
  // missing stub is itself evidence that nothing was read or written.
  const result = await updateIssue(
    {
      issueKey: 'TEST-1',
      fields: { descriptionText: 'a'.repeat(DESCRIPTION_LIMITS.bodyChars + 1) },
    },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.equal(result.error.message, 'descriptionText must be 20000 characters or fewer.');
  assert.equal(
    apiCalls().filter((call) => call.method === 'PUT'
      && call.path.startsWith('/rest/api/3/issue/')).length,
    0,
    'no issue update was written',
  );
  assert.deepEqual(apiCalls(), [], 'no Jira request was made at all');
});

test('a megabyte description is refused and the response stays small', async () => {
  const result = await updateIssue(
    {
      issueKey: 'TEST-1',
      fields: { descriptionText: 'a'.repeat(1024 * 1024) },
    },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /20000 characters or fewer/);
  assert.ok(JSON.stringify(result).length < 1000, 'the raw description is not echoed');
  assert.deepEqual(apiCalls(), []);
});

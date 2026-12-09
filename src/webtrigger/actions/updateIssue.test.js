import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, apiCalls, jsonResponse } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { updateIssue } from './updateIssue.js';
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

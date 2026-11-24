import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse } from '../../../scripts/test-support/stubs/forge-api.mjs';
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

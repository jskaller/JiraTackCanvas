import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetApi, onPath, jsonResponse, apiCalls } from '../../scripts/test-support/stubs/forge-api.mjs';
import { resetKvs, readKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { fetchCachedJiraBaseUrl, fetchJiraBaseUrl } from './jiraBaseUrl.js';

beforeEach(() => {
  resetApi();
  resetKvs();
});

test('fetchJiraBaseUrl reads serverInfo as the viewer', async () => {
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://viewer.atlassian.net' }));

  assert.equal(await fetchJiraBaseUrl(), 'https://viewer.atlassian.net');
  assert.equal(apiCalls().length, 1);
  assert.equal(apiCalls()[0].as, 'user');
});

test('fetchCachedJiraBaseUrl stores the answer and serves it on the next read', async () => {
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://cached.atlassian.net' }));

  assert.equal(await fetchCachedJiraBaseUrl(), 'https://cached.atlassian.net');
  assert.equal(apiCalls().length, 1);
  assert.equal(readKvs('jiraBaseUrlCache').baseUrl, 'https://cached.atlassian.net');

  assert.equal(await fetchCachedJiraBaseUrl(), 'https://cached.atlassian.net');
  assert.equal(apiCalls().length, 1, 'the warm read does not call serverInfo again');
});

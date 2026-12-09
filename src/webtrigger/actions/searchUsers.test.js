import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetApi,
  onRequest,
  jsonResponse,
  apiCalls,
  setRouteEncoder,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { searchUsers } from './searchUsers.js';

const SEARCH = '/rest/api/3/user/assignable/search';

function capturedSearchPath() {
  const call = apiCalls().find(
    (entry) => entry.method === 'GET' && entry.path.startsWith(SEARCH),
  );
  return call ? call.path : null;
}

function stubSearch(respond) {
  onRequest(
    (request) => request.method === 'GET' && request.path.startsWith(SEARCH),
    respond,
  );
}

beforeEach(() => {
  resetApi();
  // Simulate the real @forge/api `route` tagged template, which percent-encodes
  // each interpolation once. Without this the stub just concatenates values and
  // the H-1 double-encoding bug (query reaching Jira as foo%2520bar) is not
  // observable. resetApi() clears the encoder, so set it after resetting.
  setRouteEncoder(encodeURIComponent);
});

test('H-1: query is percent-encoded exactly once (no double encoding)', async () => {
  stubSearch(() => jsonResponse(200, []));

  const result = await searchUsers(
    { projectKey: 'TEST', query: 'foo bar & baz:qux' },
    { scope: 'create', permittedProjects: ['TEST'] },
  );

  const path = capturedSearchPath();
  assert.ok(path, 'expected a user/assignable/search request to be captured');
  assert.ok(
    path.includes('query=foo%20bar%20%26%20baz%3Aqux'),
    `expected single-encoded query, got: ${path}`,
  );
  assert.ok(
    !path.includes('%2520'),
    `double-encoded space (%2520) must not be present: ${path}`,
  );
  assert.ok(
    !path.includes('%25'),
    `no double-encoded sequence (%25) is allowed: ${path}`,
  );
  assert.ok(path.includes('project=TEST'), 'project key must be unchanged');
  assert.ok(path.includes('maxResults=10'), 'non-guest maxResults must be 10');
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.users, []);
});

test('guest search still uses maxResults=50 and succeeds', async () => {
  // Empty result set keeps findLicensedUsers([]) on its no-KVS early return,
  // so no license stub is needed here (faithful to lib/license.js).
  stubSearch(() => jsonResponse(200, []));

  const result = await searchUsers(
    { projectKey: 'TEST', query: 'plainuser' },
    { scope: 'guest_create', permittedProjects: ['TEST'] },
  );

  const path = capturedSearchPath();
  assert.ok(path, 'expected a user/assignable/search request to be captured');
  assert.ok(path.includes('maxResults=50'), 'guest maxResults must be 50');
  assert.ok(
    path.includes('query=plainuser'),
    `plain query must be unchanged: ${path}`,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.users, []);
});

// --- H-7: enumeration is confined to permittedProjects ----------------------

function searchCalls() {
  return apiCalls().filter(
    (call) => call.method === 'GET' && call.path.startsWith(SEARCH),
  );
}

function assertDenied(result) {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  // No assignable-user lookup: a denied project must not be able to enumerate
  // its users, even when a live stub would happily answer the request.
  assert.deepEqual(searchCalls(), []);
}

test('H-7: a seat cannot search users in a project outside permittedProjects', async () => {
  stubSearch(() => jsonResponse(200, [{ accountId: 'acc-other', displayName: 'Other' }]));

  const result = await searchUsers(
    { projectKey: 'OTHER' },
    { scope: 'create', permittedProjects: ['TEST'] },
  );

  assertDenied(result);
});

test('H-7: a guest cannot search users in a project outside permittedProjects', async () => {
  stubSearch(() => jsonResponse(200, [{ accountId: 'acc-other', displayName: 'Other' }]));

  const result = await searchUsers(
    { projectKey: 'OTHER' },
    { scope: 'guest_create', permittedProjects: ['TEST'] },
  );

  assertDenied(result);
});

test('H-7: a missing permittedProjects claim fails closed for searchUsers', async () => {
  stubSearch(() => jsonResponse(200, [{ accountId: 'acc-test', displayName: 'Test' }]));

  const result = await searchUsers({ projectKey: 'TEST' }, { scope: 'create' });

  assertDenied(result);
});

test('H-7: a non-array permittedProjects claim fails closed for searchUsers', async () => {
  stubSearch(() => jsonResponse(200, [{ accountId: 'acc-test', displayName: 'Test' }]));

  const result = await searchUsers(
    { projectKey: 'TEST' },
    { scope: 'create', permittedProjects: null },
  );

  assertDenied(result);
});

test('H-7: an unnormalised lowercase project key fails closed against an uppercase snapshot', async () => {
  // Unlike getIssueTypes/qaContainer, searchUsers does not trim or uppercase
  // projectKey; canAccessProject compares the snapshot exactly, so a case
  // mismatch is refused rather than widened into an allow.
  stubSearch(() => jsonResponse(200, []));

  const result = await searchUsers(
    { projectKey: 'test' },
    { scope: 'create', permittedProjects: ['TEST'] },
  );

  assertDenied(result);
});

test('H-7: a wildcard permittedProjects claim still allows the user search', async () => {
  stubSearch(() => jsonResponse(200, []));

  const result = await searchUsers(
    { projectKey: 'OTHER' },
    { scope: 'create', permittedProjects: '*' },
  );

  assert.equal(result.ok, true);
  assert.equal(searchCalls().length, 1);
  assert.ok(searchCalls()[0].path.includes('project=OTHER'));
});

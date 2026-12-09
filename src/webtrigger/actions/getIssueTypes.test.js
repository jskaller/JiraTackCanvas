import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetApi,
  onRequest,
  jsonResponse,
  apiCalls,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { getIssueTypes } from './getIssueTypes.js';

const CREATEMETA = '/rest/api/3/issue/createmeta/';

const TYPES = {
  issueTypes: [{ id: '10001', name: 'Task', subtask: false }],
};

function createmetaCalls() {
  return apiCalls().filter(
    (call) => call.method === 'GET'
      && call.path.startsWith(CREATEMETA)
      && call.path.endsWith('/issuetypes'),
  );
}

function stubTypes(respond) {
  onRequest(
    (request) => request.method === 'GET'
      && request.path.startsWith(CREATEMETA)
      && request.path.endsWith('/issuetypes'),
    respond,
  );
}

beforeEach(() => {
  resetApi();
  stubTypes(() => jsonResponse(200, TYPES));
});

// --- H-7: issue type enumeration is confined to permittedProjects -----------

test('H-7: an allowed project returns mapped issue types and an uppercased path', async () => {
  const result = await getIssueTypes(
    { projectKey: 'test' },
    { scope: 'create', permittedProjects: ['TEST'] },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.issueTypes, [
    { id: '10001', name: 'Task', subtask: false },
  ]);
  assert.equal(typeof result.data.issueTypes[0].id, 'string');
  assert.equal(createmetaCalls().length, 1);
  // The key is normalised before the gate and before the Jira call, so a
  // lowercase claim input cannot be used to reach a different project.
  assert.equal(createmetaCalls()[0].path, '/rest/api/3/issue/createmeta/TEST/issuetypes');
});

test('H-7: a padded lowercase key is trimmed and uppercased before the gate', async () => {
  const result = await getIssueTypes(
    { projectKey: '  test  ' },
    { scope: 'create', permittedProjects: ['TEST'] },
  );

  assert.equal(result.ok, true);
  assert.equal(createmetaCalls().length, 1);
  assert.equal(createmetaCalls()[0].path, '/rest/api/3/issue/createmeta/TEST/issuetypes');
});

function assertDenied(result) {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  // No createmeta lookup: a denied project must not be able to enumerate its
  // issue types even when a live stub would answer the request.
  assert.deepEqual(createmetaCalls(), []);
}

test('H-7: a project outside permittedProjects cannot be read', async () => {
  const result = await getIssueTypes(
    { projectKey: 'OTHER' },
    { scope: 'create', permittedProjects: ['TEST'] },
  );

  assertDenied(result);
});

test('H-7: a missing claims argument fails closed for getIssueTypes', async () => {
  const result = await getIssueTypes({ projectKey: 'TEST' });

  assertDenied(result);
});

test('H-7: a missing permittedProjects claim fails closed for getIssueTypes', async () => {
  const result = await getIssueTypes({ projectKey: 'TEST' }, { scope: 'create' });

  assertDenied(result);
});

test('H-7: a non-array permittedProjects claim fails closed for getIssueTypes', async () => {
  const result = await getIssueTypes(
    { projectKey: 'TEST' },
    { scope: 'create', permittedProjects: null },
  );

  assertDenied(result);
});

test('H-7: a wildcard permittedProjects claim still allows issue types', async () => {
  const result = await getIssueTypes(
    { projectKey: 'OTHER' },
    { scope: 'create', permittedProjects: '*' },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.issueTypes, [
    { id: '10001', name: 'Task', subtask: false },
  ]);
  assert.equal(createmetaCalls().length, 1);
  assert.equal(createmetaCalls()[0].path, '/rest/api/3/issue/createmeta/OTHER/issuetypes');
});

test('H-7: a guest with the project in permittedProjects can read issue types', async () => {
  // The scope allowlist lives in api.js (getIssueTypes is exposed to
  // guest_create); this action only enforces the project snapshot.
  const result = await getIssueTypes(
    { projectKey: 'TEST' },
    { scope: 'guest_create', permittedProjects: ['TEST'] },
  );

  assert.equal(result.ok, true);
  assert.equal(createmetaCalls().length, 1);
  assert.equal(createmetaCalls()[0].path, '/rest/api/3/issue/createmeta/TEST/issuetypes');
});

test('H-7: a 404 from an allowed project is still NOT_FOUND', async () => {
  resetApi();
  stubTypes(() => jsonResponse(404, { errorMessages: ['Project not found'] }));

  const result = await getIssueTypes(
    { projectKey: 'TEST' },
    { scope: 'create', permittedProjects: ['TEST'] },
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'NOT_FOUND');
  assert.equal(createmetaCalls().length, 1);
});

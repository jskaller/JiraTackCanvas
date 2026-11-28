import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../scripts/test-support/stubs/forge-api.mjs';
import {
  normaliseProjectKey,
  checkProjectWritable,
  resolveCanvasTicketProject,
} from './canvasProject.js';

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('keys are uppercased, trimmed, and shape-checked', () => {
  assert.equal(normaliseProjectKey('  test  '), 'TEST');
  assert.equal(normaliseProjectKey('my_proj'), 'MY_PROJ');
  assert.equal(normaliseProjectKey(''), null);
  assert.equal(normaliseProjectKey(null), null);
  assert.equal(normaliseProjectKey('has space'), null);
  assert.equal(normaliseProjectKey('1ABC'), null);
  assert.equal(normaliseProjectKey('TOOLONGPROJECTKEY'), null);
});

test('a visible project with create metadata is writable', async () => {
  onPath('/createmeta/TEST/', () => jsonResponse(200, { issueTypes: [{ id: '1' }] }));

  assert.deepEqual(await checkProjectWritable('test'), { ok: true });
  assert.deepEqual(apiCalls().map((call) => call.path), ['/rest/api/3/issue/createmeta/TEST/issuetypes']);
});

test('a 404 reads as missing-or-hidden, never as usable', async () => {
  onPath('/createmeta/NOPE/', () => jsonResponse(404, { errorMessages: ['Not found'] }));

  const result = await checkProjectWritable('NOPE');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not-found-or-hidden');
});

test('visible but not creatable is refused with the create reason', async () => {
  onPath('/createmeta/LOCKED/', () => jsonResponse(403, {}));

  const result = await checkProjectWritable('LOCKED');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-create');
});

test('a dead Jira reads as unreachable, never as usable', async () => {
  onPath('/createmeta/TEST/', () => jsonResponse(500, {}));

  const result = await checkProjectWritable('TEST');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unreachable');
  assert.equal(result.status, 500);
});

test('an unreachable project check includes the HTTP status', async () => {
  onPath('/createmeta/TEST/', () => jsonResponse(503, {}));

  const result = await resolveCanvasTicketProject('TEST');

  assert.equal(result.ok, false);
  assert.match(result.message, /HTTP 503/);
});

test('empty clears without a Jira call', async () => {
  const result = await resolveCanvasTicketProject('   ');
  assert.deepEqual(result, { ok: true, key: '' });
});

test('a bad key fails without touching Jira', async () => {
  const result = await resolveCanvasTicketProject('not a key!');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'VALIDATION_ERROR');
});

test('a blocked project fails with the specific reason', async () => {
  onPath('/rest/api/3/project/NOPE', () => jsonResponse(404, {}));

  const result = await resolveCanvasTicketProject('NOPE');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'VALIDATION_ERROR');
  assert.match(result.message, /Browse/);
});

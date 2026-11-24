import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../scripts/test-support/stubs/forge-api.mjs';
import { ensureMasterTicket, MASTER_SUMMARY } from './canvasTickets.js';

const JQL = '/rest/api/3/search/jql';

function stubGuard(key) {
  if (key) seedKvs({ 'canvasMasterTicket:TEST': { key, updatedAt: 0 } });
}

function searchResult(keys) {
  return {
    issues: keys.map((k) => ({ key: k })),
    isLast: true,
  };
}

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('a live guard skips search and create', async () => {
  stubGuard('TEST-10');
  onPath('/rest/api/3/issue/TEST-10?fields=', () => jsonResponse(200, { key: 'TEST-10' }), { method: 'GET' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { key: 'TEST-10', created: false });
  assert.ok(!apiCalls().some((c) => c.path.includes(JQL)), 'no search ran');
  assert.ok(!apiCalls().some((c) => c.method === 'POST' && c.path === '/rest/api/3/issue'), 'nothing created');
});

test('a stale guard falls back to search and repairs the guard', async () => {
  stubGuard('TEST-9');
  onPath('/rest/api/3/issue/TEST-9?fields=', () => jsonResponse(404, {}), { method: 'GET' });
  onPath(JQL, () => jsonResponse(200, searchResult(['TEST-11'])), { method: 'POST' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.equal(result.data.key, 'TEST-11');
  assert.equal(result.data.created, false);
});

test('no ticket anywhere creates one with the index label', async () => {
  onPath(JQL, () => jsonResponse(200, searchResult([])), { method: 'POST' });
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '10001', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { id: '10002', key: 'TEST-12' }), { method: 'POST' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { key: 'TEST-12', created: true });
  const create = apiCalls().find((c) => c.method === 'POST' && c.path === '/rest/api/3/issue');
  assert.ok(create, 'a ticket was created');
  assert.equal(create.body.fields.summary, MASTER_SUMMARY);
  assert.deepEqual(create.body.fields.labels, ['jiratack-canvas-index']);
  assert.equal(create.body.fields.project.key, 'TEST');
});

test('a 429 while searching fails retryable', async () => {
  onPath(JQL, () => jsonResponse(429, {}, { 'Retry-After': '30' }), { method: 'POST' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.deepEqual(result.error.details, { retryAfterSec: 30 });
});

test('a missing project key is rejected without Jira calls', async () => {
  const result = await ensureMasterTicket('');

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BAD_REQUEST');
  assert.deepEqual(apiCalls(), []);
});

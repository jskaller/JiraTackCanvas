import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { handler } from '../api.js';
import { resetApi, onRequest, onPath } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { getIssueTypes } from './getIssueTypes.js';
import { listCanvasesForUser } from './listCanvasesForUser.js';
import { getPinsForCanvasAndUrl } from './getPins.js';
import { getPriorities } from './priorities.js';
import { loadJiraTackIssue } from '../../lib/issueContext.js';
import { CREATE_CLAIMS } from '../../../scripts/test-support/fixtures.mjs';
import {
  SECRET,
  captureConsoleError,
  assertInternalContract,
} from '../../../scripts/test-support/internalErrorHelpers.mjs';

/**
 * M-1 dispatch probes: the exact api.js:280 failure mode plus representative
 * action/lib catch sites. Every raw error is forced by a throwing stub so the
 * assertion cannot pass vacuously, and the same secret must appear in the log
 * but never in the returned value.
 */

beforeEach(() => {
  resetApi();
  resetKvs();
});

function throwSecret(raw) {
  return () => { throw raw; };
}

test('M-1: api.js top-level catch returns generic copy + correlation id, not e.message', async () => {
  const raw = new Error(SECRET);
  const cap = captureConsoleError();
  let response;
  try {
    // authenticate() reads headers.authorization inside the top-level try; a
    // throwing getter reaches the catch that used to return `e.message`.
    response = await handler({
      method: 'POST',
      headers: { get authorization() { throw raw; } },
      body: JSON.stringify({ action: 'getPinsForCanvasAndUrl', payload: {} }),
    }, {});
  } finally {
    cap.restore();
  }

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.headers, { 'Content-Type': ['application/json'] });
  assert.ok(!response.body.includes(SECRET), 'no raw detail anywhere in the HTTP body');
  const parsed = JSON.parse(response.body);
  assert.equal(parsed.ok, false);
  assertInternalContract(assert, parsed.error, { calls: cap.calls, where: 'webtrigger', rawError: raw });
});

test('M-1: deliberate BAD_REQUEST responses keep their specific messages', async () => {
  const nonPost = await handler({ method: 'GET' }, {});
  assert.equal(nonPost.statusCode, 400);
  assert.deepEqual(JSON.parse(nonPost.body), {
    ok: false,
    error: { code: 'BAD_REQUEST', message: 'Only POST is supported.', details: null },
  });

  const unknown = await handler({
    method: 'POST',
    body: JSON.stringify({ action: 'notAnAction', payload: {} }),
  }, {});
  assert.equal(unknown.statusCode, 400);
  assert.equal(JSON.parse(unknown.body).error.message, 'Unknown action: notAnAction');

  const badJson = await handler({ method: 'POST', body: '{oops' }, {});
  assert.equal(badJson.statusCode, 400);
  assert.equal(JSON.parse(badJson.body).error.message, 'Request body must be valid JSON.');
});

test('M-1: getIssueTypes catch does not return the Jira failure message', async () => {
  const raw = new Error(SECRET);
  onRequest((request) => request.path.startsWith('/rest/api/3/issue/createmeta/'), throwSecret(raw));

  const cap = captureConsoleError();
  let result;
  try {
    result = await getIssueTypes({ projectKey: 'TEST' }, { scope: 'create', permittedProjects: ['TEST'] });
  } finally {
    cap.restore();
  }

  assertInternalContract(assert, result, { calls: cap.calls, where: 'getIssueTypes', rawError: raw });
  assert.ok(!JSON.stringify(result).includes('createmeta'));
});

test('M-1: listCanvasesForUser outer catch does not return the Jira failure message', async () => {
  const raw = new Error(SECRET);
  onPath('/rest/api/3/search/jql', throwSecret(raw), { method: 'POST' });

  const cap = captureConsoleError();
  let result;
  try {
    result = await listCanvasesForUser({}, { ...CREATE_CLAIMS, permittedCanvasKeys: 'all' });
  } finally {
    cap.restore();
  }

  assertInternalContract(assert, result, { calls: cap.calls, where: 'listCanvasesForUser', rawError: raw });
});

test('M-1: getPins nested catch shape keeps the generic contract', async () => {
  const { record } = await ensureCanvasRecord({ name: 'M-1 canvas' });
  const raw = new Error(SECRET);
  onPath('/rest/api/3/search/jql', throwSecret(raw), { method: 'POST' });

  const cap = captureConsoleError();
  let result;
  try {
    result = await getPinsForCanvasAndUrl(
      { canvasId: record.key, url: 'https://example.com/', all: true },
      CREATE_CLAIMS,
    );
  } finally {
    cap.restore();
  }

  // runFullScan returns { ok:false, error: <errorResult> }; api.js envelope()
  // reads result.error.code, so the nested shape must carry the generic copy.
  assert.equal(result.ok, false);
  assertInternalContract(assert, result, { calls: cap.calls, where: 'runFullScan', rawError: raw });
});

test('M-1: loadJiraTackIssue nested context shape keeps the generic contract', async () => {
  const raw = new Error(SECRET);
  onRequest((request) => request.path.startsWith('/rest/api/3/issue/'), throwSecret(raw));

  const cap = captureConsoleError();
  let result;
  try {
    result = await loadJiraTackIssue('TEST-1', CREATE_CLAIMS);
  } finally {
    cap.restore();
  }

  assert.equal(result.ok, false);
  assert.equal(result.error.ok, false);
  assert.ok(!JSON.stringify(result).includes(SECRET));
  assertInternalContract(assert, result.error, { calls: cap.calls, where: 'loadJiraTackIssue', rawError: raw });
});

test('M-1: getPriorities catch does not return the Jira failure message', async () => {
  const raw = new Error(SECRET);
  onPath('/rest/api/3/priority', throwSecret(raw));

  const cap = captureConsoleError();
  let result;
  try {
    result = await getPriorities();
  } finally {
    cap.restore();
  }

  assertInternalContract(assert, result, { calls: cap.calls, where: 'getPriorities', rawError: raw });
});

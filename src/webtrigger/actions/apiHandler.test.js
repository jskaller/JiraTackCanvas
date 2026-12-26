import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { handler } from '../api.js';
import { generateSessionJwt } from '../../lib/tokens.js';
import {
  apiCalls,
  resetApi,
  onPath,
  jsonResponse,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';

/**
 * D102: a web-trigger body is refused before `JSON.parse` when it is over the
 * 5 MiB cap or is not a string at all. The tests below are written against the
 * module's own constant (duplicated here, like the 215-char canvas ceiling in
 * canvasSeed.test.js) so a silent change to the cap fails here.
 */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

// A syntactically valid request that names a real action. If the cap ever let
// this through, the action would run and the assertions below would see it.
const BODY_PREFIX = '{"action":"attachmentLimits","payload":{"pad":"';
const BODY_SUFFIX = '"}}';

const AUD = 'ari:cloud:ecosystem::installation/stub-installation';

/** Exactly `bytes` bytes of valid JSON (ASCII only, so length === bytes). */
function bodyOfSize(bytes) {
  const padding = bytes - BODY_PREFIX.length - BODY_SUFFIX.length;
  assert.ok(padding >= 0, 'the requested size can hold the request shell');
  const body = `${BODY_PREFIX}${'x'.repeat(padding)}${BODY_SUFFIX}`;
  assert.equal(Buffer.byteLength(body, 'utf8'), bytes, 'fixture is exactly the size under test');
  return body;
}

async function signedHeaders(scope = 'create') {
  const now = Math.floor(Date.now() / 1000);
  const token = await generateSessionJwt({
    iss: 'jiratack',
    sub: 'acc-1',
    aud: AUD,
    scope,
    isAdmin: false,
    iat: now,
    exp: now + 3600,
  });
  return { authorization: `Bearer ${token}` };
}

/** A POST carrying `body`, signed unless the test is asserting the auth gate. */
async function post(body, { signed = true } = {}) {
  const req = { method: 'POST', body };
  if (signed) {
    req.headers = await signedHeaders();
    req.context = { installContext: AUD };
  }
  return handler(req, {});
}

/** The per-request console.log line api.js emits only once it has dispatched. */
function captureActionLog() {
  const original = console.log;
  const calls = [];
  console.log = (...args) => { calls.push(args); };
  return {
    actionLines: () => calls.filter((args) => String(args[0]).startsWith('[JiraTack] api action:')),
    restore: () => { console.log = original; },
  };
}

beforeEach(() => {
  resetApi();
  resetKvs();
});

test('the webtrigger handler module loads and rejects non-POST requests', async () => {
  const response = await handler({ method: 'GET' }, {});
  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).error.code, 'BAD_REQUEST');
});

test('the webtrigger handler rejects an unknown action without touching Jira', async () => {
  const response = await handler({
    method: 'POST',
    body: JSON.stringify({ action: 'notAnAction', payload: {} }),
  }, {});
  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).error.code, 'BAD_REQUEST');
});

test('a body one byte over the cap is refused with 413 before parsing or dispatch', async () => {
  const body = bodyOfSize(MAX_BODY_BYTES + 1);
  const log = captureActionLog();
  let response;
  try {
    response = await post(body);
  } finally {
    log.restore();
  }

  assert.equal(response.statusCode, 413);
  assert.deepEqual(response.headers, { 'Content-Type': ['application/json'] });
  assert.deepEqual(JSON.parse(response.body), {
    ok: false,
    error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.', details: null },
  });
  // No action ran: the action named in the body is never logged or dispatched,
  // and nothing reached Jira. The body is deliberately valid JSON, so a
  // regression in the size check would show up as a 200 here, not a parse error.
  assert.deepEqual(log.actionLines(), [], 'the action named in the oversized body never dispatched');
  assert.deepEqual(apiCalls(), [], 'no Jira request was made');
});

test('a body of exactly the cap is parsed and reaches its action', async () => {
  onPath('/rest/api/3/attachment/meta', () => jsonResponse(200, { enabled: true, uploadLimit: 10485760 }));

  const response = await post(bodyOfSize(MAX_BODY_BYTES));

  // The ceiling is inclusive: exactly 5 MiB is accepted and dispatched.
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), {
    ok: true,
    data: { enabled: true, uploadLimit: 10485760 },
  });
  assert.equal(apiCalls().length, 1, 'the action ran exactly once');
});

test('a non-string body is refused as malformed, not as oversized', async () => {
  // api.js requires a raw string to measure. An already-parsed object cannot be
  // bounded by byte length, so it is refused as a malformed request — not
  // reported as "too large", which it is not.
  const response = await handler({
    method: 'POST',
    body: { action: 'attachmentLimits', payload: {} },
  }, {});

  assert.equal(response.statusCode, 400);
  const parsed = JSON.parse(response.body);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'BAD_REQUEST');
  assert.deepEqual(apiCalls(), [], 'a non-string body is refused before any work');
});

test('the cap counts UTF-8 bytes, not characters', async () => {
  // A multi-byte body can be over the byte cap while under it in code units;
  // a `rawBody.length` check would let it through.
  const padChars = Math.ceil((MAX_BODY_BYTES + 1 - BODY_PREFIX.length - BODY_SUFFIX.length) / 3);
  const body = `${BODY_PREFIX}${'—'.repeat(padChars)}${BODY_SUFFIX}`;
  assert.ok(body.length < MAX_BODY_BYTES, 'fewer code units than the cap');
  assert.ok(Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES, 'more bytes than the cap');

  const response = await handler({ method: 'POST', body }, {});

  assert.equal(response.statusCode, 413);
  assert.equal(JSON.parse(response.body).error.code, 'PAYLOAD_TOO_LARGE');
  assert.deepEqual(apiCalls(), []);
});

test('an empty body is not a size refusal', async () => {
  // The size gate runs on `(req.body) || '{}'`, so an empty body falls through
  // to the action check rather than being reported as too large.
  const response = await handler({ method: 'POST', body: '' }, {});

  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).error.message, 'Missing action.');
});

test('the removed universal scope is refused by the action allowlists', async () => {
  const headers = await signedHeaders('universal');
  const response = await handler({
    method: 'POST',
    body: JSON.stringify({ action: 'attachmentLimits', payload: {} }),
    headers,
    context: { installContext: AUD },
  }, {});

  assert.equal(response.statusCode, 403);
  assert.equal(JSON.parse(response.body).error.code, 'INSUFFICIENT_SCOPE');
  assert.deepEqual(apiCalls(), [], 'a universal-scope session must not reach Jira');
});

test('S2-06: action errors use the Part 9 HTTP status, not a forced 200', async () => {
  const headers = await signedHeaders();
  // Signed but without a permittedProjects claim: getIssueTypes fails closed
  // with INSUFFICIENT_SCOPE, which must arrive as HTTP 403.
  const response = await handler({
    method: 'POST',
    body: JSON.stringify({ action: 'getIssueTypes', payload: { projectKey: 'TEST' } }),
    headers,
    context: { installContext: AUD },
  }, {});

  assert.equal(response.statusCode, 403);
  assert.equal(JSON.parse(response.body).error.code, 'INSUFFICIENT_SCOPE');
});

test('a small body still reaches its action', async () => {
  onPath('/rest/api/3/attachment/meta', () => jsonResponse(200, { enabled: true, uploadLimit: 5242880 }));
  const log = captureActionLog();
  let response;
  try {
    response = await post(JSON.stringify({ action: 'attachmentLimits', payload: {} }));
  } finally {
    log.restore();
  }

  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), {
    ok: true,
    data: { enabled: true, uploadLimit: 5242880 },
  });
  const calls = apiCalls();
  assert.equal(calls.length, 1);
  assert.match(calls[0].path, /\/rest\/api\/3\/attachment\/meta$/);
  assert.deepEqual(log.actionLines(), [['[JiraTack] api action: attachmentLimits']]);
});

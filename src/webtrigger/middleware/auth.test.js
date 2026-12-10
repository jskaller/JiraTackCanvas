import assert from 'node:assert/strict';
import { test } from 'node:test';

import { authenticate } from './auth.js';
import { handler } from '../api.js';
import { generateSessionJwt } from '../../lib/tokens.js';
import { apiCalls, jsonResponse, onPath } from '../../../scripts/test-support/stubs/forge-api.mjs';

/**
 * M-2 regression probes: `authenticate` used to compare `claims.aud` with the
 * installation ARI only when BOTH were present (`if (expectedAud && claims.aud
 * && claims.aud !== expectedAud)`), so a token with no `aud`, a falsy `aud`, or
 * a request whose installation context could not be resolved passed as an
 * unrestricted session. D99 makes the audience mandatory on both sides.
 *
 * The `@forge/api` stub's getAppContext() exposes `installContext` but no
 * `installationAri`, so expectedAudience() always falls through to
 * `(req && req.context) || context` and then `installContext || installationId`.
 * Every token below is a real HS256 JWT minted with generateSessionJwt(), so
 * the only thing under test is the audience check, not the signature check.
 */

const AUD = 'ari:cloud:ecosystem::installation/this-installation';
const OTHER_AUD = 'ari:cloud:ecosystem::installation/other-installation';
const IAT = Math.floor(Date.now() / 1000);
const EXP = IAT + 8 * 60 * 60;
const UNAVAILABLE_LOG = '[JiraTack] Installation audience unavailable for this request.';
const AUD_DENIAL = 'Session token audience is missing or does not match this installation.';

function claims(overrides = {}) {
  return {
    iss: 'jiratack',
    sub: 'account-1',
    aud: AUD,
    scope: 'create',
    isAdmin: false,
    iat: IAT,
    exp: EXP,
    ...overrides,
  };
}

function noAudClaims() {
  const payload = claims();
  delete payload.aud;
  return payload;
}

/**
 * `audienceSource` chooses which installation-audience source the middleware
 * resolves:
 *   'reqContext' -> req.context.installContext
 *   'reqContextId' -> req.context.installationId
 *   'contextArg' -> context.installationId (the fallback)
 *   'emptyArg'   -> context {} (no value)
 *   'noContext'  -> no context argument at all (no value)
 */
async function makeRequest(payload = claims(), audienceSource = 'reqContext') {
  const token = await generateSessionJwt(payload);
  const req = {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: '{}',
  };
  let context;
  if (audienceSource === 'reqContext') {
    req.context = { installContext: AUD };
  } else if (audienceSource === 'reqContextId') {
    req.context = { installationId: AUD };
  } else if (audienceSource === 'contextArg') {
    context = { installationId: AUD };
  } else if (audienceSource === 'emptyArg') {
    context = {};
  }
  return { req, context, token };
}

function captureConsoleError() {
  const original = console.error;
  const calls = [];
  console.error = (...args) => { calls.push(args); };
  return {
    calls,
    restore() { console.error = original; },
  };
}

function assertTokenInvalid(result) {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
  assert.ok(!('claims' in result), 'a denied request must not return claims');
}

// ---------------------------------------------------------------------------
// (a) The exact M-2 failure mode: no `aud` claim at all.
// ---------------------------------------------------------------------------

test('M-2: a signed, unexpired JWT with no aud claim is not an unrestricted session', async () => {
  const { req, context } = await makeRequest(noAudClaims());
  const cap = captureConsoleError();
  let result;
  try {
    // The scope allowlist is satisfied, so only the audience can cause denial.
    result = await authenticate(req, context, ['create']);
  } finally {
    cap.restore();
  }

  assertTokenInvalid(result);
  assert.equal(result.error.message, AUD_DENIAL);
  // A client-side missing `aud` is a normal denial, not a server-side fault.
  assert.ok(!cap.calls.some((args) => args.includes(UNAVAILABLE_LOG)));
});

test('M-2: the audience check runs before the scope allowlist', async () => {
  const { req, context } = await makeRequest(noAudClaims());
  // 'view' is not in the claims' scope; on the old code this yielded
  // INSUFFICIENT_SCOPE because the missing aud was allowed to fall through.
  const result = await authenticate(req, context, ['view']);
  assertTokenInvalid(result);
  assert.equal(result.error.message, AUD_DENIAL);
});

// ---------------------------------------------------------------------------
// (b) Absent / unknown / malformed audience shapes.
// ---------------------------------------------------------------------------

const badAudiences = [
  ['empty string', ''],
  ['null', null],
  ['number', 123],
  ['array', []],
  ['array containing the right installation', [AUD]],
  ['unknown installation', OTHER_AUD],
];

for (const [label, aud] of badAudiences) {
  test(`M-2: aud = ${label} is denied with TOKEN_INVALID`, async () => {
    const { req, context } = await makeRequest(claims({ aud }));
    const result = await authenticate(req, context, ['create']);
    assertTokenInvalid(result);
    assert.equal(result.error.message, AUD_DENIAL);
  });
}

// ---------------------------------------------------------------------------
// (c) Unknown installation audience resolved on the server side.
// ---------------------------------------------------------------------------

for (const [label, source] of [['no context argument', 'noContext'], ['empty context object', 'emptyArg']]) {
  test(`M-2: ${label} denies even a perfectly valid aud and logs the server-side fault`, async () => {
    const { req, context } = await makeRequest(claims(), source);
    const cap = captureConsoleError();
    let result;
    try {
      result = await authenticate(req, context, undefined);
    } finally {
      cap.restore();
    }

    assertTokenInvalid(result);
    assert.equal(result.error.message, AUD_DENIAL);
    assert.ok(cap.calls.some((args) => args.includes(UNAVAILABLE_LOG)),
      'expected the installation-audience diagnostic in the server log');
  });
}

// ---------------------------------------------------------------------------
// (d) Happy paths and neighbouring denial paths must be unchanged.
// ---------------------------------------------------------------------------

test('valid aud matching req.context.installContext returns the claims', async () => {
  const { req, context } = await makeRequest(claims(), 'reqContext');
  const result = await authenticate(req, context, ['create']);
  assert.equal(result.ok, true);
  assert.equal(result.claims.aud, AUD);
  assert.equal(result.claims.scope, 'create');
  assert.equal(result.error, undefined);
});

test('valid aud still works through the context.installationId fallback', async () => {
  const { req, context } = await makeRequest(claims(), 'contextArg');
  const result = await authenticate(req, context, ['create']);
  assert.equal(result.ok, true);
  assert.equal(result.claims.aud, AUD);
});

test('req.context.installationId is also a valid audience source', async () => {
  const { req, context } = await makeRequest(claims(), 'reqContextId');
  const result = await authenticate(req, context, ['create']);
  assert.equal(result.ok, true);
  assert.equal(result.claims.aud, AUD);
});

test('req.context.installContext takes precedence over the context argument', async () => {
  const { req } = await makeRequest(claims(), 'reqContext');
  const context = { installContext: OTHER_AUD, installationId: OTHER_AUD };
  const result = await authenticate(req, context, ['create']);
  assert.equal(result.ok, true);
  assert.equal(result.claims.aud, AUD);
});

test('scope allowlist still yields INSUFFICIENT_SCOPE for a valid-aud token', async () => {
  const { req, context } = await makeRequest(claims(), 'reqContext');
  const result = await authenticate(req, context, ['view']);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.equal(result.error.message, 'Token scope does not allow this action.');
});

test('an expired signature still yields TOKEN_EXPIRED', async () => {
  const { req, context } = await makeRequest(claims({ iat: IAT - 7200, exp: IAT - 1 }));
  const result = await authenticate(req, context, ['create']);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_EXPIRED');
  assert.equal(result.error.message, 'Session token has expired.');
});

test('a missing or malformed Authorization header still yields TOKEN_INVALID', async () => {
  for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: 'Bearer ' }]) {
    const result = await authenticate({ headers, context: { installContext: AUD } }, undefined, ['create']);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'TOKEN_INVALID');
  }
});

test('an invalid signature still yields TOKEN_INVALID', async () => {
  const result = await authenticate(
    { headers: { authorization: 'Bearer not.a.jwt' }, context: { installContext: AUD } },
    undefined,
    ['create'],
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
  assert.equal(result.error.message, 'Session token is invalid.');
});

// ---------------------------------------------------------------------------
// (e) The middleware is wired into web-trigger dispatch (api.js authed()).
// ---------------------------------------------------------------------------

onPath('/rest/api/3/attachment/meta', () => jsonResponse(200, { enabled: true, uploadLimit: 42 }));

function actionRequest(token, context = {}) {
  return {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    context: { installContext: AUD },
    body: JSON.stringify({ action: 'attachmentLimits', payload: {} }),
  };
}

test('M-2 via handler: a no-aud token is refused with 401 before any action runs', async () => {
  const { token } = await makeRequest(noAudClaims());
  const before = apiCalls().length;
  const response = await handler(actionRequest(token), {});

  assert.equal(response.statusCode, 401);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'TOKEN_INVALID');
  assert.equal(body.error.message, AUD_DENIAL);
  assert.equal(apiCalls().length, before, 'the action must not reach Jira');
});

test('handler: a valid-aud token reaches the action', async () => {
  const { token } = await makeRequest(claims());
  const response = await handler(actionRequest(token), {});

  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true);
  assert.deepEqual(body.data, { enabled: true, uploadLimit: 42 });
});

test('M-2 via handler: an aud for another installation is refused with 401', async () => {
  const { token } = await makeRequest(claims({ aud: OTHER_AUD }));
  const before = apiCalls().length;
  const response = await handler(actionRequest(token), {});

  assert.equal(response.statusCode, 401);
  assert.equal(JSON.parse(response.body).error.code, 'TOKEN_INVALID');
  assert.equal(apiCalls().length, before, 'the action must not reach Jira');
});

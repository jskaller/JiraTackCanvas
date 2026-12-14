import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

import { resetKvs, seedKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { exchangeToken } from './exchangeToken.js';
import { getSigningSecret } from '../../lib/tokens.js';
import { authenticate } from '../middleware/auth.js';
import { handler } from '../api.js';

/**
 * M-12 / D107: the user-token branch used to read `userRecord.scope || 'create'`.
 * A record whose scope was missing — or was a value no issuer grants — was
 * exchanged for a write-capable session. The fix accepts exactly `create` or
 * `view` and mints `view` for everything else.
 *
 * These tests assert the *minted* scope in both places it is consumed: the
 * response body (rendering) and the signed JWT (what every write re-checks), so
 * a body-only fix cannot pass.
 */
const TOKEN = 'd'.repeat(64);
const NOW = Date.now();
const SESSION_TTL_SECONDS = 8 * 60 * 60;

function userRecord(overrides = {}) {
  return {
    userId: 'acc-user',
    installationId: 'inst-1',
    scope: 'create',
    isAdmin: false,
    issuedAt: NOW,
    expiresAt: NOW + 24 * 60 * 60 * 1000,
    revoked: false,
    permittedProjectsJson: '["TEST"]',
    permittedCanvasKeysJson: '["KAN-1", "KAN-2"]',
    ...overrides,
  };
}

/** A record that omits `scope` entirely, rather than setting it to undefined. */
function recordWithoutScope(overrides = {}) {
  const record = userRecord(overrides);
  delete record.scope;
  assert.equal('scope' in record, false, 'fixture really has no scope key');
  return record;
}

const CANVAS_TOKEN = 'e'.repeat(64);

function canvasRecord(overrides = {}) {
  return {
    canvasKey: 'KAN-90',
    canvasName: 'Shopify + Example.com',
    userId: 'acc-1',
    installationId: 'inst-1',
    scope: 'create',
    isAdmin: false,
    issuedAt: NOW,
    expiresAt: NOW + 24 * 60 * 60 * 1000,
    revoked: false,
    permittedProjectsJson: '["TEST"]',
    ...overrides,
  };
}

/** A canvas record that omits `scope` entirely. */
function canvasRecordWithoutScope(overrides = {}) {
  const record = canvasRecord(overrides);
  delete record.scope;
  assert.equal('scope' in record, false, 'fixture really has no scope key');
  return record;
}

// The signer caches its secret in process memory, so ask it rather than the
// store: a KVS reset between tests clears the record but not the promise.
async function claimsOf(sessionJwt) {
  const secret = await getSigningSecret();
  return jwt.verify(sessionJwt, secret);
}

beforeEach(() => {
  resetKvs();
  resetApi();
  onPath('/rest/api/3/user', () => jsonResponse(200, { displayName: 'Reviewer', emailAddress: 'r@example.com' }));
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://stub.atlassian.net' }));
});

test('a user token with scope "create" still mints create', async () => {
  seedKvs({ [`userTokens:${TOKEN}`]: userRecord({ scope: 'create' }) });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'create');
  assert.equal((await claimsOf(result.data.sessionJwt)).scope, 'create');
});

test('a user token with scope "view" mints view', async () => {
  seedKvs({ [`userTokens:${TOKEN}`]: userRecord({ scope: 'view' }) });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'view');
  assert.equal((await claimsOf(result.data.sessionJwt)).scope, 'view');
});

// The finding: pre-fix this minted `create`, handing write access to a record
// that says nothing about granting it.
test('a user token record with no scope mints view, never create', async () => {
  seedKvs({ [`userTokens:${TOKEN}`]: recordWithoutScope() });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'view');
  assert.equal((await claimsOf(result.data.sessionJwt)).scope, 'view');
});

for (const scope of ['universal', 'guest_create', '', null, 123]) {
  test(`a user token record with scope ${JSON.stringify(scope)} mints view`, async () => {
    seedKvs({ [`userTokens:${TOKEN}`]: userRecord({ scope }) });

    const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.scope, 'view');
    assert.equal((await claimsOf(result.data.sessionJwt)).scope, 'view');
  });
}

// A `guest_create` value on a user-token record must not be mistaken for the
// guest path: it is a foreign scope here, so it mints view and none of the
// guest fields (pairing, canvas confinement, sponsor identity) may leak in.
test('a guest_create scope on a user token grants no guest semantics', async () => {
  seedKvs({
    [`userTokens:${TOKEN}`]: userRecord({
      scope: 'guest_create',
      issuer: 'acc-sponsor',
      guestName: 'Not A Guest',
      guestEmail: 'guest@example.com',
      permittedCanvasKeys: ['KAN-7'],
      canvasAccess: [{ key: 'KAN-7', name: 'Guarded canvas' }],
    }),
  });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: { 'user-agent': 'test-agent' } });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'view');
  assert.equal(result.data.isAdmin, false);
  assert.equal(result.data.pairingId, undefined);
  assert.equal(result.data.guestId, undefined);
  assert.equal(result.data.issuer, undefined);
  assert.equal(result.data.guestName, undefined);
  assert.equal(result.data.canvasAccess, undefined);
  // Confinement comes from this record's own key list, never the guest array.
  assert.deepEqual(result.data.permittedCanvasKeys, ['KAN-1', 'KAN-2']);

  const claims = await claimsOf(result.data.sessionJwt);
  assert.equal(claims.scope, 'view');
  assert.equal(claims.pairingId, undefined);
  assert.equal(claims.guestId, undefined);
  assert.equal(claims.issuer, undefined);
  assert.deepEqual(claims.permittedCanvasKeys, ['KAN-1', 'KAN-2']);
  assert.equal(claims.isAdmin, false);
  assert.equal(claims.qaAvailable, false);
});

// Fail-closed must not change anything else about the session: same identity,
// permissions and lifetime as a record that legitimately says `create`.
test('failing closed changes only the scope, not the rest of the session', async () => {
  seedKvs({ [`userTokens:${TOKEN}`]: userRecord({ scope: 'create' }) });
  const withCreate = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(withCreate.ok, true, JSON.stringify(withCreate));

  resetKvs();
  seedKvs({ [`userTokens:${TOKEN}`]: recordWithoutScope() });
  const withoutScope = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(withoutScope.ok, true, JSON.stringify(withoutScope));

  const { sessionJwt, expiresAt, scope, ...withCreateRest } = withCreate.data;
  const { sessionJwt: missingJwt, expiresAt: missingExpiresAt, scope: missingScope, ...withoutScopeRest } = withoutScope.data;

  assert.equal(missingScope, 'view');
  assert.deepEqual(withoutScopeRest, withCreateRest, 'every field except scope is identical to the create record');

  // Explicitly pin the shape the extension reads, rather than relying on the
  // deep-equal alone (which would still pass if both sides lost a field).
  assert.deepEqual(withoutScopeRest.permittedProjects, ['TEST']);
  assert.deepEqual(withoutScopeRest.permittedCanvasKeys, ['KAN-1', 'KAN-2']);
  assert.equal(withoutScopeRest.isAdmin, false);
  assert.equal(withoutScopeRest.accountId, 'acc-user');
  assert.equal(withoutScopeRest.displayName, 'Reviewer');
  assert.equal(withoutScopeRest.canvasId, null);
  assert.equal(withoutScopeRest.canvasName, null);
  assert.equal(typeof withoutScopeRest.apiUrl, 'string');
  assert.equal(typeof withoutScopeRest.sdkUrl, 'string');
  assert.equal(typeof withoutScopeRest.currentSdkVersion, 'string');
  assert.equal(typeof missingExpiresAt, 'number');

  const claims = await claimsOf(missingJwt);
  assert.equal(claims.exp - claims.iat, SESSION_TTL_SECONDS, 'lifetime is unchanged');
  assert.equal(missingExpiresAt, claims.exp * 1000, 'the body expiry matches the claim');
  assert.equal(claims.sub, 'acc-user');
  assert.equal(claims.aud, 'inst-1');
  assert.equal(claims.canvasId, undefined);
});

// The point of minting view is the write gate: api.js passes this exact list
// for every write action (createIssue, updateIssue, updatePinPosition, the QA
// writes) and refuses anything not on it. Pre-fix a scope-less record minted
// `create` (user branch) or signed no scope at all (canvas branch), so these
// sessions reached or bricked the write path instead of being read-only.
const WRITE_SCOPES = ['create', 'universal', 'guest_create'];
const READ_SCOPES = ['create', 'view', 'universal', 'guest_create'];

/** Gate a freshly minted session the way api.js does for one action. */
function gateAs(apiWouldDo) {
  return async (sessionJwt) => authenticate(
    { headers: { authorization: `Bearer ${sessionJwt}` } },
    { installContext: 'inst-1' },
    apiWouldDo,
  );
}

// D107 clamps the canvas-token branch the same way. It matters more here than
// on the user branch because this branch wrote `record.scope` straight into the
// claim and the body: a record without one signed a session with *no* scope
// claim at all, which no gate lists but which the non-guest checks treat as a
// normal user (`canAccessCanvas` only special-cases `guest_create`).
test('a canvas token with scope "create" still mints create', async () => {
  seedKvs({ [`canvasTokens:${CANVAS_TOKEN}`]: canvasRecord({ scope: 'create' }) });

  const result = await exchangeToken({ canvasToken: CANVAS_TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'create');
  assert.equal((await claimsOf(result.data.sessionJwt)).scope, 'create');
});

test('a canvas token with scope "view" mints view', async () => {
  seedKvs({ [`canvasTokens:${CANVAS_TOKEN}`]: canvasRecord({ scope: 'view' }) });

  const result = await exchangeToken({ canvasToken: CANVAS_TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'view');
  assert.equal((await claimsOf(result.data.sessionJwt)).scope, 'view');
});

test('a canvas token record with no scope mints view, never an absent claim', async () => {
  seedKvs({ [`canvasTokens:${CANVAS_TOKEN}`]: canvasRecordWithoutScope() });

  const result = await exchangeToken({ canvasToken: CANVAS_TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'view');
  const claims = await claimsOf(result.data.sessionJwt);
  assert.equal(claims.scope, 'view');
  // Pre-fix the claim was `undefined` (jsonwebtoken omits it), so this is the
  // assertion that distinguishes "clamped" from "field dropped".
  assert.equal('scope' in claims, true, 'the claim is present');
});

for (const scope of ['universal', '', null]) {
  test(`a canvas token record with scope ${JSON.stringify(scope)} mints view`, async () => {
    seedKvs({ [`canvasTokens:${CANVAS_TOKEN}`]: canvasRecord({ scope }) });

    const result = await exchangeToken({ canvasToken: CANVAS_TOKEN }, { headers: {} });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.data.scope, 'view');
    assert.equal((await claimsOf(result.data.sessionJwt)).scope, 'view');
  });
}

// `guest_create` is not a canvas session at all: a bare record is refused by the
// invite branch (a guest invite is only usable as a composite, D113), and a
// malformed composite falls through to the canvas branch's own guard. Neither
// may be clamped into a minted session.
test('a guest_create canvas record is refused, never minted as view', async () => {
  seedKvs({ [`canvasTokens:${CANVAS_TOKEN}`]: canvasRecord({ scope: 'guest_create' }) });
  const bare = await exchangeToken({ canvasToken: CANVAS_TOKEN }, { headers: {} });
  assert.equal(bare.ok, false, JSON.stringify(bare));
  assert.equal(bare.error.code, 'TOKEN_INVALID');
  assert.equal(bare.data, undefined);
  assert.match(bare.error.message, /installer link/i);

  resetKvs();
  // A malformed composite skips the invite branch, so the record reaches the
  // canvas branch and its explicit `guest_create` guard.
  const malformedComposite = `${CANVAS_TOKEN}.${'b'.repeat(8)}`;
  seedKvs({ [`canvasTokens:${malformedComposite}`]: canvasRecord({ scope: 'guest_create' }) });
  const viaGuard = await exchangeToken({ canvasToken: malformedComposite }, { headers: {} });
  assert.equal(viaGuard.ok, false, JSON.stringify(viaGuard));
  assert.equal(viaGuard.error.code, 'TOKEN_INVALID');
  assert.match(viaGuard.error.message, /installer link/i);
  assert.equal(viaGuard.data, undefined);
});

test('failing closed on the canvas branch changes only the scope', async () => {
  seedKvs({ [`canvasTokens:${CANVAS_TOKEN}`]: canvasRecord({ scope: 'create' }) });
  const withCreate = await exchangeToken({ canvasToken: CANVAS_TOKEN }, { headers: {} });
  assert.equal(withCreate.ok, true, JSON.stringify(withCreate));

  resetKvs();
  seedKvs({ [`canvasTokens:${CANVAS_TOKEN}`]: canvasRecordWithoutScope() });
  const withoutScope = await exchangeToken({ canvasToken: CANVAS_TOKEN }, { headers: {} });
  assert.equal(withoutScope.ok, true, JSON.stringify(withoutScope));

  const { sessionJwt, expiresAt, scope, ...withCreateRest } = withCreate.data;
  const { sessionJwt: missingJwt, expiresAt: missingExpiresAt, scope: missingScope, ...withoutScopeRest } = withoutScope.data;

  assert.equal(missingScope, 'view');
  assert.deepEqual(withoutScopeRest, withCreateRest, 'every field except scope is identical to the create record');
  assert.equal(withoutScopeRest.canvasId, 'KAN-90');
  assert.equal(withoutScopeRest.canvasName, 'Shopify + Example.com');
  assert.deepEqual(withoutScopeRest.permittedProjects, ['TEST']);
  assert.equal(withoutScopeRest.isAdmin, false);
  assert.equal(withoutScopeRest.accountId, 'acc-1');

  const claims = await claimsOf(missingJwt);
  assert.equal(claims.canvasId, 'KAN-90');
  assert.equal(claims.canvasName, 'Shopify + Example.com');
  assert.deepEqual(claims.permittedProjects, ['TEST']);
  assert.equal(claims.exp - claims.iat, SESSION_TTL_SECONDS);
  assert.equal(missingExpiresAt, claims.exp * 1000);
  assert.equal(claims.scope, 'view');
});

// The canvas branch is the other half of the same write gate: a canvas token
// that never said `create` must not reach a write action.
test('a scope-less canvas session is refused by the write gate', async () => {
  seedKvs({ [`canvasTokens:${CANVAS_TOKEN}`]: canvasRecordWithoutScope() });
  const exchange = await exchangeToken({ canvasToken: CANVAS_TOKEN }, { headers: {} });
  assert.equal(exchange.ok, true, JSON.stringify(exchange));

  const writeGate = await gateAs(WRITE_SCOPES)(exchange.data.sessionJwt);
  assert.equal(writeGate.ok, false, JSON.stringify(writeGate));
  assert.equal(writeGate.error.code, 'INSUFFICIENT_SCOPE');

  const readGate = await gateAs(READ_SCOPES)(exchange.data.sessionJwt);
  assert.equal(readGate.ok, true, JSON.stringify(readGate));
  assert.equal(readGate.claims.scope, 'view');
});

test('a session minted without a scope is refused by the write gate', async () => {
  seedKvs({ [`userTokens:${TOKEN}`]: recordWithoutScope() });
  const exchange = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(exchange.ok, true, JSON.stringify(exchange));

  const writeGate = await gateAs(WRITE_SCOPES)(exchange.data.sessionJwt);
  assert.equal(writeGate.ok, false);
  assert.equal(writeGate.error.code, 'INSUFFICIENT_SCOPE');

  // Fail closed, not fail dead: the session is still a usable read session.
  const readGate = await gateAs(READ_SCOPES)(exchange.data.sessionJwt);
  assert.equal(readGate.ok, true, JSON.stringify(readGate));
  assert.equal(readGate.claims.scope, 'view');
});

test('a session minted from a create record is still accepted by the write gate', async () => {
  seedKvs({ [`userTokens:${TOKEN}`]: userRecord({ scope: 'create' }) });
  const exchange = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(exchange.ok, true, JSON.stringify(exchange));

  const writeGate = await gateAs(WRITE_SCOPES)(exchange.data.sessionJwt);
  assert.equal(writeGate.ok, true, JSON.stringify(writeGate));
  assert.equal(writeGate.claims.scope, 'create');
});

/**
 * The extension reaches exchangeToken through the api webtrigger, so prove the
 * minted value survives the dispatcher too — the action-level tests above would
 * still pass if the handler rebuilt the payload or dropped a field.
 */
async function dispatch(canvasToken) {
  const response = await handler({
    method: 'POST',
    body: JSON.stringify({ action: 'exchangeToken', payload: { canvasToken } }),
  }, {});
  return { statusCode: response.statusCode, body: JSON.parse(response.body) };
}

test('a create user token exchanged through the dispatcher carries create', async () => {
  seedKvs({ [`userTokens:${TOKEN}`]: userRecord({ scope: 'create' }) });

  const { statusCode, body } = await dispatch(TOKEN);

  assert.equal(statusCode, 200, JSON.stringify(body));
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.equal(body.data.scope, 'create');
  assert.equal((await claimsOf(body.data.sessionJwt)).scope, 'create');
});

test('a scope-less user token exchanged through the dispatcher carries view', async () => {
  seedKvs({ [`userTokens:${TOKEN}`]: recordWithoutScope() });

  const { statusCode, body } = await dispatch(TOKEN);

  assert.equal(statusCode, 200, JSON.stringify(body));
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.equal(body.data.scope, 'view');
  assert.equal((await claimsOf(body.data.sessionJwt)).scope, 'view');
});

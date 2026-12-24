import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

import { readKvs, resetKvs, seedKvs, kvsKeys, kvsStats } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { apiCalls, resetApi, onPath, jsonResponse, unmatchedRequests } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { exchangeToken } from './exchangeToken.js';
import { rememberGuestDeviceInvite } from '../../lib/guestCodes.js';
import { resetSponsorProfileCache } from '../../lib/sponsorProfile.js';
import { getSigningSecret } from '../../lib/tokens.js';
import { displayNameCacheSize } from '../../lib/displayNameCache.js';

const TOKEN = 'a'.repeat(64);
const GUEST_INSTALL = 'b'.repeat(32);
const GUEST_BINDING = '1'.repeat(64);
// A guest invite is only usable as a composite (D113).
const GUEST_TOKEN = `${TOKEN}.${GUEST_INSTALL}`;
const NOW = Date.now();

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
    permittedCanvasKeysJson: '["KAN-90"]',
    ...overrides,
  };
}

// The signer caches the secret in memory, so ask it rather than the store (a
// reset between tests clears the record but not the module's promise).
async function claimsOf(sessionJwt) {
  const secret = await getSigningSecret();
  return jwt.verify(sessionJwt, secret);
}

beforeEach(() => {
  resetKvs();
  resetApi();
  resetSponsorProfileCache();
  onPath('/rest/api/3/user', () => jsonResponse(200, { displayName: 'Reviewer', emailAddress: 'r@example.com' }));
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://stub.atlassian.net' }));
});

/**
 * Every surface depends on this path: a canvas token becomes a session whose
 * claims decide what the overlay may read and write. It had no tests.
 */
test('a canvas token mints a session carrying its scope and permissions', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: canvasRecord() });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true);
  assert.equal(result.data.scope, 'create');
  assert.equal(result.data.canvasName, 'Shopify + Example.com');
  assert.equal(result.data.isAdmin, false);
  assert.deepEqual(result.data.permittedProjects, ['TEST']);

  const claims = await claimsOf(result.data.sessionJwt);
  assert.equal(claims.scope, 'create');
  assert.equal(claims.canvasName, 'Shopify + Example.com');
  assert.equal(claims.isAdmin, false);
  assert.deepEqual(claims.permittedProjects, ['TEST']);
  assert.ok(claims.exp > claims.iat);
});

test('a user token mints a session with no canvas and its permitted canvases', async () => {
  seedKvs({
    [`userTokens:${TOKEN}`]: {
      userId: 'acc-2',
      installationId: 'inst-1',
      scope: 'universal',
      isAdmin: true,
      issuedAt: NOW,
      expiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
      permittedProjectsJson: '*',
      permittedCanvasKeysJson: '["KAN-1", "KAN-2"]',
    },
  });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true);
  assert.equal(result.data.canvasId, null);
  assert.equal(result.data.isAdmin, true);

  const claims = await claimsOf(result.data.sessionJwt);
  assert.deepEqual(claims.permittedCanvasKeys, ['KAN-1', 'KAN-2']);
  assert.equal(claims.isAdmin, true);
  assert.equal(claims.canvasName, undefined);
  assert.equal(claims.qaAvailable, false);
});

test('a user token carries the QA claim only when enabled and explicitly allowed', async () => {
  seedKvs({
    [`userTokens:${TOKEN}`]: {
      userId: 'acc-2',
      installationId: 'inst-1',
      scope: 'universal',
      isAdmin: false,
      issuedAt: NOW,
      expiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
      permittedProjectsJson: '*',
      permittedCanvasKeysJson: '["KAN-1"]',
    },
    installationConfig: {
      qaPackEnabled: true,
      qaAllowedUsers: [{ accountId: 'acc-2', displayName: 'Allowed user' }],
    },
  });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(result.ok, true);
  assert.equal(result.data.qaAvailable, true);
  assert.equal((await claimsOf(result.data.sessionJwt)).qaAvailable, true);
});

test('a user token outside the QA allowlist has no QA claim even when the pack is enabled', async () => {
  seedKvs({
    [`userTokens:${TOKEN}`]: {
      userId: 'acc-not-listed',
      installationId: 'inst-1',
      scope: 'universal',
      isAdmin: false,
      issuedAt: NOW,
      expiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
      permittedProjectsJson: '*',
      permittedCanvasKeysJson: '["KAN-1"]',
    },
    installationConfig: {
      qaPackEnabled: true,
      qaAllowedUsers: [{ accountId: 'acc-2', displayName: 'Allowed user' }],
    },
  });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(result.ok, true);
  assert.equal(result.data.qaAvailable, false);
  assert.equal((await claimsOf(result.data.sessionJwt)).qaAvailable, false);
});

test('a revoked token is refused', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: canvasRecord({ revoked: true }) });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
});

test('an expired token says so instead of failing to sign', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: canvasRecord({ expiresAt: NOW - 1000 }) });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_EXPIRED');
});

test('a malformed token never reaches the KV store', async () => {
  const result = await exchangeToken({ canvasToken: 'NOT-HEX-💥' }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
});

test('a guest invitation mints a confined guest session', async () => {
  seedKvs({
    [`canvasTokens:${TOKEN}`]: {
      scope: 'guest_create',
      guestName: 'Guest Reviewer',
      guestEmail: 'guest@example.com',
      issuer: 'acc-issuer',
      installationId: 'inst-1',
      permittedProjectsJson: '*',
      permittedCanvasKeys: ['KAN-7'],
      canvasAccess: [{ key: 'KAN-7', name: 'Guarded canvas' }],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
    },
  });

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: { 'user-agent': 'test-agent' } });

  assert.equal(result.ok, true);
  assert.equal(result.data.scope, 'guest_create');
  assert.equal(result.data.isAdmin, false);
  assert.equal(result.data.guestName, 'Guest Reviewer');

  const claims = await claimsOf(result.data.sessionJwt);
  assert.equal(claims.scope, 'guest_create');
  assert.equal(claims.isAdmin, false);
  assert.deepEqual(claims.permittedCanvasKeys, ['KAN-7']);
  assert.deepEqual(result.data.canvasAccess, [{ key: 'KAN-7', name: 'Guarded canvas' }]);
});

test('an invitation without a named reviewer is refused with a clear message', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: canvasRecord({ scope: 'guest_create' }) });

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
  assert.match(result.error.message, /out of date/i);
});

test('an unknown token is refused', async () => {
  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
  assert.deepEqual(unmatchedRequests(), []);
});

// D47: the exchange is the only moment the server knows both who is present
// and that they are still running, so it is where the usage meter is fed.
test('a successful exchange records the user as active, and a failure does not', async () => {
  seedKvs({
    [`userTokens:${TOKEN}`]: {
      userId: 'acc-2',
      installationId: 'inst-1',
      scope: 'create',
      isAdmin: false,
      issuedAt: NOW,
      expiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
      permittedProjectsJson: '*',
      permittedCanvasKeysJson: '"all"',
    },
  });

  const ok = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(ok.ok, true);
  assert.ok(readKvs('meterActive:user:acc-2'));

  resetKvs();
  const refused = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(refused.ok, false);
  assert.equal(readKvs('meterActive:user:acc-2'), undefined);
});

test('a guest heartbeat is keyed by the guest, not the sponsor', async () => {
  seedKvs({
    [`canvasTokens:${TOKEN}`]: {
      scope: 'guest_create',
      guestName: 'Guest Reviewer',
      guestEmail: 'guest@example.com',
      issuer: 'acc-issuer',
      bindingId: 'binding-jane',
      installationId: 'inst-1',
      permittedProjectsJson: '*',
      permittedCanvasKeys: ['KAN-7'],
      canvasAccess: [{ key: 'KAN-7', name: 'Guarded canvas' }],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
    },
  });

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: { 'user-agent': 'test-agent' } });
  assert.equal(result.ok, true);
  assert.ok(result.data.guestId);

  const guestKey = kvsKeys().find((key) => key.startsWith('meterActive:guest:'));
  assert.ok(guestKey, kvsKeys().join(','));
  // One person, not one invitation: the binding is HMAC(email) (D47).
  assert.equal(readKvs(guestKey).id, 'binding-jane');
  assert.equal(readKvs('meterActive:user:acc-issuer'), undefined);
});

// D51: the client hides the QA UI without this claim. It is a rendering hint,
// never proof - every QA write re-checks server-side.
test('a guest session never carries QA availability, even when the site has the pack', async () => {
  seedKvs({
    installationConfig: {
      qaPackEnabled: true,
      qaAllowedUsers: [{ accountId: 'acc-issuer', displayName: 'Sponsor' }],
    },
    [`canvasTokens:${TOKEN}`]: {
      scope: 'guest_create',
      guestName: 'Guest Reviewer',
      guestEmail: 'guest@example.com',
      issuer: 'acc-issuer',
      installationId: 'inst-1',
      permittedProjectsJson: '*',
      permittedCanvasKeys: ['KAN-7'],
      canvasAccess: [{ key: 'KAN-7', name: 'Guarded canvas' }],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
    },
  });

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: {} });

  assert.equal(result.ok, true);
  assert.equal(result.data.qaAvailable, false);
  assert.equal((await claimsOf(result.data.sessionJwt)).qaAvailable, false);
});

test('qaAvailable follows the site flag plus the explicit allowlist and defaults off', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: canvasRecord() });

  const off = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(off.ok, true);
  assert.equal(off.data.qaAvailable, false);
  // The response body only controls rendering. Every QA write re-checks the
  // claim, so a body-only flag refuses every save with UPGRADE_REQUIRED.
  assert.equal((await claimsOf(off.data.sessionJwt)).qaAvailable, false);

  resetKvs();
  seedKvs({
    [`canvasTokens:${TOKEN}`]: canvasRecord(),
    installationConfig: {
      qaPackEnabled: true,
      qaAllowedUsers: [{ accountId: 'acc-1', displayName: 'Allowed reviewer' }],
    },
  });

  const on = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(on.ok, true);
  assert.equal(on.data.qaAvailable, true);
  assert.equal((await claimsOf(on.data.sessionJwt)).qaAvailable, true);

  resetKvs();
  seedKvs({
    [`canvasTokens:${TOKEN}`]: canvasRecord(),
    installationConfig: {
      qaPackEnabled: true,
      qaAllowedUsers: [],
    },
  });
  const empty = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
  assert.equal(empty.ok, true);
  assert.equal(empty.data.qaAvailable, false);
  assert.equal((await claimsOf(empty.data.sessionJwt)).qaAvailable, false);
});

// D104: the display-name cache is process-global and capped, so a warm instance
// cannot slowly fill with names (or keep them after they change).
function userCalls() {
  return apiCalls().filter((call) => call.path.includes('/rest/api/3/user')).length;
}

test('a display name is looked up once and then served from the shared cache', async () => {
  const firstToken = 'b'.repeat(64);
  const secondToken = 'c'.repeat(64);
  const userId = 'acc-display-cache';
  const record = {
    userId,
    installationId: 'inst-1',
    scope: 'create',
    isAdmin: false,
    expiresAt: NOW + 24 * 60 * 60 * 1000,
    revoked: false,
    permittedProjectsJson: '*',
    permittedCanvasKeysJson: '"all"',
  };
  seedKvs({ [`userTokens:${firstToken}`]: record, [`userTokens:${secondToken}`]: record });

  const sizeBefore = displayNameCacheSize();
  const first = await exchangeToken({ canvasToken: firstToken }, { headers: {} });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.data.displayName, 'Reviewer');
  assert.equal(displayNameCacheSize(), sizeBefore + 1, 'the miss was cached');
  assert.equal(userCalls(), 1);

  const second = await exchangeToken({ canvasToken: secondToken }, { headers: {} });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.data.displayName, 'Reviewer');
  assert.equal(displayNameCacheSize(), sizeBefore + 1, 'a hit does not grow the cache');
  assert.equal(userCalls(), 1, 'the second exchange made no extra Jira lookup');
});

test('an exchange with no account id caches nothing and asks Jira nothing', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: canvasRecord({ userId: '' }) });

  const sizeBefore = displayNameCacheSize();
  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.displayName, null);
  assert.equal(result.data.accountId, null);
  // exchangeToken returns before touching the cache for a falsy id, so an
  // anonymous name never occupies a slot.
  assert.equal(displayNameCacheSize(), sizeBefore);
  assert.equal(userCalls(), 0);
});

// L-1 / D113: every canvas-token writer stores `permittedProjectsJson`; the
// legacy direct `permittedProjects` fallback is gone. A record without the
// JSON field has no permitted projects (which matches nothing on the server).
test('a canvas-token record without permittedProjectsJson exchanges with no permitted projects (L-1)', async () => {
  const record = canvasRecord();
  delete record.permittedProjectsJson;
  assert.equal('permittedProjectsJson' in record, false, 'fixture really has no JSON field');
  seedKvs({ [`canvasTokens:${TOKEN}`]: record });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.permittedProjects, []);
  assert.deepEqual((await claimsOf(result.data.sessionJwt)).permittedProjects, []);
});

// Fix-detector for the deleted fallback: HEAD would read `record.permittedProjects`
// directly and mint the legacy list; the fixed code ignores it and mints [].
test('a canvas-token record with only the legacy direct permittedProjects field exchanges with none (L-1)', async () => {
  const record = canvasRecord({ permittedProjects: ['LEGACY'] });
  delete record.permittedProjectsJson;
  assert.equal('permittedProjectsJson' in record, false, 'fixture really has no JSON field');
  seedKvs({ [`canvasTokens:${TOKEN}`]: record });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.permittedProjects, []);
  assert.deepEqual((await claimsOf(result.data.sessionJwt)).permittedProjects, []);
});

function guestRecord(overrides = {}) {
  return {
    scope: 'guest_create',
    guestName: 'Guest Reviewer',
    guestEmail: 'guest@example.com',
    issuer: 'acc-issuer',
    issuedByName: 'Sponsor',
    issuerEmail: 'sponsor@example.com',
    installationId: 'inst-1',
    permittedProjectsJson: '*',
    permittedCanvasKeys: ['KAN-7'],
    canvasAccess: [{ key: 'KAN-7', name: 'Guarded canvas' }],
    issuedAt: NOW,
    linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
    revoked: false,
    ...overrides,
  };
}

// D113: a bare guest invite has no installId and must never mint a session or
// a pairing under an empty device id.
test('a bare guest invite is refused with TOKEN_INVALID and mints no session (D113)', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: guestRecord() });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'TOKEN_INVALID');
  assert.match(result.error.message, /installer link/i);
  assert.equal(result.data, undefined, 'no session is minted');
  assert.deepEqual(kvsKeys().filter((key) => key.startsWith('pairings:')), [], 'no pairing is created');
  assert.deepEqual(kvsKeys().filter((key) => key.startsWith('pairingIndex:')), [], 'no pairing index row is created');
  assert.deepEqual(kvsKeys().filter((key) => key.startsWith('meterActive:')), [], 'no heartbeat is written');
});

// The guest refusal is scoped to the invite branch's guest record: a personal
// canvas token is still usable bare.
test('a bare personal canvas token still exchanges; the refusal is guest-scoped (D113)', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: canvasRecord() });

  const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'create');
  assert.equal(result.data.canvasId, 'KAN-90');
  assert.equal(typeof result.data.sessionJwt, 'string');
});

// D113: stripping `.installId` from a real composite link reaches the same bare
// path and must be refused; it must not add a second, empty-installId pairing.
test('a guest stripping the suffix from a real composite invite is refused (D113)', async () => {
  seedKvs({ [`canvasTokens:${TOKEN}`]: guestRecord() });

  const valid = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: { 'user-agent': 'test-agent' } });
  assert.equal(valid.ok, true, JSON.stringify(valid));
  const before = kvsKeys().filter((key) => key.startsWith('pairings:'));
  assert.equal(before.length, 1, 'the composite created one pairing');

  const stripped = GUEST_TOKEN.split('.')[0];
  assert.equal(stripped, TOKEN);
  const result = await exchangeToken({ canvasToken: stripped }, { headers: {} });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'TOKEN_INVALID');
  assert.match(result.error.message, /installer link/i);
  assert.equal(result.data, undefined, 'no second session is minted');
  const after = kvsKeys().filter((key) => key.startsWith('pairings:'));
  assert.equal(after.length, 1, 'no second pairing is created for the stripped link');
  const pairings = after.map((key) => readKvs(key));
  assert.ok(pairings.every((row) => row.installId === GUEST_INSTALL), 'no pairing under an empty installId');
});

// D113 / CONTRACTS §12.4: a malformed composite is "not a composite" and must
// fall through to the canvas-token branch, not be treated as a guest invite.
test('a malformed composite (token.nothex) keeps the canvas-branch fall-through behaviour (D113)', async () => {
  // A non-hex suffix is still caught by the existing token-shape guard before
  // any KVS read: the guest-branch message must not replace it.
  const nonHex = await exchangeToken({ canvasToken: `${TOKEN}.nothex` }, { headers: {} });
  assert.equal(nonHex.ok, false, JSON.stringify(nonHex));
  assert.equal(nonHex.error.code, 'TOKEN_INVALID');
  assert.equal(nonHex.error.message, 'Token is not valid.');
  assert.equal(kvsStats().gets, 0, 'the shape guard still runs before any KVS lookup');

  // A hex-shaped wrong-length suffix passes the shape guard, is marked
  // malformedComposite by parseCompositeToken, skips the invite branch, and
  // resolves through the canvasTokens:<raw> lookup.
  const malformed = `${TOKEN}.${'b'.repeat(8)}`;
  seedKvs({ [`canvasTokens:${malformed}`]: canvasRecord() });
  const result = await exchangeToken({ canvasToken: malformed }, { headers: {} });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.scope, 'create');
  assert.equal(result.data.canvasId, 'KAN-90');
});

test('an older guest bookmarklet follows the device latest redeemed code (D126)', async () => {
  const NEW_TOKEN = 'c'.repeat(64);
  seedKvs({
    [`canvasTokens:${TOKEN}`]: {
      scope: 'guest_create',
      guestName: 'Guest Reviewer',
      guestEmail: 'guest@example.com',
      bindingId: GUEST_BINDING,
      issuer: 'acc-issuer',
      installationId: 'inst-1',
      permittedProjectsJson: '["TEST"]',
      permittedCanvasKeys: ['KAN-7'],
      canvasAccess: [{ key: 'KAN-7', name: 'Old canvas' }],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
    },
    [`canvasTokens:${NEW_TOKEN}`]: {
      scope: 'guest_create',
      guestName: 'Guest Reviewer',
      guestEmail: 'guest@example.com',
      bindingId: GUEST_BINDING,
      issuer: 'acc-issuer',
      installationId: 'inst-1',
      permittedProjectsJson: '["TEST"]',
      permittedCanvasKeys: ['KAN-8', 'KAN-9'],
      canvasAccess: [
        { key: 'KAN-8', name: 'New canvas A' },
        { key: 'KAN-9', name: 'New canvas B' },
      ],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
    },
  });
  await rememberGuestDeviceInvite(GUEST_INSTALL, NEW_TOKEN, GUEST_BINDING);

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: {} });
  assert.equal(result.ok, true, JSON.stringify(result));
  const claims = await claimsOf(result.data.sessionJwt);
  assert.deepEqual(claims.permittedCanvasKeys, ['KAN-8', 'KAN-9']);
  assert.deepEqual(result.data.canvasAccess, [
    { key: 'KAN-8', name: 'New canvas A' },
    { key: 'KAN-9', name: 'New canvas B' },
  ]);
});

test('a revoked newer invitation stops the older bookmarklet instead of falling back', async () => {
  const NEW_TOKEN = 'd'.repeat(64);
  seedKvs({
    [`canvasTokens:${TOKEN}`]: {
      scope: 'guest_create',
      guestName: 'Guest Reviewer',
      guestEmail: 'guest@example.com',
      bindingId: GUEST_BINDING,
      issuer: 'acc-issuer',
      installationId: 'inst-1',
      permittedProjectsJson: '*',
      permittedCanvasKeys: ['KAN-7'],
      canvasAccess: [{ key: 'KAN-7', name: 'Old canvas' }],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
    },
    [`canvasTokens:${NEW_TOKEN}`]: {
      scope: 'guest_create',
      guestName: 'Guest Reviewer',
      guestEmail: 'guest@example.com',
      bindingId: GUEST_BINDING,
      issuer: 'acc-issuer',
      installationId: 'inst-1',
      permittedProjectsJson: '*',
      permittedCanvasKeys: ['KAN-8'],
      canvasAccess: [{ key: 'KAN-8', name: 'New canvas' }],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: true,
    },
  });
  await rememberGuestDeviceInvite(GUEST_INSTALL, NEW_TOKEN, GUEST_BINDING);

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: {} });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
});

test('another guest on the same browser profile does not inherit the device memory (S1-03)', async () => {
  const TOKEN_B = 'e'.repeat(64);
  const BINDING_B = '2'.repeat(64);
  seedKvs({
    [`canvasTokens:${TOKEN}`]: {
      scope: 'guest_create',
      guestName: 'Guest A',
      guestEmail: 'a@example.com',
      bindingId: GUEST_BINDING,
      issuer: 'acc-issuer',
      installationId: 'inst-1',
      permittedProjectsJson: '*',
      permittedCanvasKeys: ['KAN-7'],
      canvasAccess: [{ key: 'KAN-7', name: 'A canvas' }],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
    },
    [`canvasTokens:${TOKEN_B}`]: {
      scope: 'guest_create',
      guestName: 'Guest B',
      guestEmail: 'b@example.com',
      bindingId: BINDING_B,
      issuer: 'acc-issuer',
      installationId: 'inst-1',
      permittedProjectsJson: '*',
      permittedCanvasKeys: ['KAN-9'],
      canvasAccess: [{ key: 'KAN-9', name: 'B canvas' }],
      issuedAt: NOW,
      linkExpiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
    },
  });
  // Guest B redeems a newer code in the same browser profile.
  await rememberGuestDeviceInvite(GUEST_INSTALL, TOKEN_B, BINDING_B);

  const a = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: {} });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.data.guestName, 'Guest A');
  assert.deepEqual(a.data.permittedCanvasKeys, ['KAN-7']);

  const b = await exchangeToken({ canvasToken: `${TOKEN_B}.${GUEST_INSTALL}` }, { headers: {} });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.data.guestName, 'Guest B');
  assert.deepEqual(b.data.permittedCanvasKeys, ['KAN-9']);
});

test('S1-04: a user token with missing or corrupt permission fields fails closed', async () => {
  for (const overrides of [
    { permittedProjectsJson: undefined, permittedCanvasKeysJson: undefined },
    { permittedProjectsJson: '{', permittedCanvasKeysJson: '{' },
  ]) {
    resetKvs();
    const record = {
      userId: 'acc-2',
      installationId: 'inst-1',
      scope: 'create',
      isAdmin: false,
      issuedAt: NOW,
      expiresAt: NOW + 24 * 60 * 60 * 1000,
      revoked: false,
      ...overrides,
    };
    if (overrides.permittedProjectsJson === undefined) delete record.permittedProjectsJson;
    if (overrides.permittedCanvasKeysJson === undefined) delete record.permittedCanvasKeysJson;
    seedKvs({ [`userTokens:${TOKEN}`]: record });

    const result = await exchangeToken({ canvasToken: TOKEN }, { headers: {} });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.data.permittedProjects, []);
    assert.deepEqual(result.data.permittedCanvasKeys, []);
    const claims = await claimsOf(result.data.sessionJwt);
    assert.deepEqual(claims.permittedProjects, []);
    assert.deepEqual(claims.permittedCanvasKeys, []);
  }
});

test('S1-04: a guest invite with a missing permitted-projects field fails closed', async () => {
  const record = guestRecord();
  delete record.permittedProjectsJson;
  seedKvs({ [`canvasTokens:${TOKEN}`]: record });

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: {} });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.permittedProjects, []);
  assert.deepEqual((await claimsOf(result.data.sessionJwt)).permittedProjects, []);
});

test('guest exchange resolves sponsor contact for response only and never rewrites the invitation (S1-02)', async () => {
  seedKvs({
    [`canvasTokens:${TOKEN}`]: guestRecord({
      issuedByName: null,
      issuerEmail: null,
      bindingId: GUEST_BINDING,
    }),
  });

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: {} });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.issuerName, 'Reviewer');
  assert.equal(result.data.issuerEmail, 'r@example.com');
  const stored = readKvs(`canvasTokens:${TOKEN}`);
  assert.equal(stored.issuedByName, null);
  assert.equal(stored.issuerEmail, null);
  assert.equal(stored.revoked, false);
});

test('a revoke during the sponsor lookup stops the guest exchange (S1-02)', async () => {
  const key = `canvasTokens:${TOKEN}`;
  seedKvs({ [key]: guestRecord({ issuedByName: null, issuerEmail: null, bindingId: GUEST_BINDING }) });
  resetApi();
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://stub.atlassian.net' }));
  onPath('/rest/api/3/user', () => {
    const current = readKvs(key);
    seedKvs({ [key]: { ...current, revoked: true, state: 'revoked' } });
    return jsonResponse(200, { displayName: 'Reviewer', emailAddress: 'r@example.com' });
  });

  const result = await exchangeToken({ canvasToken: GUEST_TOKEN }, { headers: {} });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'TOKEN_INVALID');
  assert.equal(readKvs(key).revoked, true);
});

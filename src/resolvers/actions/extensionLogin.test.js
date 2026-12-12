import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, readKvs, readKvsTtl } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { createExtensionLogin, generateUserToken } from './admin.js';

// The resolver is the only place that knows the real Jira user, so the code it
// mints is the whole identity proof for Flow 1 (D46).
const CONTEXT = {
  accountId: 'acc-user',
  installationId: 'inst-1',
  userAccess: { hasAccess: true, isAdmin: false },
};

beforeEach(() => {
  resetKvs();
  resetApi();
  onPath('/rest/api/3/project/search', () => jsonResponse(200, { values: [{ key: 'TEST' }] }));
});

test('mints a one-time code bound to the signed-in user', async () => {
  const result = await createExtensionLogin(CONTEXT);

  assert.equal(result.ok, true);
  assert.match(result.data.code, /^[a-f0-9]{64}$/);
  assert.equal(result.data.apiUrl, 'https://stub.invalid/jiratack-api');
  assert.equal(result.data.sdkUrl, 'https://stub.invalid/jiratack-sdk');
  assert.ok(result.data.expiresAt > Date.now());

  const record = readKvs(`extensionLoginCodes:${result.data.code}`);
  assert.equal(record.accountId, 'acc-user');
  assert.equal(record.installationId, 'inst-1');
  assert.equal(record.isAdmin, false);
  assert.equal(record.permittedProjectsJson, '["TEST"]');
  assert.equal(record.scope, 'create');
  assert.ok(record.expiresAt > Date.now());
});

test('carries admin rights resolved at issuance, not a client claim', async () => {
  const result = await createExtensionLogin({
    ...CONTEXT,
    accountId: 'acc-admin',
    userAccess: { hasAccess: true, isAdmin: true },
  });

  assert.equal(result.ok, true);
  assert.equal(readKvs(`extensionLoginCodes:${result.data.code}`).isAdmin, true);
});

test('refuses a context with no signed-in user', async () => {
  const result = await createExtensionLogin({});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BAD_REQUEST');
});

/**
 * M-13: the requested storage residency tracks the code's lifetime; it is not a
 * free-standing storage hint. Before the fix the record was written with
 * `{ value: 10, unit: 'MINUTES' }` (600 s) while the code advertised 120 s, so a
 * dead code stayed addressable — carrying accountId, isAdmin,
 * permittedProjectsJson and scope — for eight extra minutes.
 * The exchange gate is `expiresAt`, so nothing was usable; the defect was the
 * lingering record and the divergent failure (TOKEN_EXPIRED while it lingered,
 * TOKEN_INVALID once collected).
 */
const SECONDS_PER_TTL_UNIT = { SECONDS: 1, MINUTES: 60, HOURS: 3600, DAYS: 86400 };

function ttlSeconds(ttl) {
  assert.ok(ttl, 'the login code record must be written with a TTL');
  const factor = SECONDS_PER_TTL_UNIT[ttl.unit];
  assert.ok(factor, `unexpected TTL unit: ${ttl.unit}`);
  return ttl.value * factor;
}

test('the login code record is stored with a TTL of exactly 120 seconds', async () => {
  const result = await createExtensionLogin(CONTEXT);

  assert.equal(result.ok, true);
  assert.deepEqual(
    readKvsTtl(`extensionLoginCodes:${result.data.code}`),
    { value: 120, unit: 'SECONDS' },
  );
});

test('the storage TTL equals the login code lifetime it advertises', async () => {
  const result = await createExtensionLogin(CONTEXT);
  const key = `extensionLoginCodes:${result.data.code}`;
  const record = readKvs(key);

  // One lifetime, stated twice: the record's own window and the store's. Assert
  // them against each other, so a future change to the constant cannot split
  // them again; 120_000 pins the documented lifetime (CONTRACTS §3.1b).
  const lifetimeMs = record.expiresAt - record.issuedAt;
  assert.equal(lifetimeMs, 120_000);
  assert.equal(ttlSeconds(readKvsTtl(key)), lifetimeMs / 1000);
});

test('the response expiresAt is the stored record expiresAt', async () => {
  const result = await createExtensionLogin(CONTEXT);

  assert.equal(result.data.expiresAt, readKvs(`extensionLoginCodes:${result.data.code}`).expiresAt);
});

test('the TTL probe reports each key own option, not a global one', async () => {
  const login = await createExtensionLogin(CONTEXT);
  const user = await generateUserToken(CONTEXT, {});

  assert.equal(user.ok, true);

  // A 90-day user token is a different lifetime by design; the login record
  // must still show its own after the second write.
  assert.deepEqual(readKvsTtl(`userTokens:${user.data.token}`), { value: 90, unit: 'DAYS' });
  assert.deepEqual(
    readKvsTtl(`extensionLoginCodes:${login.data.code}`),
    { value: 120, unit: 'SECONDS' },
  );
});

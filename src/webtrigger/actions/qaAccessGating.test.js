import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { handler } from '../api.js';
import { generateSessionJwt } from '../../lib/tokens.js';
import { resetConfigCache } from '../../lib/config.js';
import { resetKvs, seedKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';

const AUD = 'ari:cloud:ecosystem::installation/stub-installation';

async function postAs(claims, action, payload = {}) {
  const now = Math.floor(Date.now() / 1000);
  const token = await generateSessionJwt({
    iss: 'jiratack',
    sub: 'acc-1',
    aud: AUD,
    scope: 'create',
    permittedProjects: '*',
    permittedCanvasKeys: 'all',
    isAdmin: false,
    qaAvailable: true,
    iat: now,
    exp: now + 3600,
    ...claims,
  });
  return handler({
    method: 'POST',
    body: JSON.stringify({ action, payload }),
    headers: { authorization: `Bearer ${token}` },
    context: { installContext: AUD },
  }, {});
}

beforeEach(() => {
  resetApi();
  resetKvs();
  resetConfigCache();
});

test('a stale QA session is refused when the account is not on the current allowlist', async () => {
  seedKvs({
    installationConfig: {
      qaPackEnabled: true,
      qaAllowedUsers: [{ accountId: 'acc-other', displayName: 'Other QA user' }],
    },
  });

  const response = await postAs({}, 'qaWordPacks', { op: 'list' });
  assert.equal(response.statusCode, 403);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'UPGRADE_REQUIRED');
});

test('an allowed QA session reaches the action normally', async () => {
  seedKvs({
    installationConfig: {
      qaPackEnabled: true,
      qaAllowedUsers: [{ accountId: 'acc-1', displayName: 'QA user' }],
    },
  });

  const response = await postAs({}, 'qaWordPacks', { op: 'list' });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.data.packs));
});

test('a guest session cannot use QA actions even with a QA claim', async () => {
  seedKvs({
    installationConfig: {
      qaPackEnabled: true,
      qaAllowedUsers: [{ accountId: 'acc-1', displayName: 'QA user' }],
    },
  });

  const response = await postAs({ scope: 'guest_create' }, 'qaWordPacks', { op: 'list' });
  // Scope allowlist refuses guest_create before the QA gate.
  assert.equal(response.statusCode, 403);
  assert.equal(JSON.parse(response.body).ok, false);
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, readKvs, kvsKeys } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { exchangeGuestCode } from './exchangeGuestCode.js';
import { hashGuestCode, codeIndexKey, resolveGuestDeviceInvite, rememberGuestDeviceInvite } from '../../lib/guestCodes.js';
import { resetSponsorProfileCache } from '../../lib/sponsorProfile.js';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { jiraIssue, pinMetadata, searchPage } from '../../../scripts/test-support/fixtures.mjs';

const CODE = 'JT-4F9K-2XQ7';
const TOKEN = 'e'.repeat(64);
const INSTALL_ID = 'f'.repeat(32);
const BINDING = '1'.repeat(64);
const DAY = 24 * 60 * 60 * 1000;

function inviteRecord(overrides = {}) {
  return {
    scope: 'guest_create',
    issuer: 'acc-sponsor',
    issuedByName: 'Sponsor',
    issuerEmail: 'sponsor@example.com',
    guestName: 'Guest User',
    guestEmail: 'guest@example.com',
    bindingId: BINDING,
    permittedCanvasKeys: ['KAN-1'],
    canvasAccess: [{ key: 'KAN-1', name: 'Canvas A' }],
    permittedProjectsJson: '["TEST"]',
    installationId: 'inst-1',
    state: 'active',
    issuedAt: Date.now(),
    linkExpiresAt: Date.now() + 90 * DAY,
    revoked: false,
    codeHash: hashGuestCode(CODE),
    ...overrides,
  };
}

function seedCode(overrides = {}, index = {}) {
  seedKvs({
    [codeIndexKey(hashGuestCode(CODE))]: {
      inviteToken: TOKEN,
      installationId: 'inst-1',
      expiresAt: Date.now() + 90 * DAY,
      ...index,
    },
    [`canvasTokens:${TOKEN}`]: inviteRecord(overrides),
  });
}

beforeEach(() => {
  resetKvs();
  resetApi();
  resetSponsorProfileCache();
});

test('a guest code becomes the composite guest credential', async () => {
  seedCode();

  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });

  assert.equal(result.ok, true);
  assert.equal(result.data.token, `${TOKEN}.${INSTALL_ID}`);
  // The page composes the bare token with its own device id; returning only a
  // composite would make it compose twice (`invite.install.install`).
  assert.equal(result.data.inviteToken, TOKEN);
  assert.equal(result.data.token.split('.').length, 2);
  assert.equal(result.data.scope, 'guest_create');
  assert.equal(result.data.guestName, 'Guest User');
  assert.equal(result.data.guestEmail, 'guest@example.com');
  assert.deepEqual(result.data.permittedCanvasKeys, ['KAN-1']);
  assert.deepEqual(result.data.canvasAccess, [{ key: 'KAN-1', name: 'Canvas A' }]);
  assert.equal(result.data.apiUrl, 'https://stub.invalid/jiratack-api');
});

test('the exchange pairs the device, so the device cap still applies', async () => {
  seedCode();

  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });
  assert.equal(result.ok, true);

  const pairingKeys = kvsKeys().filter((key) => key.startsWith('pairings:'));
  assert.equal(pairingKeys.length, 1);
  assert.equal(readKvs(pairingKeys[0]).installId, INSTALL_ID);
});

test('a revoked invitation refuses its code even though the index still exists', async () => {
  seedCode({ revoked: true });

  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
});

test('a paused invitation refuses its code', async () => {
  seedCode({ state: 'inactive' });

  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
});

test('an unknown code is refused', async () => {
  const result = await exchangeGuestCode({ code: 'JT-2222-2222', installId: INSTALL_ID }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
});

test('a malformed code is refused without a store read', async () => {
  const result = await exchangeGuestCode({ code: 'nope', installId: INSTALL_ID }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
});

test('an expired code is refused', async () => {
  seedCode({}, { expiresAt: Date.now() - 1000 });

  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_EXPIRED');
});

test('education: an unlisted invite shape is refused rather than half-issued', async () => {
  seedCode({ guestName: '' });

  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOKEN_INVALID');
});

// D113: exchangeGuestCode must never mint a bare invite token. Missing or
// malformed installIds are refused before any pairing or token is created.
test('a missing or malformed installId is refused with BAD_REQUEST and mints nothing (D113)', async () => {
  seedCode();

  const payloads = [
    { code: CODE },
    { code: CODE, installId: '' },
    { code: CODE, installId: 'abc' },
    { code: CODE, installId: 'f'.repeat(31) },
    { code: CODE, installId: 'g'.repeat(32) },
  ];

  for (const payload of payloads) {
    const result = await exchangeGuestCode(payload, { headers: {} });

    assert.equal(result.ok, false, `${JSON.stringify(payload)} should be refused: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, 'BAD_REQUEST', JSON.stringify(payload));
    assert.equal(result.data, undefined, 'no token is minted');
    assert.deepEqual(
      kvsKeys().filter((key) => key.startsWith('pairings:') || key.startsWith('pairingIndex:')),
      [],
      `no pairing is written for ${JSON.stringify(payload)}`,
    );
  }
});

test('a valid installId still yields a composite token with its suffix (D113 control)', async () => {
  seedCode();

  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.data.token.includes('.'), 'the token is composite');
  assert.equal(result.data.token.split('.').length, 2);
  assert.equal(result.data.token, `${TOKEN}.${INSTALL_ID}`);
  assert.equal(result.data.token.split('.')[1], INSTALL_ID);
  const pairings = kvsKeys().filter((key) => key.startsWith('pairings:')).map((key) => readKvs(key));
  assert.equal(pairings.length, 1);
  assert.equal(pairings[0].installId, INSTALL_ID);
});

test('redeeming a code remembers it as the latest invitation for this device and person (D126, S1-03)', async () => {
  seedCode();
  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });
  assert.equal(result.ok, true);
  assert.equal(await resolveGuestDeviceInvite(INSTALL_ID, BINDING), TOKEN);
  assert.equal(await resolveGuestDeviceInvite('a'.repeat(32), BINDING), '');
  // Another guest on the same browser profile cannot resolve this memory.
  assert.equal(await resolveGuestDeviceInvite(INSTALL_ID, '2'.repeat(64)), '');
});

test('device memory is scoped by person: another guest on the same profile does not see it', async () => {
  const OTHER_BINDING = '3'.repeat(64);
  const OTHER_TOKEN = '4'.repeat(64);
  await rememberGuestDeviceInvite(INSTALL_ID, TOKEN, BINDING);
  await rememberGuestDeviceInvite(INSTALL_ID, OTHER_TOKEN, OTHER_BINDING);
  assert.equal(await resolveGuestDeviceInvite(INSTALL_ID, BINDING), TOKEN);
  assert.equal(await resolveGuestDeviceInvite(INSTALL_ID, OTHER_BINDING), OTHER_TOKEN);
});

test('canvas access carries the root target and represented pages (D126)', async () => {
  const { record } = await ensureCanvasRecord({
    name: 'Canvas A',
    seedKey: 'KAN-1',
    targetUrl: 'https://montefiore.example/',
  });
  seedCode({
    permittedCanvasKeys: [record.key],
    canvasAccess: [{ key: record.key, name: 'Canvas A' }],
  });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'KAN-161',
      metadata: pinMetadata({
        canvas: 'Canvas A',
        canvasId: record.key,
        url: 'https://montefiore.example/cancer',
      }),
    }),
  ])), { method: 'POST' });

  const result = await exchangeGuestCode({ code: CODE, installId: INSTALL_ID }, { headers: {} });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.canvasAccess[0].targetUrl, 'https://montefiore.example/');
  assert.deepEqual(result.data.canvasAccess[0].urls, [
    'https://montefiore.example/',
    'https://montefiore.example/cancer',
  ]);
});

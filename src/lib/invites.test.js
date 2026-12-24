import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, readKvs, setKvsFailure, seedKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse } from '../../scripts/test-support/stubs/forge-api.mjs';
import { createInvite, listInvites, regenerateInvite, revokeGuestByRef } from './invites.js';
import { tokenReference } from './tokenRef.js';
import { hashGuestCode, codeIndexKey } from './guestCodes.js';
import { resetSponsorProfileCache } from './sponsorProfile.js';

const BASE = {
  issuer: 'acc-sponsor',
  issuedByName: 'Sponsor',
  issuerEmail: 'sponsor@example.com',
  guestName: 'Jane Doe',
  guestEmail: 'jane@example.com',
  permittedCanvases: ['Canvas A'],
  permittedProjects: ['TEST'],
  installationId: 'inst-1',
};

beforeEach(() => {
  resetKvs();
  resetApi();
  resetSponsorProfileCache();
});

test('revoking a guest ends every invitation for that person, and only that person', async () => {
  const first = await createInvite(BASE);
  const second = await createInvite({ ...BASE, permittedCanvases: ['Canvas B'] });
  const someoneElse = await createInvite({ ...BASE, guestName: 'Sam', guestEmail: 'sam@example.com' });

  const result = await revokeGuestByRef({
    ref: tokenReference(first.token),
    viewerAccountId: 'acc-sponsor',
    isAdmin: false,
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.revoked, 2);
  assert.equal(readKvs(`canvasTokens:${first.token}`).revoked, true);
  assert.equal(readKvs(`canvasTokens:${second.token}`).revoked, true);
  assert.equal(readKvs(`canvasTokens:${someoneElse.token}`).revoked, false);
});

test('revoking a guest also kills their typed codes', async () => {
  const invite = await createInvite(BASE);
  const indexPath = codeIndexKey(hashGuestCode(invite.code));
  assert.ok(readKvs(indexPath));

  await revokeGuestByRef({ ref: tokenReference(invite.token), viewerAccountId: 'acc-sponsor', isAdmin: false });

  assert.equal(readKvs(indexPath), undefined);
});

test('a sponsor cannot revoke another sponsor’s guest', async () => {
  const invite = await createInvite(BASE);

  const result = await revokeGuestByRef({
    ref: tokenReference(invite.token),
    viewerAccountId: 'acc-other',
    isAdmin: false,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'INSUFFICIENT_SCOPE');
  assert.equal(readKvs(`canvasTokens:${invite.token}`).revoked, false);
});

test('an admin can revoke any guest', async () => {
  const invite = await createInvite(BASE);

  const result = await revokeGuestByRef({
    ref: tokenReference(invite.token),
    viewerAccountId: 'acc-admin',
    isAdmin: true,
  });

  assert.equal(result.ok, true);
  assert.equal(readKvs(`canvasTokens:${invite.token}`).revoked, true);
});

/**
 * H-4: regeneration revoked the working invite before creating its
 * replacement. Inject a failure in createInvite's very first persisted write
 * (the guest-code index) and prove the old invitation is still usable.
 * Assert on the store, not just the rejection: the bug was the tombstone.
 */
test('a failed create during regeneration leaves the working invitation intact', async () => {
  const invite = await createInvite(BASE);
  setKvsFailure(['guestCodeHashes:']);

  await assert.rejects(
    () => regenerateInvite({
      ref: tokenReference(invite.token),
      viewerAccountId: 'acc-sponsor',
      isAdmin: false,
      installationId: 'inst-1',
    }),
    /Injected KVS write failure/,
  );

  const oldRecord = readKvs(`canvasTokens:${invite.token}`);
  assert.ok(oldRecord, 'the working invitation must still exist');
  assert.ok(!oldRecord.revoked, 'a failed create must not revoke the working invitation');
});

test('regeneration creates a new active invite and revokes the old one', async () => {
  const invite = await createInvite(BASE);

  const result = await regenerateInvite({
    ref: tokenReference(invite.token),
    viewerAccountId: 'acc-sponsor',
    isAdmin: false,
    installationId: 'inst-1',
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.warning, null);
  assert.equal(typeof result.data.code, 'string');
  assert.ok(result.data.code.length > 0);
  assert.notEqual(result.data.token, invite.token);
  assert.equal(readKvs(`canvasTokens:${invite.token}`).revoked, true);

  const newRecord = readKvs(`canvasTokens:${result.data.token}`);
  assert.ok(newRecord, 'the replacement invitation must be stored');
  assert.equal(newRecord.revoked, false);
  assert.equal(newRecord.state, 'active');
  assert.ok(readKvs(codeIndexKey(hashGuestCode(result.data.code))), 'the new typed code must be indexed');
});

test('a failed revoke after a successful create is reported as a non-fatal warning', async () => {
  const invite = await createInvite(BASE);
  setKvsFailure([`canvasTokens:${invite.token}`]);

  const result = await regenerateInvite({
    ref: tokenReference(invite.token),
    viewerAccountId: 'acc-sponsor',
    isAdmin: false,
    installationId: 'inst-1',
  });

  assert.equal(result.ok, true);
  assert.equal(typeof result.data.warning, 'string');
  assert.ok(result.data.warning.length > 0);
  assert.equal(typeof result.data.code, 'string');

  const newRecord = readKvs(`canvasTokens:${result.data.token}`);
  assert.ok(newRecord, 'the replacement invitation must exist despite a failed revoke');
  assert.equal(newRecord.revoked, false);
  assert.equal(newRecord.state, 'active');
});

// L-1 / D113: every invite is minted after the cutover, so the display flag is
// gone from the record (it only chose between two expiry sentences).
test('a new invite record carries no mintedAfterCutover field (L-1)', async () => {
  const invite = await createInvite(BASE);

  assert.equal('mintedAfterCutover' in invite.record, false);
  assert.equal('mintedAfterCutover' in readKvs(`canvasTokens:${invite.token}`), false);
});

test('S1-05: an invitation past 1,000 canvasTokens rows is still listed and revocable', async () => {
  const invite = await createInvite(BASE);
  const filler = {};
  for (let index = 0; index < 1005; index += 1) {
    filler[`canvasTokens:${index.toString(16).padStart(64, '0')}`] = {
      scope: 'create',
      userId: `acc-${index}`,
      expiresAt: Date.now() + 86400000,
    };
  }
  seedKvs(filler);

  const rows = await listInvites({ viewerAccountId: 'acc-sponsor', isAdmin: false });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].guestEmail, 'jane@example.com');

  const revoked = await revokeGuestByRef({
    ref: tokenReference(invite.token),
    viewerAccountId: 'acc-sponsor',
    isAdmin: false,
  });
  assert.equal(revoked.ok, true);
  assert.equal(readKvs(`canvasTokens:${invite.token}`).revoked, true);
});

test('listing resolves missing sponsor contact without rewriting the invitation (S1-02)', async () => {
  const invite = await createInvite({ ...BASE, issuedByName: null, issuerEmail: null });
  onPath('/rest/api/3/user', () => jsonResponse(200, {
    displayName: 'Sponsor Resolved',
    emailAddress: 'sponsor@example.com',
  }));

  const rows = await listInvites({ viewerAccountId: 'acc-sponsor', isAdmin: false });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].issuedByName, 'Sponsor Resolved');
  assert.equal(rows[0].issuerEmail, 'sponsor@example.com');
  const stored = readKvs(`canvasTokens:${invite.token}`);
  assert.equal(stored.issuedByName, null);
  assert.equal(stored.issuerEmail, null);
});

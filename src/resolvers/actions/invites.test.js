import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, readKvs, setKvsFailure } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ADMIN_CONTEXT } from '../../../scripts/test-support/fixtures.mjs';
import { createInvite } from '../../lib/invites.js';
import { tokenReference } from '../../lib/tokenRef.js';
import { regenerateGuestInvite } from './invites.js';

const SPONSOR_INVITE = {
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
});

/**
 * H-4: the wire response must carry the non-fatal warning from the layer that
 * owns the ordering (regenerateInvite), so the admin page can show it.
 */
test('regenerateGuestInvite returns warning: null when create and revoke both succeed', async () => {
  const invite = await createInvite(SPONSOR_INVITE);
  const tokenRef = tokenReference(invite.token);

  const result = await regenerateGuestInvite(ADMIN_CONTEXT, { tokenRef });

  assert.equal(result.ok, true);
  assert.equal(result.data.warning, null);
  assert.equal(typeof result.data.code, 'string');
  assert.ok(result.data.code.length > 0);
  assert.equal(result.data.tokenRef, tokenRef);
  assert.match(result.data.installerUrl, /^https:\/\/stub\.invalid\/jiratack-install\?code=/);
  assert.equal(readKvs(`canvasTokens:${invite.token}`).revoked, true);
});

test('regenerateGuestInvite propagates a non-fatal warning when the revoke fails', async () => {
  const invite = await createInvite(SPONSOR_INVITE);
  const tokenRef = tokenReference(invite.token);
  setKvsFailure([`canvasTokens:${invite.token}`]);

  const result = await regenerateGuestInvite(ADMIN_CONTEXT, { tokenRef });

  assert.equal(result.ok, true);
  assert.equal(typeof result.data.warning, 'string');
  assert.ok(result.data.warning.length > 0);
  assert.equal(typeof result.data.code, 'string');
  assert.ok(result.data.code.length > 0);
  assert.equal(result.data.tokenRef, tokenRef);
  assert.match(result.data.installerUrl, /^https:\/\/stub\.invalid\/jiratack-install\?code=/);
  // The replacement is usable; the failed revoke leaves the old row untouched.
  assert.equal(readKvs(`canvasTokens:${invite.token}`).revoked, false);
});

import crypto from 'crypto';
import api, { route } from '@forge/api';
import { kvsGet, kvsSet, kvsQueryAll } from './kvs.js';
import { getBindingSecret } from './secrets.js';
import { bindingIdFor } from './bindingModel.js';
import { ensureBinding, getBinding } from './bindings.js';
import { parentRefOf } from './credentialsModel.js';
import { pairingService } from './credentials.js';
import { tokenReference } from './tokenRef.js';
import { getInstallationConfig } from './config.js';
import { resolveWebtriggerUrls } from './webtriggerUrls.js';
import { generateGuestCode, hashGuestCode, storeGuestCode, deleteGuestCode } from './guestCodes.js';
import {
  LINK_TTL_MS,
  invitationState,
  invitationStatus,
  linkExpiresAt,
} from './inviteModel.js';

/**
 * Guest invitations: one reviewer, named at issuance by a licensed sponsor.
 *
 * The record has no KVS TTL — the link expires (linkExpiresAt) but the
 * invitation and its pairings persist until deactivated or revoked (D29).
 */

const PREFIX = 'canvasTokens:';

export function inviteKey(token) {
  return `${PREFIX}${token}`;
}

export async function createInvite({
  issuer,
  issuedByName,
  issuerEmail,
  guestName,
  guestEmail,
  permittedCanvasKeys,
  canvasAccess,
  permittedProjects,
  installationId,
  now = Date.now(),
}) {
  const secret = await getBindingSecret();
  const bindingId = bindingIdFor(guestEmail, secret);
  if (!bindingId) throw new Error('A valid guest email is required.');

  await ensureBinding({
    email: guestEmail,
    issuedBy: issuer,
    canvasKeys: permittedCanvasKeys,
    now,
  });

  const token = crypto.randomBytes(32).toString('hex');
  const code = generateGuestCode();
  const record = {
    scope: 'guest_create',
    issuer: String(issuer),
    issuedByName: issuedByName || null,
    issuerEmail: issuerEmail || null,
    guestName: String(guestName).trim().slice(0, 200),
    guestEmail: String(guestEmail).trim().toLowerCase().slice(0, 320),
    bindingId,
    permittedCanvasKeys,
    // Labels for the people reading an invitation, never used for identity.
    canvasAccess,
    permittedProjectsJson: JSON.stringify(permittedProjects),
    installationId: String(installationId),
    state: 'active',
    issuedAt: now,
    linkExpiresAt: now + LINK_TTL_MS,
    revoked: false,
    mintedAfterCutover: true,
    // Flow 2/4 (D46): the typed credential. Only its hash is stored in the
    // index; this field exists so revocation can delete that row.
    codeHash: hashGuestCode(code),
  };

  // Write the index first: a code that resolves to nothing is a clean refusal,
  // whereas an invitation whose code was never indexed is a dead link.
  await storeGuestCode(code, {
    inviteToken: token,
    installationId: record.installationId,
    expiresAt: record.linkExpiresAt,
  });
  await kvsSet(inviteKey(token), record);
  return { token, record, code };
}

async function loadInvites() {
  const entries = await kvsQueryAll(PREFIX);
  return entries
    .filter((row) => row.value && row.value.scope === 'guest_create')
    .map((row) => ({
      token: String(row.key).slice(PREFIX.length),
      key: row.key,
      record: row.value,
    }));
}

export async function findInviteByRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) return null;
  const invites = await loadInvites();
  return invites.find((entry) => tokenReference(entry.token) === ref) || null;
}

export function canManageInvite(viewerAccountId, isAdmin, invite) {
  if (isAdmin) return true;
  return Boolean(invite && invite.issuer && invite.issuer === viewerAccountId);
}

async function resolveSponsor(record, cache, token) {
  if (!record.issuer) return record;
  if (record.issuedByName && record.issuerEmail) return record;
  if (cache.has(record.issuer)) {
    const cached = cache.get(record.issuer);
    return {
      ...record,
      issuedByName: record.issuedByName || cached.displayName,
      issuerEmail: record.issuerEmail || cached.emailAddress,
    };
  }
  let profile = { displayName: null, emailAddress: null };
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${record.issuer}`);
    if (res.ok) {
      const data = await res.json();
      profile = {
        displayName: (data && data.displayName) || null,
        emailAddress: (data && data.emailAddress) || null,
      };
    }
  } catch (e) {
    profile = { displayName: null, emailAddress: null };
  }
  cache.set(record.issuer, profile);
  const next = {
    ...record,
    issuedByName: record.issuedByName || profile.displayName,
    issuerEmail: record.issuerEmail || profile.emailAddress,
  };
  if (next.issuedByName !== record.issuedByName || next.issuerEmail !== record.issuerEmail) {
    try {
      if (token) await kvsSet(inviteKey(token), next);
    } catch (e) {
      // advisory backfill only
    }
  }
  return next;
}

export async function listInvites({ viewerAccountId, isAdmin, now = Date.now() }) {
  const invites = await loadInvites();
  let installUrl = null;
  try {
    const config = await getInstallationConfig();
    ({ installUrl } = await resolveWebtriggerUrls(config));
  } catch (e) {
    installUrl = null;
  }
  const visible = isAdmin
    ? invites
    : invites.filter((entry) => entry.record.issuer === viewerAccountId);

  const sponsorCache = new Map();
  const rows = await Promise.all(visible.map(async (entry) => {
    const record = await resolveSponsor(entry.record, sponsorCache, entry.token);
    const pairings = await pairingService.countPairingsForInvite(parentRefOf(entry.token));
    const binding = record.bindingId ? await getBinding(record.bindingId) : null;
    return {
      tokenRef: tokenReference(entry.token),
      guestName: record.guestName || null,
      guestEmail: record.guestEmail || null,
      issuedBy: record.issuer || null,
      issuedByName: record.issuedByName || null,
      issuerEmail: record.issuerEmail || null,
      state: invitationState(record),
      status: invitationStatus(record, now),
      linkExpiresAt: linkExpiresAt(record),
      pairings,
      pairingsLimit: 10,
      pinCount: binding ? binding.pinCount || 0 : 0,
      lastPinAt: binding ? binding.lastPinAt || null : null,
      canvases: Array.isArray(record.canvasAccess) ? record.canvasAccess.map((item) => item.name) : [],
      installerUrl: installUrl && !record.revoked
        ? `${installUrl}${installUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(entry.token)}`
        : null,
      revokedAt: record.revokedAt || null,
    };
  }));

  rows.sort((a, b) => (b.linkExpiresAt || 0) - (a.linkExpiresAt || 0));
  return rows;
}

export async function setInviteState({ ref, active, viewerAccountId, isAdmin, now = Date.now() }) {
  const entry = await findInviteByRef(ref);
  if (!entry) return { ok: false, code: 'NOT_FOUND', message: 'Invitation not found.' };
  if (!canManageInvite(viewerAccountId, isAdmin, entry.record)) {
    return { ok: false, code: 'INSUFFICIENT_SCOPE', message: 'You cannot manage this invitation.' };
  }
  if (invitationState(entry.record) === 'revoked') {
    return { ok: false, code: 'TOKEN_INVALID', message: 'This invitation has been revoked and cannot be reactivated.' };
  }
  const updated = { ...entry.record, state: active ? 'active' : 'inactive', updatedAt: now };
  await kvsSet(entry.key, updated);
  return { ok: true, data: { tokenRef: ref, state: updated.state } };
}

export async function revokeInvite({ ref, viewerAccountId, isAdmin, reason = 'revoked', now = Date.now() }) {
  const entry = await findInviteByRef(ref);
  if (!entry) return { ok: false, code: 'NOT_FOUND', message: 'Invitation not found.' };
  if (!canManageInvite(viewerAccountId, isAdmin, entry.record)) {
    return { ok: false, code: 'INSUFFICIENT_SCOPE', message: 'You cannot manage this invitation.' };
  }
  if (entry.record.revoked) {
    return { ok: true, data: { tokenRef: ref, revoked: true } };
  }
  const updated = {
    ...entry.record,
    revoked: true,
    revokedAt: now,
    revokedReason: reason,
    state: 'revoked',
  };
  await kvsSet(entry.key, updated);
  // The typed code dies with the invitation it points at.
  try {
    await deleteGuestCode(entry.record.codeHash);
  } catch (e) {
    // The invitation is already revoked; a stale index row resolves to nothing
    // usable because every exchange re-checks the record.
  }
  return { ok: true, data: { tokenRef: ref, revoked: true } };
}

/**
 * Revokes every invitation issued to one person. `bindingId` is HMAC(email), so
 * this is the person-level control the invitations list otherwise lacks: one
 * click, every canvas, every device. Legacy invitations predate bindings and
 * have exactly one row, so they fall back to the single revoke.
 */
export async function revokeGuestByRef({ ref, viewerAccountId, isAdmin, reason = 'guest_revoked', now = Date.now() }) {
  const entry = await findInviteByRef(ref);
  if (!entry) return { ok: false, code: 'NOT_FOUND', message: 'Invitation not found.' };
  if (!canManageInvite(viewerAccountId, isAdmin, entry.record)) {
    return { ok: false, code: 'INSUFFICIENT_SCOPE', message: 'You cannot manage this invitation.' };
  }

  const bindingId = entry.record.bindingId;
  if (!bindingId) {
    return revokeInvite({ ref, viewerAccountId, isAdmin, reason, now });
  }

  const invites = await loadInvites();
  const samePerson = invites.filter((row) => row.record.bindingId === bindingId && !row.record.revoked);

  for (const row of samePerson) {
    await revokeInvite({ ref: tokenReference(row.token), viewerAccountId, isAdmin, reason, now });
  }

  return { ok: true, data: { revoked: samePerson.length } };
}

/**
 * New link, same reviewer. The binding is reused, so the reviewer slot is not
 * consumed twice; the pairing cap resets because it is counted per invite.
 * The old invitation is tombstoned, which invalidates its pairings.
 */
export async function regenerateInvite({ ref, viewerAccountId, isAdmin, installationId, now = Date.now() }) {
  const entry = await findInviteByRef(ref);
  if (!entry) return { ok: false, code: 'NOT_FOUND', message: 'Invitation not found.' };
  if (!canManageInvite(viewerAccountId, isAdmin, entry.record)) {
    return { ok: false, code: 'INSUFFICIENT_SCOPE', message: 'You cannot manage this invitation.' };
  }
  if (entry.record.revoked) {
    return { ok: false, code: 'TOKEN_INVALID', message: 'This invitation has been revoked. Issue a new one.' };
  }

  let permittedProjects = '*';
  if (typeof entry.record.permittedProjectsJson === 'string') {
    try {
      permittedProjects = JSON.parse(entry.record.permittedProjectsJson);
    } catch (e) {
      permittedProjects = [];
    }
  }

  const created = await createInvite({
    issuer: entry.record.issuer,
    issuedByName: entry.record.issuedByName,
    issuerEmail: entry.record.issuerEmail,
    guestName: entry.record.guestName,
    guestEmail: entry.record.guestEmail,
    permittedCanvasKeys: entry.record.permittedCanvasKeys,
    canvasAccess: entry.record.canvasAccess,
    permittedProjects,
    installationId: installationId || entry.record.installationId,
    now,
  });

  // Revoke only once the replacement exists: a failed create must leave the
  // working invitation intact. A failed revoke is non-fatal — the new link is
  // usable, and the old invitation stays listed so it can be revoked manually.
  let warning = null;
  try {
    const revoked = await revokeInvite({ ref, viewerAccountId, isAdmin, reason: 'regenerated', now });
    if (!revoked.ok) {
      warning = 'The previous invitation could not be revoked; it may remain usable until an admin revokes it.';
    }
  } catch (e) {
    warning = 'The previous invitation could not be revoked; it may remain usable until an admin revokes it.';
  }

  return { ok: true, data: { token: created.token, record: created.record, code: created.code, warning } };
}

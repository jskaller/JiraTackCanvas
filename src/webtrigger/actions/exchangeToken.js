import api, { route } from '@forge/api';
import crypto from 'crypto';
import { kvsGet, kvsSet, kvsDelete } from '../../lib/kvs.js';
import { withLock } from '../../lib/kvsLock.js';
import { readDisplayName, writeDisplayName } from '../../lib/displayNameCache.js';
import { getInstallationConfig } from '../../lib/config.js';
import { qaAccountAllowed } from '../../lib/qaAccess.js';
import { generateSessionJwt } from '../../lib/tokens.js';
import { pairingService } from '../../lib/credentials.js';
import { parseCompositeToken } from '../../lib/tokenParser.js';
import { invitationState, canPairNewDevice } from '../../lib/inviteModel.js';
import { pairingIdFor } from '../../lib/credentialsModel.js';
import { resolveGuestDeviceInvite } from '../../lib/guestCodes.js';
import { resolveSponsorProfile } from '../../lib/sponsorProfile.js';
import { enrichCanvasAccess } from '../../lib/canvasPages.js';
import { errorResult, internalError } from '../../lib/errors.js';
import { resolveWebtriggerUrls } from '../../lib/webtriggerUrls.js';
import { heartbeat } from '../../lib/metering.js';
import { SDK_VERSION } from '../../lib/version.js';

const SESSION_TTL_SECONDS = 8 * 60 * 60;
// Matches USER_TOKEN_TTL_DAYS in the resolver: the credential the extension
// stores after login is the same family the pasted link used to carry.
const USER_TOKEN_TTL_DAYS = 90;
let cachedJiraBaseUrl = null;

async function getDisplayName(accountId) {
  if (!accountId) return null;
  const cached = readDisplayName(accountId);
  if (cached.hit) return cached.name;
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
    if (res.ok) {
      const data = await res.json();
      const name = data && data.displayName ? data.displayName : null;
      writeDisplayName(accountId, name);
      return name;
    }
  } catch (e) {
    return null;
  }
  return null;
}

async function getJiraBaseUrl() {
  if (cachedJiraBaseUrl) return cachedJiraBaseUrl;
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/serverInfo`);
    if (res.ok) {
      const data = await res.json();
      cachedJiraBaseUrl = data && data.baseUrl ? data.baseUrl : null;
    }
  } catch (e) {
    cachedJiraBaseUrl = null;
  }
  return cachedJiraBaseUrl;
}

function tokenFromPayload(payload) {
  if (!payload) return '';
  return payload.canvasToken || payload.userToken || payload.token || '';
}

function headerValue(request, name) {
  const headers = (request && request.headers) || {};
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  if (!key) return null;
  const value = headers[key];
  return Array.isArray(value) ? value[0] : value;
}

async function commonResponse(config, extra) {
  const { apiUrl, sdkUrl, installUrl } = await resolveWebtriggerUrls(config);
  const jiraBaseUrl = await getJiraBaseUrl();
  return {
    ok: true,
    data: {
      apiUrl,
      sdkUrl,
      installUrl: installUrl || null,
      currentSdkVersion: SDK_VERSION,
      jiraBaseUrl,
      configVersion: config.configVersion || '',
      // D51/D144: the client hides the QA UI without this, and the server
      // re-checks it on every QA action. Each branch sets it from the site
      // switch plus the admin's explicit allowlist; never default open.
      qaAvailable: false,
      ...extra,
    },
  };
}

export async function exchangeToken(payload, request) {
  const token = tokenFromPayload(payload);
  if (typeof token !== 'string' || token.length === 0) {
    return errorResult('BAD_REQUEST', 'canvasToken is required.');
  }
  // Guard the KVS boundary: tokens are lowercase hex, optionally with a single
  // dot for a composite. Anything else would reach KVS as an invalid key and
  // throw, which surfaced as INTERNAL 500 for a merely malformed token.
  if (token.length > 128 || !/^[a-f0-9.]+$/.test(token)) {
    return errorResult('TOKEN_INVALID', 'Token is not valid.');
  }

  const now = Date.now();
  const iat = Math.floor(now / 1000);
  const exp = iat + SESSION_TTL_SECONDS;

  const userRecord = await kvsGet(`userTokens:${token}`);
  if (userRecord) {
    if (userRecord.revoked) {
      return errorResult('TOKEN_INVALID', 'User token has been revoked.');
    }
    if (userRecord.expiresAt && userRecord.expiresAt < now) {
      return errorResult('TOKEN_EXPIRED', 'User token has expired.');
    }

    // Fail closed: a record missing/corrupt permission fields grants nothing
    // (S1-04), matching the canvas branch below.
    let permittedProjects = [];
    if (typeof userRecord.permittedProjectsJson === 'string') {
      try {
        permittedProjects = JSON.parse(userRecord.permittedProjectsJson);
      } catch (e) {
        permittedProjects = [];
      }
    }
    if (!Array.isArray(permittedProjects) && permittedProjects !== '*') permittedProjects = [];

    // Fail closed: every issuer stamps a scope, so a record without a valid one
    // is anomalous. Minting `create` for it would hand write access to a token
    // whose record says nothing about granting it (D107).
    const scope = userRecord.scope === 'create' || userRecord.scope === 'view'
      ? userRecord.scope
      : 'view';

    let permittedCanvasKeys = [];
    if (typeof userRecord.permittedCanvasKeysJson === 'string') {
      try {
        permittedCanvasKeys = JSON.parse(userRecord.permittedCanvasKeysJson);
      } catch (e) {
        permittedCanvasKeys = [];
      }
    }
    if (!Array.isArray(permittedCanvasKeys) && permittedCanvasKeys !== 'all') permittedCanvasKeys = [];

    // D51/D144: the claim is what every QA write re-checks. It must be minted
    // here from the site switch plus the admin's allowlist; a body-only flag
    // is why every decision save was refused with UPGRADE_REQUIRED.
    const config = await getInstallationConfig();
    const qaAvailable = qaAccountAllowed(config, userRecord.userId);
    const sessionJwt = await generateSessionJwt({
      iss: 'jiratack',
      sub: userRecord.userId,
      aud: userRecord.installationId,
      scope,
      permittedCanvasKeys,
      permittedProjects,
      isAdmin: userRecord.isAdmin === true,
      qaAvailable,
      iat,
      exp,
    });

    const displayName = await getDisplayName(userRecord.userId);
    await heartbeat({ kind: 'user', id: userRecord.userId });
    return commonResponse(config, {
      sessionJwt,
      expiresAt: exp * 1000,
      canvasId: null,
      canvasName: null,
      scope,
      permittedCanvasKeys,
      permittedProjects,
      isAdmin: userRecord.isAdmin === true,
      displayName,
      accountId: userRecord.userId || null,
      qaAvailable,
    });
  }

  // Invite branch. A guest invite is only usable as a composite
  // (`inviteToken.installId`); a bare token that resolves to one is refused
  // below (D113). Malformed composites fall through so a stray dot cannot mask a
  // valid canvas token.
  const parsed = parseCompositeToken(token);
  if (!parsed.malformedComposite && parsed.inviteToken) {
    // D126: a device that redeemed a newer guest code uses that invitation from
    // any of its older bookmarklets, so a new code updates access everywhere.
    // The memory is scoped by the person's bindingId + device installId (S1-03):
    // another guest using the same browser profile must not inherit this one's
    // canvases or identity.
    const presentedInvite = await kvsGet(`canvasTokens:${parsed.inviteToken}`);
    let effectiveInviteToken = parsed.inviteToken;
    if (parsed.composite && parsed.installId
      && presentedInvite && presentedInvite.scope === 'guest_create'
      && presentedInvite.bindingId) {
      const latest = await resolveGuestDeviceInvite(parsed.installId, presentedInvite.bindingId);
      if (latest) effectiveInviteToken = latest;
    }
    let invite = effectiveInviteToken === parsed.inviteToken
      ? presentedInvite
      : await kvsGet(`canvasTokens:${effectiveInviteToken}`);
    if (invite && invite.scope === 'guest_create' && effectiveInviteToken !== parsed.inviteToken
      && presentedInvite && presentedInvite.bindingId
      && invite.bindingId !== presentedInvite.bindingId) {
      return errorResult('TOKEN_INVALID', 'This invitation is not valid for this browser.');
    }
    if (invite && invite.scope === 'guest_create') {
      // A guest invite is only usable as a composite (`inviteToken.installId`).
      // A bare one would pair under installId '' — a pairing shared by every
      // device that used the link and revocable only as a set — and it is
      // reachable by stripping the suffix from a real link (D113).
      if (!parsed.composite) {
        return errorResult(
          'TOKEN_INVALID',
          'Open this invitation from the installer link that was sent to you.',
        );
      }
      if (invite.revoked) {
        return errorResult('TOKEN_INVALID', 'This invitation has been revoked.');
      }
      if (invitationState(invite) === 'inactive') {
        return errorResult('TOKEN_INVALID', 'This invitation is paused. Ask the person who sent it to reactivate it.');
      }

      // Invitations minted before D29 have no named reviewer. Fail here rather
      // than issuing a session whose form would render three empty fields.
      if (!invite.guestName || !invite.guestEmail) {
        console.error('[JiraTack] Invitation predates named issuance:', effectiveInviteToken.slice(0, 8));
        return errorResult(
          'TOKEN_INVALID',
          'This invitation is out of date. Ask the person who sent it for a new link.',
        );
      }

      // Jira privacy often hides emailAddress at issuance. Resolve the sponsor
      // profile per response for display only — never rewrite the invitation
      // from this unauthenticated path, and re-read after the slow lookup so a
      // concurrent revoke or pause is respected (S1-02).
      let sponsorProfile = null;
      if (invite.issuer && (!invite.issuerEmail || !invite.issuedByName)) {
        sponsorProfile = await resolveSponsorProfile(invite.issuer);
        const fresh = await kvsGet(`canvasTokens:${effectiveInviteToken}`);
        if (!fresh || fresh.scope !== 'guest_create') {
          return errorResult('TOKEN_INVALID', 'This invitation is no longer available.');
        }
        if (fresh.revoked) {
          return errorResult('TOKEN_INVALID', 'This invitation has been revoked.');
        }
        if (invitationState(fresh) === 'inactive') {
          return errorResult('TOKEN_INVALID', 'This invitation is paused. Ask the person who sent it to reactivate it.');
        }
        invite = fresh;
      }
      const issuerName = invite.issuedByName
        || (sponsorProfile && sponsorProfile.displayName)
        || null;
      const issuerEmail = invite.issuerEmail
        || (sponsorProfile && sponsorProfile.emailAddress)
        || null;

      const pairingId = pairingIdFor(effectiveInviteToken, parsed.installId);
      const existing = await pairingService.getPairing(pairingId);

      if (existing) {
        if (existing.state !== 'active') {
          return errorResult('TOKEN_INVALID', 'This pairing has been revoked.');
        }
        // Existing pairings keep working after the 72h link expires (D29).
        await pairingService.recordPairing({
          inviteToken: effectiveInviteToken,
          installId: parsed.installId,
          inviteRecord: invite,
          userAgent: headerValue(request, 'user-agent'),
          now,
        });
      } else {
        if (!canPairNewDevice(invite, now)) {
          return errorResult('TOKEN_EXPIRED', 'This link has expired. Ask the person who sent it for a new one.');
        }
        const created = await pairingService.recordPairing({
          inviteToken: effectiveInviteToken,
          installId: parsed.installId,
          inviteRecord: invite,
          userAgent: headerValue(request, 'user-agent'),
          now,
        });
        if (!created.ok) return errorResult(created.code, created.message);
      }

      let permittedProjects = [];
      if (typeof invite.permittedProjectsJson === 'string') {
        try {
          permittedProjects = JSON.parse(invite.permittedProjectsJson);
        } catch (e) {
          permittedProjects = [];
        }
      }
      if (!Array.isArray(permittedProjects) && permittedProjects !== '*') permittedProjects = [];
      const permittedCanvasKeys = Array.isArray(invite.permittedCanvasKeys) ? invite.permittedCanvasKeys : [];
      const canvasAccess = await enrichCanvasAccess(Array.isArray(invite.canvasAccess) ? invite.canvasAccess : []);

      // Flow 2/4 (D46): one stable identity per guest, so an extension session
      // and a bookmarklet session for the same person meter as one user rather
      // than two. Derived from the invite, never from the sponsor.
      const guestId = crypto.createHash('sha256').update(effectiveInviteToken).digest('hex').slice(0, 16);

      const sessionJwt = await generateSessionJwt({
        iss: 'jiratack',
        sub: invite.issuer,
        aud: invite.installationId,
        scope: 'guest_create',
        issuer: invite.issuer,
        guestId,
        permittedCanvasKeys,
        permittedProjects,
        pairingId,
        isAdmin: false,
        // Guests never receive the QA pack, whatever the sponsor's installation
        // has. Stated in the claim so the QA write checks agree with the body.
        qaAvailable: false,
        iat,
        exp,
      });

      const config = await getInstallationConfig();
      const displayName = await getDisplayName(invite.issuer);
      // Metered by `bindingId` — one person, even with several invitations.
      await heartbeat({ kind: 'guest', id: invite.bindingId });
      return commonResponse(config, {
        sessionJwt,
        expiresAt: exp * 1000,
        canvasId: null,
        canvasName: null,
        scope: 'guest_create',
        issuer: invite.issuer,
        guestId,
        permittedCanvasKeys,
        canvasAccess,
        permittedProjects,
        isAdmin: false,
        displayName,
        pairingId,
        accountId: invite.issuer || null,
        guestName: invite.guestName || null,
        guestEmail: invite.guestEmail || null,
        issuerName: issuerName || displayName || null,
        issuerEmail,
        // D51: guests never receive the QA pack, whatever the sponsor's
        // installation has. Stated here as well as enforced when QA actions land.
        qaAvailable: false,
      });
    }
  }

  const record = await kvsGet(`canvasTokens:${token}`);
  if (!record) {
    return errorResult('TOKEN_INVALID', 'Canvas token not found.');
  }
  if (record.revoked) {
    return errorResult('TOKEN_INVALID', 'Canvas token has been revoked.');
  }
  if (record.expiresAt && record.expiresAt < now) {
    return errorResult('TOKEN_EXPIRED', 'Canvas token has expired.');
  }

  // Guest invites are handled by the invite branch above; a guest record here
  // would bypass pairing entirely, so it is refused rather than minted.
  if (record.scope === 'guest_create') {
    return errorResult('TOKEN_INVALID', 'This invite must be used from its installer link.');
  }

  // Every writer stores JSON; a record without it has no permitted projects,
  // which is the safe reading (an empty list matches nothing).
  let permittedProjects = [];
  if (typeof record.permittedProjectsJson === 'string') {
    try {
      permittedProjects = JSON.parse(record.permittedProjectsJson);
    } catch (e) {
      permittedProjects = [];
    }
  }

  // Same rule as the user branch: only the two scopes an issuer can stamp are
  // honoured; anything else mints view (D107). The sole canvas-token writer
  // validates at issuance, so this only matters for a hand-written record.
  const scope = record.scope === 'create' ? 'create' : 'view';

  const config = await getInstallationConfig();
  const qaAvailable = qaAccountAllowed(config, record.userId);
  const sessionJwt = await generateSessionJwt({
    iss: 'jiratack',
    sub: record.userId,
    aud: record.installationId,
    canvasId: record.canvasKey,
    canvasName: record.canvasName,
    scope,
    permittedProjects,
    isAdmin: record.isAdmin === true,
    qaAvailable,
    iat,
    exp,
  });

  const displayName = await getDisplayName(record.userId);
  await heartbeat({ kind: 'user', id: record.userId });
  return commonResponse(config, {
    sessionJwt,
    expiresAt: exp * 1000,
    canvasId: record.canvasKey,
    canvasName: record.canvasName,
    scope,
    permittedProjects,
    isAdmin: record.isAdmin === true,
    displayName,
    accountId: record.userId || null,
    qaAvailable,
  });
}

/**
 * Flow 1 (D46): trade the one-time code a Jira tab minted for the credential the
 * extension stores. The result has the same shape the pasted link used to carry,
 * so the extension and the SDK keep working unchanged; only the delivery is new.
 */
export async function exchangeLoginCode(payload, request) {
  const code = payload && typeof payload.code === 'string' ? payload.code : '';
  if (!/^[a-f0-9]{64}$/.test(code)) {
    return errorResult('TOKEN_INVALID', 'This login code is not valid.');
  }

  const key = `extensionLoginCodes:${code}`;
  // Single use across concurrent requests (S1-07): the code record is read,
  // checked and deleted under a per-code lock, so only the holder of the lock
  // can mint. A concurrent exchange waits and then sees the code gone.
  const outcome = await withLock(`extensionLoginCode:${code}`, async () => {
    const fresh = await kvsGet(key);
    if (!fresh) {
      return { error: errorResult('TOKEN_INVALID', 'This login code has expired or was already used. Sign in again from Jira.') };
    }
    if (fresh.expiresAt && fresh.expiresAt < Date.now()) {
      return { error: errorResult('TOKEN_EXPIRED', 'This login code has expired. Sign in again from Jira.') };
    }
    // Removed before minting so a lost reply costs a second sign-in rather
    // than leaving a live code behind.
    await kvsDelete(key);
    return { record: fresh };
  }, { ttlSeconds: 10, timeoutMs: 3000 });
  if (!outcome.locked) {
    return errorResult('RATE_LIMITED', 'Another sign-in is being exchanged. Try again.');
  }
  if (outcome.value.error) return outcome.value.error;
  const record = outcome.value.record;

  let permittedProjects = [];
  try {
    permittedProjects = JSON.parse(record.permittedProjectsJson || '[]');
  } catch (e) {
    permittedProjects = [];
  }

  // The resolver stamps the intended scope on the code record; fail closed to
  // view-only when it is absent, rather than granting create (H-2).
  const scope = record.scope === 'create' ? 'create' : 'view';

  const token = crypto.randomBytes(32).toString('hex');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + USER_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;

  try {
    await kvsSet(`userTokens:${token}`, {
      userId: String(record.accountId || ''),
      installationId: String(record.installationId || ''),
      scope,
      isAdmin: record.isAdmin === true,
      issuedAt,
      expiresAt,
      revoked: false,
      permittedProjectsJson: JSON.stringify(permittedProjects),
      permittedCanvasKeysJson: JSON.stringify('all'),
      issuedVia: 'extension_login',
    }, { ttl: { value: USER_TOKEN_TTL_DAYS, unit: 'DAYS' } });
  } catch (e) {
    return internalError(e, 'exchangeLoginCode');
  }

  const config = await getInstallationConfig();
  const displayName = await getDisplayName(record.accountId);
  await heartbeat({ kind: 'user', id: record.accountId });

  return commonResponse(config, {
    token,
    accountId: record.accountId || null,
    isAdmin: record.isAdmin === true,
    permittedProjects,
    permittedCanvasKeys: 'all',
    displayName,
    expiresAt,
    qaAvailable: qaAccountAllowed(config, record.accountId || ''),
  });
}

import api, { route } from '@forge/api';
import { getInstallationConfig } from '../../lib/config.js';
import { errorResult } from '../../lib/errors.js';
import { isPinPosition } from '../../shared/pinPosition.js';
import { canonicalUrl, MAX_URL_CHARS } from '../../shared/urlNormalize.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { isLicensedUser } from '../../lib/license.js';
import { buildIssueDescription, sanitiseBodyAdf } from '../../lib/issueDescription.js';
import { writeMetadata } from '../../lib/metadata.js';
import { normaliseTextChange } from '../../lib/metadataModel.js';
import { recordPinForBinding } from '../../lib/bindings.js';
import { pairingService } from '../../lib/credentials.js';
import { kvsGet, kvsSet, kvsDelete } from '../../lib/kvs.js';
import { setCanvasThumbnailResult, setCanvasThumbnailNoteResult } from '../../lib/canvasRegistry.js';
import { isGeneratedCanvasKey, resolveCanvas } from '../../lib/canvasIdentity.js';
import {
  prefillConfigKey,
  prefillDescriptionEntries,
  readCanvasPrefill,
  splitPrefillForCreate,
} from '../../lib/fieldPrefill.js';
import { dedupeDetails, claimDedupe, releaseDedupe, rememberCreatedIssue } from '../../lib/issueDedupe.js';
import { recordPinInIndex } from '../../lib/readModel.js';
import { ensureSeedThumbnail } from '../../lib/canvasTickets.js';
import { rateLimitedResult } from '../../lib/rateLimit.js';
import { recordWriteSpend } from '../../lib/spendLedger.js';
import { readScreenshotUpload, deleteScreenshotUpload } from './screenshotUpload.js';
import { attachScreenshot } from './attachments.js';
import { MAX_ATTACHMENTS_PER_TICKET } from '../../shared/attachmentLimits.js';
import { projectIsAllowed } from './qaRaise.js';


/**
 * Field IDs on the Create screen for this project + issue type, or null when
 * Jira will not say. D41 uses this to decide whether a mapped auxiliary value
 * can be written or must fall back to the description.
 */
async function readCreateScreenFields(projectKey, issueTypeId) {
  const ids = new Set();
  let startAt = 0;

  try {
    for (let page = 0; page < 5; page += 1) {
      const res = await api.asApp().requestJira(
        route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${issueTypeId}?startAt=${startAt}`,
      );
      if (!res.ok) return null;
      const data = await res.json();

      // The endpoint answers `fields: [{ fieldId, … }]`; older shapes answer a
      // `fields` object keyed by field id. Accept both rather than guessing.
      if (Array.isArray(data && data.fields)) {
        data.fields.forEach((field) => {
          if (field && field.fieldId) ids.add(String(field.fieldId));
        });
      } else if (data && data.fields && typeof data.fields === 'object') {
        Object.keys(data.fields).forEach((id) => ids.add(id));
      }

      const isLast = data && data.isLast !== undefined
        ? data.isLast
        : !data || !data.total || (startAt + (data.maxResults || 0)) >= data.total;
      if (isLast || !Array.isArray(data && data.fields)) break;
      startAt += data.maxResults || data.fields.length;
      if (!data.maxResults && !data.fields.length) break;
    }
  } catch (e) {
    return null;
  }

  return ids.size > 0 ? ids : null;
}

async function readPrefillConfig(canvasKey) {
  if (!canvasKey) return [];
  try {
    const raw = await kvsGet(prefillConfigKey(canvasKey));
    return readCanvasPrefill(raw);
  } catch (e) {
    return [];
  }
}

async function requestCreateIssue(fields) {
  const res = await api.asApp().requestJira(
    route`/rest/api/3/issue?overrideScreenSecurity=true&overrideEditableFlag=true`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    },
  );

  if (res.ok) {
    return { ok: true, created: await res.json() };
  }

  let raw = '';
  try {
    raw = await res.text();
  } catch (e) {
    raw = '';
  }

  let body = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch (e) {
    body = null;
  }

  let retryAfter = null;
  try {
    retryAfter = res && res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('Retry-After')
      : null;
  } catch (e) {
    retryAfter = null;
  }

  return {
    ok: false,
    status: res.status,
    retryAfter,
    details: {
      status: res.status,
      errorMessages: (body && body.errorMessages) || [],
      errors: (body && body.errors) || {},
      raw: body ? undefined : String(raw).slice(0, 1000),
    },
  };
}

export async function createIssue(payload, claims) {
  const canvasId = payload && payload.canvasId;
  const rawUrl = payload && payload.url;
  const pinPosition = payload && payload.pinPosition;
  const selector = (payload && payload.selector) || null;
  const rawSummary = payload && payload.summary;
  const issueTypeId = payload && payload.issueTypeId;
  const projectKey = payload && payload.projectKey;
  const rawTextChange = payload && payload.textChange;

  if (typeof canvasId !== 'string' || canvasId.length === 0) {
    return errorResult('BAD_REQUEST', 'canvasId is required.');
  }
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return errorResult('BAD_REQUEST', 'url is required.');
  }
  if (typeof pinPosition !== 'string' || pinPosition.length === 0) {
    return errorResult('BAD_REQUEST', 'pinPosition is required.');
  }
  if (!isPinPosition(pinPosition)) {
    return errorResult('VALIDATION_ERROR', 'pinPosition must be "relX,relY" or "absX,absY".');
  }
  if (typeof rawSummary !== 'string' || rawSummary.length === 0) {
    return errorResult('BAD_REQUEST', 'summary is required.');
  }
  if (typeof issueTypeId !== 'string' || issueTypeId.length === 0) {
    return errorResult('BAD_REQUEST', 'issueTypeId is required.');
  }
  if (typeof projectKey !== 'string' || projectKey.length === 0) {
    return errorResult('BAD_REQUEST', 'projectKey is required.');
  }

  // The suggestion is stored for the post-creation preview (D35) as well as in
  // the human-readable description. Reject a malformed pair rather than
  // storing half of it.
  let textChange = null;
  if (rawTextChange !== undefined && rawTextChange !== null) {
    const original = rawTextChange && rawTextChange.original;
    const suggested = rawTextChange && rawTextChange.suggested;
    if (
      typeof original !== 'string'
      || typeof suggested !== 'string'
      || original.trim().length === 0
      || suggested.trim().length === 0
      || original.length > 2000
      || suggested.length > 2000
    ) {
      return errorResult(
        'VALIDATION_ERROR',
        'textChange requires original and suggested strings up to 2000 characters.',
      );
    }
    textChange = normaliseTextChange(rawTextChange);
  }

  const rawAttachmentIds = payload && payload.attachmentUploadIds;
  if (rawAttachmentIds !== undefined && rawAttachmentIds !== null && !Array.isArray(rawAttachmentIds)) {
    return errorResult('VALIDATION_ERROR', 'attachmentUploadIds must be an array.');
  }
  const attachmentUploadIds = Array.isArray(rawAttachmentIds) ? rawAttachmentIds : [];
  if (attachmentUploadIds.length > MAX_ATTACHMENTS_PER_TICKET) {
    return errorResult(
      'VALIDATION_ERROR',
      `At most ${MAX_ATTACHMENTS_PER_TICKET} files can be attached to one ticket (a recording counts as one).`,
    );
  }
  const rawAttachmentFailures = payload && payload.attachmentFailures;
  const declaredAttachmentFailures = Number.isInteger(rawAttachmentFailures) && rawAttachmentFailures > 0
    ? Math.min(rawAttachmentFailures, MAX_ATTACHMENTS_PER_TICKET)
    : 0;

  const isGuest = Boolean(claims && claims.scope === 'guest_create');
  let guest = null;
  let invite = null;
  let bindingId = null;
  const assigneeAccountId = (payload && payload.assigneeAccountId) || null;

  if (isGuest) {
    if (!canAccessCanvas(claims, canvasId)) {
      return errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.');
    }

    // Identity is fixed at issuance (D30), and the invitation state is checked
    // on every write so deactivation takes effect immediately rather than at
    // the next session renewal.
    const pairingId = claims && claims.pairingId;
    const pairing = pairingId ? await pairingService.getPairing(pairingId) : null;
    if (!pairing || pairing.state !== 'active') {
      return errorResult('INSUFFICIENT_SCOPE', 'This invitation is no longer active.');
    }

    invite = await kvsGet(`canvasTokens:${pairing.inviteToken}`);
    if (!invite || invite.scope !== 'guest_create' || invite.revoked || invite.state === 'inactive') {
      return errorResult('INSUFFICIENT_SCOPE', 'This invitation is paused or revoked.');
    }
    if (!invite.guestName || !invite.guestEmail) {
      return errorResult('VALIDATION_ERROR', 'This link predates named invitations. Ask for a new one.');
    }

    guest = { name: invite.guestName, email: invite.guestEmail };
    bindingId = invite.bindingId || null;

    if (typeof assigneeAccountId !== 'string' || assigneeAccountId.length === 0) {
      return errorResult('VALIDATION_ERROR', 'assigneeAccountId is required when creating guest tickets.');
    }
    if (!(await isLicensedUser(assigneeAccountId))) {
      return errorResult('VALIDATION_ERROR', 'Guest tickets must be assigned to a licensed JiraTack user.');
    }
  }

  if (!(await projectIsAllowed(projectKey, claims, { requireLive: true }))) {
    return errorResult('INSUFFICIENT_SCOPE', 'You cannot create pins in this project.');
  }

  const config = await getInstallationConfig();
  const projectConfig = (config.projects && config.projects[projectKey]) || null;
  if (projectConfig && projectConfig.enabled === false) {
    return errorResult('PROJECT_DISABLED', 'JiraTack is disabled for this project.');
  }

  const canonical = canonicalUrl(rawUrl);
  if (!/^https?:\/\//i.test(canonical)) {
    return errorResult('VALIDATION_ERROR', 'url must be an absolute http(s) URL.');
  }
  // The URL reaches the description twice (text and href) and the issue
  // property once; an unbounded one is the same payload problem (M-3).
  if (canonical.length > MAX_URL_CHARS) {
    return errorResult('VALIDATION_ERROR', `url must be ${MAX_URL_CHARS} characters or fewer.`);
  }
  const summary = rawSummary.startsWith('[JiraTack]') ? rawSummary : `[JiraTack] ${rawSummary}`;

  // Identity is the key the client sends. A key with no record means the
  // canvas was deleted; there is no lazy creation and no name fallback.
  const resolvedCanvas = await resolveCanvas({ canvasKey: canvasId });
  if (!resolvedCanvas) return errorResult('NOT_FOUND', 'That canvas is no longer available.');
  const canvasKey = resolvedCanvas.key;
  // `pin.canvas` is a label, `pin.canvasId` is the key: never write an id into
  // the name field, which is what made grouping ambiguous.
  const canvasLabel = resolvedCanvas.name || canvasKey;

  // An identical capture submitted again within the window is the same
  // ticket. This fires before Jira is called, so a lost reply cannot produce
  // two issues with two keys (and two pins on the same word).
  const dedupe = dedupeDetails({
    canvas: canvasKey,
    url: canonical,
    summary,
    textChange,
    selector,
    pinPosition,
  });
  // Reserve the capture before creating anything (D81). Two submissions that
  // arrive together both used to read "no duplicate" and both create; the
  // compare-and-set makes the second wait for the first's answer instead.
  const claim = await claimDedupe(dedupe);
  if (claim && claim.duplicate) {
    const recent = claim.duplicate;
    // The ticket predates this read — but maybe also the index. Refresh its
    // entries so a deduplicated create still heals instead of just hitting.
    try {
      await recordPinInIndex({ canvasKey, url: canonical, issueKey: recent.key });
    } catch (e) {
      // Best-effort; the repair path covers a miss.
    }
    return {
      ok: true,
      data: {
        key: recent.key,
        id: recent.id,
        configVersion: '',
        deduplicated: true,
        warnings: [],
      },
    };
  }
  if (!claim || claim.ok !== true) {
    // Another invocation is still creating this exact ticket. Refusing is the
    // honest answer: a second create would be the duplicate we are preventing.
    return errorResult(
      'INTERNAL',
      'That ticket is already being created. Give it a moment, then check the canvas.',
    );
  }

  // Spend ledger: one point per completed Jira write (create, property,
  // each attachment). Declared before the seed-thumbnail branch counts its
  // writes — a declaration after that branch once threw a ReferenceError on
  // every first-ticket create (D61).
  let writePoints = 1;

  // Canvas card preview (D43): captured locally by the reviewer's browser and
  // stored on the canvas record, so it can never drift from the canvas key.
  const thumbnail = payload && payload.canvasThumbnail;
  const thumbnailNote = payload && typeof payload.canvasThumbnailNote === 'string'
    ? payload.canvasThumbnailNote.slice(0, 200)
    : '';
  const alreadyCaptured = Boolean(
    resolvedCanvas.thumbnailVersion === 2 && resolvedCanvas.thumbnail,
  );
  const usableThumbnail = typeof thumbnail === 'string'
    && thumbnail.indexOf('data:image/') === 0
    && thumbnail.length <= 150000;
  if (!alreadyCaptured) {
    try {
      if (usableThumbnail) {
        // A busy lock is a null result, not a throw: check it instead of
        // treating the preview as stored (RA-4).
        const result = await setCanvasThumbnailResult(canvasKey, thumbnail);
        if (result.status !== 'written') {
          console.error('[JiraTack] Canvas preview not stored:', canvasKey, result.status);
        }
      } else {
        // Record the reason, so "not captured" is diagnosable instead of a
        // blind end state (D43).
        const result = await setCanvasThumbnailNoteResult(
          canvasKey,
          thumbnailNote || (thumbnail ? 'The captured image was too large to store.' : 'The browser sent no image.'),
        );
        if (result.status !== 'written') {
          console.error('[JiraTack] Canvas preview note not stored:', canvasKey, result.status);
        }
      }
    } catch (e) {
      console.error('[JiraTack] Canvas preview write failed:', e && e.message ? e.message : e);
    }
  }

  // First capture also lands on the seed ticket: the thumbnail is attached
  // there and referenced centered inline in its description, so the canvas
  // ticket carries the page image, not just the record. Seed keys are real
  // issue keys; generated keys have no ticket. Best-effort: the record
  // thumbnail above is the source of truth for cards.
  if (usableThumbnail && canvasKey && !isGeneratedCanvasKey(canvasKey)) {
    try {
      const seedShot = await ensureSeedThumbnail(canvasKey, thumbnail);
      if (seedShot && seedShot.attached) writePoints += 1;
      if (seedShot && seedShot.described) writePoints += 1;
    } catch (e) {
      console.error('[JiraTack] Seed thumbnail failed:', e && e.message ? e.message : e);
    }
  }

  // Canvas field pre-fills (D41): a value is written only when the target field
  // is on this ticket's Create screen; everything else lands in the
  // description, so a canvas note is never silently dropped.
  const prefill = await readPrefillConfig(canvasKey);
  let prefillValues = {};
  let prefillFallback = [];
  let prefillVerified = true;
  if (prefill.length > 0) {
    const needsScreen = prefill.some((field) => field.fieldId);
    const available = needsScreen ? await readCreateScreenFields(projectKey, issueTypeId) : null;
    if (needsScreen && available === null) prefillVerified = false;
    const split = splitPrefillForCreate(prefill, available);
    prefillValues = split.writable;
    prefillFallback = split.fallback;
  }

  // The client-supplied body, console log and capture context are bounded
  // (DESCRIPTION_LIMITS), so no oversized payload reaches Jira (M-3).
  const description = buildIssueDescription({
    guest,
    bodyAdf: sanitiseBodyAdf(payload.descriptionAdf),
    pageUrl: canonical,
    consoleLog: payload.consoleLog,
    capture: payload.captureContext,
    extras: prefillDescriptionEntries(prefillFallback),
  });

  const labels = ['jiratack'];
  if (isGuest) labels.push('jiratack-guest');

  const fields = {
    summary,
    description,
    issuetype: { id: issueTypeId },
    project: { key: projectKey },
    labels,
  };
  Object.keys(prefillValues).forEach((fieldId) => {
    fields[fieldId] = prefillValues[fieldId];
  });
  // P-03: the delegator is credited as reporter, guest or not. If Jira refuses
  // (issuer deactivated or not assignable), the create is retried without it
  // below.
  fields.reporter = { accountId: claims.sub };
  if (payload.priorityId) {
    fields.priority = { id: payload.priorityId };
  }
  if (assigneeAccountId) {
    fields.assignee = { accountId: assigneeAccountId };
  }
  if (payload.parentKey) {
    fields.parent = { key: payload.parentKey };
  }

  let attempt = await requestCreateIssue(fields);
  let reporterDropped = false;
  if (
    !attempt.ok
    && isGuest
    && fields.reporter
    && (attempt.status === 400 || attempt.status === 422)
  ) {
    // The issuer may be deactivated or unassignable. Attribution is desirable,
    // not essential: retry without reporter and report the degradation.
    const withoutReporter = { ...fields };
    delete withoutReporter.reporter;
    const retry = await requestCreateIssue(withoutReporter);
    if (retry.ok) {
      attempt = retry;
      reporterDropped = true;
    }
  }
  if (!attempt.ok) {
    console.error('[JiraTack] Jira createIssue rejected:', attempt.details);
    // Nothing was filed: give the reservation back so a retry is not blocked.
    await releaseDedupe(claim);
    if (attempt.status === 400 || attempt.status === 422) {
      return errorResult('VALIDATION_ERROR', 'Jira rejected the issue payload.', attempt.details);
    }
    if (Number(attempt.status) === 429) {
      // The pool is exhausted: fail as retryable, never as INTERNAL, so the
      // reviewer waits instead of resubmitting into the storm. A denied create
      // spends no ledger points — only completed writes are counted.
      return rateLimitedResult(attempt.status, () => attempt.retryAfter, 'ticket creation');
    }
    return errorResult('INTERNAL', `Jira issue creation failed with HTTP ${attempt.status}.`, attempt.details);
  }

  // Recorded once, at the end, for the writes that actually landed —
  // failures keep their own warnings, not ledger rows.
  const created = attempt.created;
  if (!created || !created.key) {
    await releaseDedupe(claim);
    return errorResult('INTERNAL', 'Issue creation failed with an unknown response.');
  }
  // Record the guard immediately, before metadata, attachments and the canvas
  // summary: a retry can arrive while any of those are still running.
  await rememberCreatedIssue(dedupe, created);

  // Read-model index (best-effort cache; the JQL repair path heals misses).
  // A failure here must not fail the ticket, so this never throws — but the
  // await keeps ordering deterministic for the tests that assert the entry.
  try {
    await recordPinInIndex({ canvasKey: canvasKey || null, url: canonical, issueKey: created.key });
  } catch (e) {
    console.error('[JiraTack] Read-model index write failed:', e && e.message ? e.message : e);
  }

  // Record the reviewer binding only after Jira has accepted the ticket, so a
  // rejected create never consumes a slot or a pin count (D24). A binding
  // failure must not fail the ticket.
  if (isGuest && bindingId) {
    try {
      await recordPinForBinding(bindingId, { canvasKey });
    } catch (e) {
      console.error('[JiraTack] Binding pin write failed:', e && e.message ? e.message : e);
    }
  }

  const metadataResult = await writeMetadata(created.key, {
    bindingId: bindingId || undefined,
    pairingId: isGuest && claims ? claims.pairingId : undefined,
    guest: guest || undefined,
    pin: {
      canvas: canvasLabel,
      canvasId: canvasKey || undefined,
      url: canonical,
      position: pinPosition,
      selector,
    },
    capture: payload && payload.captureContext ? payload.captureContext : undefined,
    textChange: textChange || undefined,
    version: 1,
  });
  if (!metadataResult.ok) {
    // The ticket exists but is invisible to JiraTack; surface it rather than
    // letting it become a silent orphan.
    console.error('[JiraTack] Created issue without metadata:', created.key);
  } else {
    writePoints += 1;
  }

  let failedAttachments = declaredAttachmentFailures;
  // A screenshot the reviewer captured but the ticket lost is a recorded
  // reason (D61), not a silent drop: the move path already warns
  // `screenshot-not-attached`, and creation matches it. Only an upload the
  // client actually sent can warn — unless the capture existed and its
  // upload failed client-side, which the client reports via
  // `screenshotExpected` (a capture that never happened, or one the
  // reviewer removed, carries no id and stays quiet).
  let screenshotExpected = payload && payload.screenshotExpected === true;
  let screenshotAttached = false;
  const screenshotUploadId = payload && payload.screenshotUploadId;
  const hasScreenshot = typeof screenshotUploadId === 'string' && screenshotUploadId.length > 0;
  if (hasScreenshot) screenshotExpected = true;

  // Attachments are independent, so they attach together (D67): a serial loop
  // made the response — and the client's bridge budget — the sum of every
  // file, which timed out as soon as one attachment was a video. Each one is
  // still isolated: a single failure costs neither the ticket nor the others.
  async function attachUpload(uploadId, { isScreenshot }) {
    const read = await readScreenshotUpload(uploadId, claims);
    if (!read.ok) {
      if (isScreenshot) {
        console.error(
          '[JiraTack] Screenshot upload unusable:',
          read.error && read.error.error && read.error.error.code,
        );
      } else {
        console.error('[JiraTack] Attachment upload unusable:', uploadId);
      }
      return;
    }
    try {
      await attachScreenshot(created.key, read.dataUrl, read.filename);
      writePoints += 1;
      if (isScreenshot) screenshotAttached = true;
    } catch (e) {
      if (isScreenshot) {
        console.error('[JiraTack] Screenshot attachment failed:', e);
      } else {
        console.error('[JiraTack] Attachment failed:', e);
        failedAttachments += 1;
      }
    } finally {
      await deleteScreenshotUpload(uploadId, read.chunkCount);
    }
  }

  const pendingAttachments = [];
  if (hasScreenshot) pendingAttachments.push(attachUpload(screenshotUploadId, { isScreenshot: true }));
  for (const uploadId of attachmentUploadIds) {
    if (typeof uploadId !== 'string' || uploadId.length === 0) continue;
    pendingAttachments.push(attachUpload(uploadId, { isScreenshot: false }));
  }
  await Promise.all(pendingAttachments);

  // A new pin changes counts and may create a canvas; drop the creator's cached
  // dashboard summary so it refreshes on their next visit (D43).
  if (claims && claims.sub) {
    try {
      await kvsDelete(`canvasSummary:${claims.sub}`);
    } catch (e) {
      // TTL still bounds staleness.
    }
  }

  const warnings = [];
  if (!metadataResult.ok) warnings.push('metadata-not-stored');
  if (failedAttachments > 0) warnings.push('attachment-failed');
  if (screenshotExpected && !screenshotAttached) warnings.push('screenshot-not-attached');
  if (reporterDropped) warnings.push('reporter-not-set');
  if (!prefillVerified) warnings.push('prefill-unverified');
  if (prefillFallback.some((field) => field.fieldId)) warnings.push('prefill-field-fallback');

  // Ledger write is telemetry: it must not fail the ticket.
  try {
    await recordWriteSpend(claims && claims.aud, writePoints);
  } catch (e) {
    // ignore
  }

  return {
    ok: true,
    data: {
      key: created.key,
      id: created.id,
      configVersion: config.configVersion || '',
      warning: warnings[0],
      warnings,
    },
  };
}

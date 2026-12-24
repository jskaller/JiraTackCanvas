import { errorResponse, STATUS_BY_CODE, internalErrorResponse } from '../lib/errors.js';
import { authenticate } from './middleware/auth.js';
import { exchangeToken, exchangeLoginCode } from './actions/exchangeToken.js';
import { exchangeGuestCode } from './actions/exchangeGuestCode.js';
import { getPinsForCanvasAndUrl } from './actions/getPins.js';
import { createIssue } from './actions/createIssue.js';
import { getTransitions } from './actions/transitions.js';
import { updateIssue } from './actions/updateIssue.js';
import { updatePinPosition } from './actions/updatePinPosition.js';
import { searchUsers } from './actions/searchUsers.js';
import { getPriorities } from './actions/priorities.js';
import { getIssueTypes } from './actions/getIssueTypes.js';
import { getStyleGuide } from './actions/getStyleGuide.js';
import { qaGetDecisions, qaSaveDecisions } from './actions/qaDecisions.js';
import { qaGetIgnore, qaSetIgnore } from './actions/qaIgnore.js';
import { qaRaise } from './actions/qaRaise.js';
import { qaContainer } from './actions/qaContainer.js';
import { qaToggleFinding } from './actions/qaToggleFinding.js';
import { qaDictionary } from './actions/qaDictionary.js';
import { qaWordPacks } from './actions/qaWordPacks.js';
import { qaGetTickets } from './actions/qaGetTickets.js';
import { qaGetTicket } from './actions/qaGetTicket.js';
import { qaDictionaries } from './actions/qaDictionaries.js';
import { qaCreateMeta } from './actions/qaCreateMeta.js';
import { qaDraft } from './actions/qaDraft.js';
import { qaSubmit } from './actions/qaSubmit.js';
import { qaAttach } from './actions/qaAttach.js';
import { listCanvasesForUser } from './actions/listCanvasesForUser.js';
import { createCanvas } from './actions/createCanvas.js';
import { beginScreenshotUpload, uploadScreenshotChunk } from './actions/screenshotUpload.js';
import { attachmentLimits } from './actions/attachmentLimits.js';
import { getInstallationConfig } from '../lib/config.js';
import { qaAccountAllowed } from '../lib/qaAccess.js';
import { requireAdminClaims } from '../lib/access.js';
import { runWithUsage, setUsageContext, logUsage } from '../lib/usage.js';

const JSON_HEADERS = { 'Content-Type': ['application/json'] };

// A request body is parsed in memory before any action runs. Forge's ceiling is
// community-measured at ~5 MiB; refusing anything larger keeps a hostile body
// from costing a parse and a peak allocation (D102).
const MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Phase 1 counters need the hashed identity on the usage line. Authenticate
 * here so every branch records it the same way; failures log without hashes.
 */
async function authed(req, context, scopes, payload) {
  const auth = await authenticate(req, context, scopes);
  if (auth && auth.ok) setUsageContext({ claims: auth.claims, payload });
  return auth;
}

// QA pack actions (D51/D144): the session claim must be true, guests are never
// allowed, and the current installation allowlist is re-read so removing a
// user takes effect on their next QA call (within the config cache window).
async function qaAuthed(req, context, scopes, payload) {
  const auth = await authed(req, context, scopes, payload);
  if (!auth || !auth.ok) return auth;
  const claims = auth.claims || {};
  if (claims.qaAvailable !== true || claims.scope === 'guest_create') {
    return {
      ok: false,
      error: errorResponse('UPGRADE_REQUIRED', 'The QA pack is not enabled for this installation.'),
    };
  }
  let config = null;
  try {
    config = await getInstallationConfig();
  } catch (e) {
    config = null;
  }
  if (!qaAccountAllowed(config, claims.sub)) {
    return {
      ok: false,
      error: errorResponse('UPGRADE_REQUIRED', 'The QA pack is not enabled for this installation.'),
    };
  }
  return auth;
}

function envelope(result) {
  if (result && result.ok === true) {
    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify(result),
    };
  }
  let error;
  if (result && result.error && result.error.code) {
    error = result.error;
  } else if (result && result.code) {
    error = result;
  } else {
    error = { code: 'INTERNAL', message: 'Unknown error', details: null };
  }
  const statusCode = STATUS_BY_CODE[error.code] || 500;
  return {
    statusCode,
    headers: JSON_HEADERS,
    body: JSON.stringify({ ok: false, error }),
  };
}

export const handler = async (req, context) => runWithUsage(async () => {
  let action = 'unknown';
  const startMs = Date.now();
  function finish(result) {
    logUsage({ action, ok: Boolean(result && result.ok === true), durationMs: Date.now() - startMs });
    return envelope(result);
  }

  if (req.method && req.method.toUpperCase() !== 'POST') {
    return finish(errorResponse('BAD_REQUEST', 'Only POST is supported.'));
  }

  const rawBody = (req && req.body) || '{}';
  // A platform body is always a string; refuse anything else rather than
  // reporting a size problem it does not have.
  if (typeof rawBody !== 'string') {
    return finish(errorResponse('BAD_REQUEST', 'Request body must be a string.'));
  }
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
    return finish(errorResponse('PAYLOAD_TOO_LARGE', 'Request body is too large.'));
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch (e) {
    return finish(errorResponse('BAD_REQUEST', 'Request body must be valid JSON.'));
  }

  const requestedAction = body && body.action;
  action = typeof requestedAction === 'string' && requestedAction.length > 0 ? requestedAction : 'unknown';
  const payload = (body && body.payload) || {};

  if (typeof requestedAction !== 'string' || requestedAction.length === 0) {
    return finish(errorResponse('BAD_REQUEST', 'Missing action.'));
  }

  console.log(`[JiraTack] api action: ${action}`);

  try {
    if (action === 'exchangeToken') {
      return finish(await exchangeToken(payload, req));
    }

    // The code is the credential; there is no session to authenticate yet.
    if (action === 'exchangeLoginCode') {
      return finish(await exchangeLoginCode(payload, req));
    }

    // Flow 2/4 (D46): a sponsor's short guest code for the same credential.
    if (action === 'exchangeGuestCode') {
      return finish(await exchangeGuestCode(payload, req));
    }

    if (action === 'getPinsForCanvasAndUrl') {
      const auth = await authed(req, context, ['create', 'view', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await getPinsForCanvasAndUrl(payload, auth.claims));
    }

    if (action === 'createIssue') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await createIssue(payload, auth.claims));
    }

    if (action === 'beginScreenshotUpload') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await beginScreenshotUpload(payload, auth.claims));
    }

    if (action === 'uploadScreenshotChunk') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await uploadScreenshotChunk(payload, auth.claims));
    }

    if (action === 'attachmentLimits') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await attachmentLimits());
    }

    if (action === 'getTransitions') {
      const auth = await authed(req, context, ['create', 'view', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await getTransitions(payload, auth.claims));
    }

    if (action === 'updateIssue') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await updateIssue(payload, auth.claims));
    }

    if (action === 'updatePinPosition') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await updatePinPosition(payload, auth.claims));
    }

    if (action === 'searchUsers') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await searchUsers(payload, auth.claims));
    }

    if (action === 'getPriorities') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await getPriorities(payload, auth.claims));
    }

    if (action === 'getIssueTypes') {
      const auth = await authed(req, context, ['create', 'universal', 'guest_create'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await getIssueTypes(payload, auth.claims));
    }

    // D51: the QA pack is not available to guests, so neither is its config.
    if (action === 'getStyleGuide') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await getStyleGuide(payload, auth.claims));
    }

    // Q7: a reviewer's decisions follow them between browsers and are never
    // shared, so the store is keyed by account and guests have no access.
    if (action === 'qaGetDecisions') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaGetDecisions(payload, auth.claims));
    }

    if (action === 'qaSaveDecisions') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaSaveDecisions(payload, auth.claims));
    }

    // Q17: the ignore list is shared canvas config, written only by people who
    // can already use the pack on that canvas.
    if (action === 'qaGetIgnore') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaGetIgnore(payload, auth.claims));
    }

    if (action === 'qaSetIgnore') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaSetIgnore(payload, auth.claims));
    }

    // Q1: one epic per canvas, one task per work item, updated in place.
    if (action === 'qaRaise') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaRaise(payload, auth.claims));
    }

    // Where this canvas raises into: an epic, or a project. Chosen deliberately,
    // because a raise must never invent a target.
    if (action === 'qaContainer') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaContainer(payload, auth.claims));
    }

    // One finding, one click, written straight to the work item's ticket.
    if (action === 'qaToggleFinding') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaToggleFinding(payload, auth.claims));
    }

    // Sector word packs: the catalogue, one pack's words, and the canvas switch.
    if (action === 'qaWordPacks') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaWordPacks(payload, auth.claims));
    }

    // The site's spelling dictionary: correct words, shared by every canvas.
    if (action === 'qaDictionary') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaDictionary(payload, auth.claims));
    }

    // The tickets this page has already been raised to, so the panel can link
    // to them and attach a re-added comparison to one after a reload.
    if (action === 'qaDictionaries') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaDictionaries(payload, auth.claims));
    }

    if (action === 'qaGetTickets') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaGetTickets(payload, auth.claims));
    }

    if (action === 'qaGetTicket') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaGetTicket(payload, auth.claims));
    }

    // D125: the scan wizard — create schema, drafts, reviewed submit, attach.
    if (action === 'qaCreateMeta') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaCreateMeta(payload, auth.claims));
    }

    if (action === 'qaDraft') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaDraft(payload, auth.claims));
    }

    if (action === 'qaSubmit') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaSubmit(payload, auth.claims));
    }

    if (action === 'qaAttach') {
      const auth = await qaAuthed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await qaAttach(payload, auth.claims));
    }

    if (action === 'listCanvasesForUser') {
      const auth = await authed(req, context, ['create', 'view', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      return finish(await listCanvasesForUser(payload, auth.claims));
    }

    if (action === 'createCanvas') {
      const auth = await authed(req, context, ['create', 'universal'], payload);
      if (!auth.ok) return finish(auth);
      // Scope alone is not proof of admin rights; the claim is resolved at
      // issuance because web triggers have no user identity for asUser().
      const denied = requireAdminClaims(auth.claims, 'Only Jira admins can create canvases.');
      if (denied) return finish(denied);
      return finish(await createCanvas(payload, auth.claims));
    }

    return finish(errorResponse('BAD_REQUEST', `Unknown action: ${action}`));
  } catch (e) {
    return finish(internalErrorResponse(e, 'webtrigger'));
  }
});

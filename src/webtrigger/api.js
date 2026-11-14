import { errorResponse, STATUS_BY_CODE } from '../lib/errors.js';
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
import { qaLangPack } from './actions/qaLangPack.js';
import { qaGetTickets } from './actions/qaGetTickets.js';
import { listCanvasesForUser } from './actions/listCanvasesForUser.js';
import { createCanvas } from './actions/createCanvas.js';
import { beginScreenshotUpload, uploadScreenshotChunk } from './actions/screenshotUpload.js';
import { attachmentLimits } from './actions/attachmentLimits.js';
import { requireAdminClaims } from '../lib/access.js';

const JSON_HEADERS = { 'Content-Type': ['application/json'] };

function envelope(result, options = {}) {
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
  const statusCode = options.okStatus ? 200 : (STATUS_BY_CODE[error.code] || 500);
  return {
    statusCode,
    headers: JSON_HEADERS,
    body: JSON.stringify({ ok: false, error }),
  };
}

export const handler = async (req, context) => {
  if (req.method && req.method.toUpperCase() !== 'POST') {
    return envelope(errorResponse('BAD_REQUEST', 'Only POST is supported.'));
  }

  let body;
  try {
    body = JSON.parse((req && req.body) || '{}');
  } catch (e) {
    return envelope(errorResponse('BAD_REQUEST', 'Request body must be valid JSON.'));
  }

  const action = body && body.action;
  const payload = (body && body.payload) || {};

  if (typeof action !== 'string' || action.length === 0) {
    return envelope(errorResponse('BAD_REQUEST', 'Missing action.'));
  }

  console.log(`[JiraTack] api action: ${action}`);

  try {
    if (action === 'exchangeToken') {
      return envelope(await exchangeToken(payload, req));
    }

    // The code is the credential; there is no session to authenticate yet.
    if (action === 'exchangeLoginCode') {
      return envelope(await exchangeLoginCode(payload, req));
    }

    // Flow 2/4 (D46): a sponsor's short guest code for the same credential.
    if (action === 'exchangeGuestCode') {
      return envelope(await exchangeGuestCode(payload, req));
    }

    if (action === 'getPinsForCanvasAndUrl') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await getPinsForCanvasAndUrl(payload, auth.claims));
    }

    if (action === 'createIssue') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await createIssue(payload, auth.claims));
    }

    if (action === 'beginScreenshotUpload') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await beginScreenshotUpload(payload, auth.claims));
    }

    if (action === 'uploadScreenshotChunk') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await uploadScreenshotChunk(payload, auth.claims));
    }

    if (action === 'attachmentLimits') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await attachmentLimits());
    }

    if (action === 'getTransitions') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await getTransitions(payload, auth.claims));
    }

    if (action === 'updateIssue') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await updateIssue(payload, auth.claims));
    }

    if (action === 'updatePinPosition') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await updatePinPosition(payload, auth.claims));
    }

    if (action === 'searchUsers') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await searchUsers(payload, auth.claims));
    }

    if (action === 'getPriorities') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await getPriorities(payload, auth.claims));
    }

    if (action === 'getIssueTypes') {
      const auth = await authenticate(req, context, ['create', 'universal', 'guest_create']);
      if (!auth.ok) return envelope(auth);
      return envelope(await getIssueTypes(payload, auth.claims), { okStatus: true });
    }

    // D51: the QA pack is not available to guests, so neither is its config.
    if (action === 'getStyleGuide') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await getStyleGuide(payload, auth.claims), { okStatus: true });
    }

    // Q7: a reviewer's decisions follow them between browsers and are never
    // shared, so the store is keyed by account and guests have no access.
    if (action === 'qaGetDecisions') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaGetDecisions(payload, auth.claims), { okStatus: true });
    }

    if (action === 'qaSaveDecisions') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaSaveDecisions(payload, auth.claims), { okStatus: true });
    }

    // Q17: the ignore list is shared canvas config, written only by people who
    // can already use the pack on that canvas.
    if (action === 'qaGetIgnore') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaGetIgnore(payload, auth.claims), { okStatus: true });
    }

    if (action === 'qaSetIgnore') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaSetIgnore(payload, auth.claims), { okStatus: true });
    }

    // Q1: one epic per canvas, one task per work item, updated in place.
    if (action === 'qaRaise') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaRaise(payload, auth.claims), { okStatus: true });
    }

    // Where this canvas raises into: an epic, or a project. Chosen deliberately,
    // because a raise must never invent a target.
    if (action === 'qaContainer') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaContainer(payload, auth.claims), { okStatus: true });
    }

    // One finding, one click, written straight to the work item's ticket.
    if (action === 'qaToggleFinding') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaToggleFinding(payload, auth.claims), { okStatus: true });
    }

    // Uploaded language packs: the list and one pair's text.
    if (action === 'qaLangPack') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaLangPack(payload, auth.claims), { okStatus: true });
    }

    // Sector word packs: the catalogue, one pack's words, and the canvas switch.
    if (action === 'qaWordPacks') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaWordPacks(payload, auth.claims), { okStatus: true });
    }

    // The site's spelling dictionary: correct words, shared by every canvas.
    if (action === 'qaDictionary') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaDictionary(payload, auth.claims), { okStatus: true });
    }

    // The tickets this page has already been raised to, so the panel can link
    // to them and attach a re-added comparison to one after a reload.
    if (action === 'qaGetTickets') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await qaGetTickets(payload, auth.claims), { okStatus: true });
    }

    if (action === 'listCanvasesForUser') {
      const auth = await authenticate(req, context, ['create', 'view', 'universal']);
      if (!auth.ok) return envelope(auth);
      return envelope(await listCanvasesForUser(payload, auth.claims));
    }

    if (action === 'createCanvas') {
      const auth = await authenticate(req, context, ['create', 'universal']);
      if (!auth.ok) return envelope(auth);
      // Scope alone is not proof of admin rights; the claim is resolved at
      // issuance because web triggers have no user identity for asUser().
      const denied = requireAdminClaims(auth.claims, 'Only Jira admins can create canvases.');
      if (denied) return envelope(denied);
      return envelope(await createCanvas(payload, auth.claims));
    }

    return envelope(errorResponse('BAD_REQUEST', `Unknown action: ${action}`));
  } catch (e) {
    console.error('[JiraTack] Webtrigger error:', e);
    return envelope(errorResponse('INTERNAL', e && e.message ? e.message : String(e)));
  }
};

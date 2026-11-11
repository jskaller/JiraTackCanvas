import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { listTickets, readEpic } from '../../lib/qaTickets.js';

/**
 * What this page has already been raised to.
 *
 * The panel needs two things from it: a link on each work item, and — after a
 * reload, when the comparisons are gone — a list to attach a new comparison to.
 * Reading is gated exactly like writing: the pack, and access to the canvas.
 */

function validate(payload, claims) {
  if (!claims || typeof claims.sub !== 'string' || claims.sub.length === 0) {
    return { error: errorResult('TOKEN_INVALID', 'A reviewer identity is required.') };
  }
  if (claims.scope === 'guest_create') {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'Guests do not have QA tools.') };
  }
  if (claims.qaAvailable !== true) {
    return { error: errorResult('UPGRADE_REQUIRED', 'The QA pack is not enabled for this installation.') };
  }

  const canvasId = typeof (payload && payload.canvasId) === 'string' ? payload.canvasId.trim() : '';
  if (!canvasId) return { error: errorResult('BAD_REQUEST', 'canvasId is required.') };
  if (!canAccessCanvas(claims, canvasId)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.') };
  }

  const pageUrl = normalizeUrl(typeof (payload && payload.pageUrl) === 'string' ? payload.pageUrl : '');
  if (!pageUrl) return { error: errorResult('BAD_REQUEST', 'pageUrl is required.') };

  return { canvasId, pageUrl };
}

export async function qaGetTickets(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(
    canvasIdsFromPayload({ canvasId: request.canvasId }),
    { scan: true },
  );
  const canvasKey = (canvas && canvas.key) || request.canvasId;

  const [epic, tickets] = await Promise.all([
    readEpic(canvasKey),
    listTickets(canvasKey, request.pageUrl),
  ]);

  return { ok: true, data: { epic, tickets } };
}

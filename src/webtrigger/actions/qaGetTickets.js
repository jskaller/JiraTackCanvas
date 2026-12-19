import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { listTickets, listWorkItems, readContainer } from '../../lib/qaTickets.js';
import { readCanvasQaConfig } from '../../lib/qaCanvasConfig.js';
import { listDrafts, listWizardTickets } from '../../lib/qaWizard.js';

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

  return { accountId: claims.sub, canvasId, pageUrl };
}

export async function qaGetTickets(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');
  const canvasKey = canvas.key;

  const container = await readContainer(canvasKey);
  const qaConfig = await readCanvasQaConfig(canvasKey);
  const [tickets, work, drafts, submitted] = await Promise.all([
    listTickets(canvasKey, request.pageUrl),
    container ? listWorkItems(canvasKey, container.roundId, request.pageUrl) : Promise.resolve([]),
    listDrafts(request.accountId, canvasKey, request.pageUrl),
    listWizardTickets(canvasKey, request.pageUrl),
  ]);

  // Tickets from an earlier round are still on the page and still worth
  // linking, but they are not this round's work: the panel must not offer to
  // update them, because the reviewer chose a different container.
  const current = container
    ? tickets.filter((ticket) => ticket.roundId === container.roundId)
    : [];
  const earlier = tickets.filter((ticket) => !container || ticket.roundId !== container.roundId);

  return {
    ok: true,
    data: {
      // `epic` stays for callers that only want the container key.
      epic: container && container.epicKey
        ? { key: container.epicKey, url: container.url, updatedAt: container.updatedAt }
        : null,
      container,
      language: qaConfig.language,
      tickets: current,
      earlier,
      // Which findings are on each work item's ticket, so a reload can render
      // the rows as they are rather than as if nothing had been filed.
      work,
      // D125: the wizard's drafts and submitted ticket states per tool, so a
      // reload restores Draft/Reviewed/Submitted rows and the form itself.
      wizard: { drafts, submitted },
    },
  };
}

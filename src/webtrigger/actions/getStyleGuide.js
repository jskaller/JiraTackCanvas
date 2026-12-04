import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { readStyleGuide } from '../../lib/qaStyleGuides.js';

/**
 * The QA style guide for one canvas (D51).
 *
 * Kept as its own action rather than riding on `getPins`: a pin fetch is large
 * and polled, and a style guide changes only when someone edits it.
 */
export async function getStyleGuide(payload, claims) {
  const canvasId = payload && payload.canvasId;
  if (typeof canvasId !== 'string' || canvasId.length === 0) {
    return errorResult('BAD_REQUEST', 'canvasId is required.');
  }
  if (!canAccessCanvas(claims, canvasId)) {
    return errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.');
  }

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId }), { scan: true });
  // One shared guide per canvas (D91). The inline blob is only a fallback for
  // a canvas that was never migrated; the response shape never changed, so the
  // extension needs no update.
  const attached = canvas && canvas.styleGuideId ? await readStyleGuide(canvas.styleGuideId) : null;
  const guide = attached || (canvas && canvas.styleGuide) || {};

  return {
    ok: true,
    data: {
      colours: Array.isArray(guide.colours) ? guide.colours : [],
      fonts: Array.isArray(guide.fonts) ? guide.fonts : [],
    },
  };
}

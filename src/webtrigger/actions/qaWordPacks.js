import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { listAllPacks, readAnyPackWords, resolveAnyPackIds } from '../../lib/qaGlossaries.js';
import { readCanvasQaConfig, writeCanvasQaConfig } from '../../lib/qaCanvasConfig.js';

/**
 * Sector packs: the catalogue and the words, plus the per-canvas switch.
 *
 * The words are served as data; the extension checks a term against the packs a
 * canvas has enabled before asking the dictionary. A pack that no canvas
 * enables costs nothing but its catalogue entry.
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

  const op = payload && (payload.op === 'words' || payload.op === 'set') ? payload.op : 'list';
  const canvasId = typeof (payload && payload.canvasId) === 'string' ? payload.canvasId.trim() : '';
  if (canvasId && !canAccessCanvas(claims, canvasId)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.') };
  }
  const id = payload && typeof payload.id === 'string' ? payload.id.trim() : '';
  if (op === 'words' && !id) return { error: errorResult('BAD_REQUEST', 'A pack id is required.') };
  if (op === 'set' && !canvasId) {
    return { error: errorResult('BAD_REQUEST', 'canvasId is required.') };
  }

  return {
    op,
    canvasId,
    id,
    packs: payload && Array.isArray(payload.packs) ? payload.packs : [],
  };
}

export async function qaWordPacks(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  if (request.op === 'words') {
    const pack = await readAnyPackWords(request.id);
    if (!pack) return errorResult('NOT_FOUND', 'That pack does not exist.');
    return { ok: true, data: pack };
  }

  if (request.op === 'set') {
    const config = await writeCanvasQaConfig(
      request.canvasId,
      { packs: await resolveAnyPackIds(request.packs) },
      { by: claims.sub },
    );
    if (!config.ok) return errorResult(config.busy ? 'RATE_LIMITED' : 'INTERNAL', config.error);
    return { ok: true, data: { packs: config.config.packs } };
  }

  const config = request.canvasId ? await readCanvasQaConfig(request.canvasId) : null;
  const enabled = new Set(config ? config.packs : []);
  return {
    ok: true,
    data: {
      packs: (await listAllPacks()).map((pack) => ({ ...pack, enabled: enabled.has(pack.id) })),
    },
  };
}

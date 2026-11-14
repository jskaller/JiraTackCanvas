import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { listLanguagePacks, readLanguagePack } from '../../lib/qaLanguagePacks.js';
import { selectableLanguages } from '../../shared/languages.js';

/**
 * Language packs for the extension.
 *
 * Baseline packs (`en`, `es`) are bundled with the engine; only uploaded packs
 * are fetched here, as data. A pack is a few hundred kilobytes of text, which
 * is the largest thing this API serves.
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
  if (canvasId && !canAccessCanvas(claims, canvasId)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.') };
  }
  return {
    op: payload && payload.op === 'get' ? 'get' : 'list',
    id: payload && typeof payload.id === 'string' ? payload.id.trim() : '',
  };
}

export async function qaLangPack(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  if (request.op === 'get') {
    if (!request.id) return errorResult('BAD_REQUEST', 'A language id is required.');
    const pack = await readLanguagePack(request.id);
    if (!pack) return errorResult('NOT_FOUND', 'That language pack does not exist.');
    return {
      ok: true,
      data: {
        id: pack.id,
        name: pack.name,
        version: pack.version,
        aff: pack.aff,
        dic: pack.dic,
      },
    };
  }

  const stored = await listLanguagePacks();
  return {
    ok: true,
    data: {
      languages: [
        ...selectableLanguages().map((language) => ({
          id: language.id,
          name: language.name,
          version: language.version,
          bundled: true,
        })),
        ...stored.map((pack) => ({
          id: pack.id,
          name: pack.name,
          version: pack.version,
          bundled: false,
          bytes: pack.bytes,
        })),
      ],
    },
  };
}

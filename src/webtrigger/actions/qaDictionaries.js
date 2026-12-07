import { errorResult } from '../../lib/errors.js';
import { getInstallationConfig } from '../../lib/config.js';
import { selectableLanguages } from '../../shared/languages.js';
import { DICTIONARY_CATALOGUE } from '../../shared/dictionaryCatalogue.js';

/**
 * The dictionaries this installation may use (D94).
 *
 * Returns metadata only: the client downloads a pack from its pinned free
 * source when a page needs it. Bundled languages are listed so the dock can
 * resolve a page's code without a second catalogue.
 */
export async function qaDictionaries(payload, claims) {
  if (!claims || typeof claims.sub !== 'string' || claims.sub.length === 0) {
    return errorResult('TOKEN_INVALID', 'A reviewer identity is required.');
  }
  if (claims.scope === 'guest_create') {
    return errorResult('INSUFFICIENT_SCOPE', 'Guests do not have QA tools.');
  }
  if (claims.qaAvailable !== true) {
    return errorResult('UPGRADE_REQUIRED', 'The QA pack is not enabled for this installation.');
  }

  const config = await getInstallationConfig();
  const installed = Array.isArray(config.qaInstalledLanguages)
    ? config.qaInstalledLanguages.filter((code) => typeof code === 'string')
    : [];

  return {
    ok: true,
    data: {
      bundled: selectableLanguages().map((language) => ({
        id: language.id,
        name: language.name,
        nativeName: language.nativeName,
      })),
      installed,
      available: DICTIONARY_CATALOGUE,
    },
  };
}

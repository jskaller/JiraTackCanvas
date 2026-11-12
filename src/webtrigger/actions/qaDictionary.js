import { errorResult } from '../../lib/errors.js';
import { addDictionaryWord, readDictionary, removeDictionaryWord } from '../../lib/qaDictionary.js';

/**
 * The site's spelling dictionary.
 *
 * Reading is part of every spelling scan, so it carries the same gates as the
 * rest of the pack. Writing is a shared decision, like the canvas ignore list:
 * it changes what every reviewer on the installation sees, which is why the
 * panel says so before adding.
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
  const op = payload && (payload.op === 'add' || payload.op === 'remove') ? payload.op : 'get';
  const word = payload && typeof payload.word === 'string' ? payload.word.trim() : '';
  if (op !== 'get' && !word) {
    return { error: errorResult('BAD_REQUEST', 'A word is required.') };
  }
  return { op, word: word.slice(0, 80) };
}

export async function qaDictionary(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  if (request.op === 'add') {
    // Attributed, because one person's entry changes what everyone sees.
    const words = await addDictionaryWord(request.word, { by: claims.sub });
    return { ok: true, data: { words, added: request.word } };
  }
  if (request.op === 'remove') {
    const words = await removeDictionaryWord(request.word);
    return { ok: true, data: { words, removed: request.word } };
  }
  const words = await readDictionary();
  return { ok: true, data: { words } };
}

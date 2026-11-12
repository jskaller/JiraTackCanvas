import { kvsGet, kvsSet } from './kvs.js';

/**
 * Words that are correct on this site, whoever is reviewing.
 *
 * A canvas is one round; a proper noun does not stop being correct next round.
 * "Montefiore" on a Montefiore site would otherwise be flagged on every page of
 * every canvas for ever, which is how a spelling checker gets switched off.
 *
 * Installation-scoped on purpose: the app's storage is per installation, so one
 * key holds one site's dictionary. The canvas ignore list (Q17) stays for
 * one-offs; this is for words the site has decided about.
 */

const KEY = 'qaDictionary:words';
const MAX_WORDS = 500;
const MAX_WORD = 40;

/** Whole-word, case-insensitive, punctuation-trimmed. */
export function normaliseWord(value) {
  const raw = typeof value === 'string' ? value : value == null ? '' : String(value);
  const word = raw
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return word.length > MAX_WORD ? word.slice(0, MAX_WORD) : word;
}

export async function readDictionary() {
  let stored;
  try {
    stored = await kvsGet(KEY);
  } catch (e) {
    console.error('[JiraTack] QA dictionary read failed:', e && e.message ? e.message : e);
    return [];
  }
  const words = Array.isArray(stored && stored.words) ? stored.words : [];
  return words
    .map(normaliseWord)
    .filter((word, index, all) => word && all.indexOf(word) === index)
    .slice(0, MAX_WORDS);
}

async function writeDictionary(words) {
  const unique = [];
  (Array.isArray(words) ? words : []).forEach((value) => {
    const word = normaliseWord(value);
    if (word && !unique.includes(word) && unique.length < MAX_WORDS) unique.push(word);
  });
  try {
    await kvsSet(KEY, { version: 1, words: unique, updatedAt: new Date().toISOString() });
    return unique;
  } catch (e) {
    console.error('[JiraTack] QA dictionary write failed:', e && e.message ? e.message : e);
    return null;
  }
}

export async function addDictionaryWord(word) {
  const normalised = normaliseWord(word);
  if (!normalised) return readDictionary();
  const words = await readDictionary();
  if (words.includes(normalised)) return words;
  const written = await writeDictionary([...words, normalised]);
  return written === null ? words : written;
}

export async function removeDictionaryWord(word) {
  const normalised = normaliseWord(word);
  const words = await readDictionary();
  const next = words.filter((item) => item !== normalised);
  if (next.length === words.length) return words;
  const written = await writeDictionary(next);
  return written === null ? words : written;
}

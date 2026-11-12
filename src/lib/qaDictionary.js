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

/**
 * One entry, from either the current shape or the first one.
 *
 * The first version stored bare strings, which made a shared switch with no
 * record of who flipped it. Reading both means an installation that added words
 * before attribution keeps them.
 */
function entryOf(value) {
  if (typeof value === 'string') {
    const word = normaliseWord(value);
    return word ? { word, addedBy: null, addedAt: null } : null;
  }
  if (!value || typeof value !== 'object') return null;
  const word = normaliseWord(value.word);
  if (!word) return null;
  return {
    word,
    addedBy: typeof value.addedBy === 'string' && value.addedBy ? value.addedBy : null,
    addedAt: typeof value.addedAt === 'string' && value.addedAt ? value.addedAt : null,
  };
}

export async function readDictionary() {
  let stored;
  try {
    stored = await kvsGet(KEY);
  } catch (e) {
    console.error('[JiraTack] QA dictionary read failed:', e && e.message ? e.message : e);
    return [];
  }
  const raw = Array.isArray(stored && stored.words) ? stored.words : [];
  const seen = new Set();
  const entries = [];
  raw.forEach((value) => {
    const entry = entryOf(value);
    if (!entry || seen.has(entry.word)) return;
    seen.add(entry.word);
    if (entries.length < MAX_WORDS) entries.push(entry);
  });
  return entries;
}

async function writeDictionary(entries) {
  const unique = [];
  const seen = new Set();
  (Array.isArray(entries) ? entries : []).forEach((value) => {
    const entry = entryOf(value);
    if (!entry || seen.has(entry.word) || unique.length >= MAX_WORDS) return;
    seen.add(entry.word);
    unique.push(entry);
  });
  try {
    await kvsSet(KEY, { version: 2, words: unique, updatedAt: new Date().toISOString() });
    return unique;
  } catch (e) {
    console.error('[JiraTack] QA dictionary write failed:', e && e.message ? e.message : e);
    return null;
  }
}

export async function addDictionaryWord(word, { by = null } = {}) {
  const normalised = normaliseWord(word);
  if (!normalised) return readDictionary();
  const entries = await readDictionary();
  if (entries.some((entry) => entry.word === normalised)) return entries;
  const next = entries.concat([{
    word: normalised,
    addedBy: typeof by === 'string' && by ? by : null,
    addedAt: new Date().toISOString(),
  }]);
  const written = await writeDictionary(next);
  return written === null ? entries : written;
}

export async function removeDictionaryWord(word) {
  const normalised = normaliseWord(word);
  const entries = await readDictionary();
  const next = entries.filter((entry) => entry.word !== normalised);
  if (next.length === entries.length) return entries;
  const written = await writeDictionary(next);
  return written === null ? entries : written;
}

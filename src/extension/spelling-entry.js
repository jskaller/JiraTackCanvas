/**
 * Spelling engine (QA pack, tool 1).
 *
 * Ships in its own bundle because the dictionaries are megabytes and MV3
 * forbids fetching code at runtime. It loads in the offscreen document, whose
 * own thread keeps a large parse from freezing the page; Firefox, which has no
 * offscreen document, injects it into the isolated world instead. Either way
 * the page world never sees it: the SDK sends text through the bridge and gets
 * back misspelled words and suggestions.
 */
/**
 * The dictionary is copied from `dictionary-en@4.0.0` into this folder.
 *
 * That package's entry reads the files with `node:fs`, which cannot be bundled
 * for a browser, and its `exports` map does not expose the files themselves.
 * Copying two data files (MIT AND BSD, see LICENSE) keeps the licence and the
 * provenance visible, and `npm run build:spelling` bundles them as strings.
 */
import nspell from 'nspell';
import affEn from './dictionary/en.aff?raw';
import dicEn from './dictionary/en.dic?raw';
import affEs from './dictionary/es.aff?raw';
import dicEs from './dictionary/es.dic?raw';

// One instance per language, built the first time that language is used: a
// reviewer checking English never pays for the Spanish dictionary, and vice
// versa. `nspell` has no destroy; dropping the reference lets GC take it.
const engines = new Map();
function engineFor(language, uploaded) {
  const id = String(language || 'en').toLowerCase();
  const uploadKey = `upload:${id}`;

  if (uploaded && typeof uploaded.aff === 'string' && typeof uploaded.dic === 'string') {
    if (engines.has(uploadKey)) return engines.get(uploadKey);
    const spell = nspell(uploaded.aff, uploaded.dic);
    engines.set(uploadKey, spell);
    return spell;
  }
  if (engines.has(uploadKey)) return engines.get(uploadKey);

  // Bundled languages only. Anything else must have been registered; a silent
  // fall back to English flags every word of a foreign page and looks like a
  // broken checker, so it is an error instead.
  if (id === 'en' || id === 'es') {
    if (engines.has(id)) return engines.get(id);
    const spell = id === 'es' ? nspell(affEs, dicEs) : nspell(affEn, dicEn);
    engines.set(id, spell);
    return spell;
  }
  return null;
}

/** Parse a fetched dictionary now, on the offscreen thread. */
window.__jiratackRegisterDictionary = function registerDictionary(language, aff, dic) {
  const id = String(language || '').toLowerCase();
  if (!id || typeof aff !== 'string' || typeof dic !== 'string') {
    return { ok: false, error: 'A language and both files are required.' };
  }
  const key = `upload:${id}`;
  if (!engines.has(key)) engines.set(key, nspell(aff, dic));
  return { ok: true, language: id, bytes: aff.length + dic.length };
};

const MAX_ISSUES_PER_BLOCK = 40;
// Unicode letters, so `niño`, `España` and `pingüino` are words rather than
// invisible to the checker. Latin accents only for now; non-Latin scripts need
// their own tokeniser.
const WORD = /\p{L}[\p{L}'-]{2,}/gu;

function checkBlock(block, packs, spell) {
  const text = String((block && block.text) || '');
  const issues = [];
  const seen = new Set();

  const words = text.match(WORD) || [];
  for (const word of words) {
    if (issues.length >= MAX_ISSUES_PER_BLOCK) break;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    // Acronyms and technical identifiers are not spelling mistakes.
    if (/^[A-Z]{2,}$/.test(word) || /\d/.test(word)) continue;
    // A sector pack is a statement that this word is correct here; checked
    // before the dictionary so it can cover jargon the base list lacks.
    if (packs && packs.has(key)) continue;
    if (spell.correct(word)) continue;

    issues.push({
      word,
      suggestions: spell.suggest(word).slice(0, 3),
    });
  }

  return {
    label: (block && block.label) || 'text',
    issues,
  };
}

window.__jiratackSpelling = function spellingScan(blocks, packWords, language, uploaded) {
  const packs = new Set(
    (Array.isArray(packWords) ? packWords : [])
      .map((word) => String(word || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const spell = engineFor(String(language || 'en').toLowerCase(), uploaded);
  if (!spell) {
    throw new Error(`No ${String(language || '').toUpperCase()} dictionary is loaded.`);
  }
  return (Array.isArray(blocks) ? blocks : [])
    .map((block) => checkBlock(block, packs, spell));
};

// Tells the worker the dictionary is already parsed, so a second run does not
// pay for instantiating it again.
window.__jiratackSpellingLoaded = true;

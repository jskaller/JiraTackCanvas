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
import { validateLanguagePair } from '../lib/dictionaryValidate.js';
import affEn from './dictionary/en.aff?raw';
import dicEn from './dictionary/en.dic?raw';
import affEs from './dictionary/es.aff?raw';
import dicEs from './dictionary/es.dic?raw';
import affEnGb from './dictionary/en-GB.aff?raw';
import dicEnGb from './dictionary/en-GB.dic?raw';
import supplementEn from './dictionary/en.supplement.dic?raw';

// One instance per language, built the first time that language is used: a
// reviewer checking English never pays for the Spanish dictionary, and vice
// versa. `nspell` has no destroy; dropping the reference lets GC take it.
const engines = new Map();
function engineFor(language) {
  const id = String(language || 'en').toLowerCase();

  // A dictionary downloaded for this language is already parsed and stored.
  if (engines.has(id)) return engines.get(id);

  // Bundled languages. Anything else is an error rather than a silent fall
  // back to English, which would flag every word of a foreign page and look
  // like a broken checker (D79/D94).
  if (id === 'en' || id === 'en-gb' || id === 'es') {
    if (engines.has(id)) return engines.get(id);
    const spell = id === 'es'
      ? nspell(affEs, dicEs)
      : id === 'en-gb' ? nspell(affEnGb, dicEnGb) : nspell(affEn, dicEn);
    // The base list is the official SCOWL en_US. It is carefully checked but
    // its per-stem flags leave common modern words out (`transform` has no
    // `V`, so `transformative` is unknown). The supplement adds exactly that
    // layer; a personal dictionary is plain words, so it cannot make a
    // misspelling correct (scripts/lexicon-score.mjs keeps it honest).
    if (id !== 'es') spell.personal(supplementEn);
    engines.set(id, spell);
    return spell;
  }
  return null;
}

const MAX_ISSUES_PER_BLOCK = 40;
// `suggest` walks a large dictionary and is orders of magnitude slower than
// `correct`. A page repeats its words, so both answers are cached per engine,
// and a scan stops suggesting after this many distinct words: past that the
// list is already unusable, and the time is better spent finishing the page.
const SUGGEST_BUDGET = 500;
// `suggest` is the slow part: on a page with hundreds of unknown words it took
// 83 seconds for 320 of them in a benchmark. Suggestions are a nicety, the
// finding is the word, so the scan stops suggesting after this long and
// finishes with the words only.
const SUGGEST_MS = 1500;
// Unicode letters, so `niño`, `España` and `pingüino` are words rather than
// invisible to the checker. Latin accents only for now; non-Latin scripts need
// their own tokeniser.
const WORD = /\p{L}[\p{L}'-]{2,}/gu;

const caches = new WeakMap();
function cacheFor(spell) {
  let entry = caches.get(spell);
  if (!entry) {
    entry = { correct: new Map(), suggest: new Map() };
    caches.set(spell, entry);
  }
  return entry;
}

function isCorrect(spell, cache, word) {
  if (cache.correct.has(word)) return cache.correct.get(word);
  const answer = spell.correct(word);
  cache.correct.set(word, answer);
  return answer;
}

function suggestionsFor(spell, cache, word, budget) {
  if (cache.suggest.has(word)) return cache.suggest.get(word);
  if (budget.left <= 0 || Date.now() > budget.until) return [];
  budget.left -= 1;
  const list = spell.suggest(word).slice(0, 3);
  cache.suggest.set(word, list);
  return list;
}

/** Is this position the start of a sentence (or block)? */
function atSentenceStart(text, index) {
  const before = text.slice(0, index).trimEnd();
  if (!before) return true;
  return /[.!?\u2026;:]["'\u201d\u2019)\]]?$/.test(before);
}

/**
 * Is this token spelled correctly?
 *
 * `l'une`, `n'est`, `s'impose` and `France-Turquie` are one token to the
 * tokeniser but several words to a dictionary. Checking each part is the
 * difference between a French page with four findings and one with four
 * hundred. A part that is capitalised and unknown makes the whole token a
 * name (`d'Olechky`), not a misspelling.
 */
function checkToken(spell, cache, word) {
  if (isCorrect(spell, cache, word)) return 'ok';
  const parts = word.split(/['\u2019-]+/).filter(Boolean);
  if (parts.length < 2) return 'unknown';

  let named = false;
  for (const part of parts) {
    // A single letter (`l`, `n`, `d`, `s`) is an elision, not a word.
    if (part.length < 2) continue;
    if (isCorrect(spell, cache, part)) continue;
    if (/^\p{Lu}/u.test(part)) named = true;
    else return 'unknown';
  }
  return named ? 'name' : 'ok';
}

/**
 * One block in, issues out.
 *
 * A capitalised word is a name far more often than it is a typo: "Bart De
 * Wever", "Gérard Depardieu", "Édouard Philippe". Mid-sentence capitals are
 * always names; a sentence-initial capital is a name when the next word is
 * capitalised too (a name phrase). A lone sentence-initial capital ("Teh cat")
 * is still checked, because that is where typos hide.
 */
function checkBlock(block, packs, spell, cache, budget) {
  const text = String((block && block.text) || '');
  const issues = [];
  const seen = new Set();
  const tokens = Array.from(text.matchAll(WORD));
  let checked = 0;
  let unknown = 0;
  let names = 0;

  for (let index = 0; index < tokens.length && issues.length < MAX_ISSUES_PER_BLOCK; index += 1) {
    const word = tokens[index][0];
    const at = tokens[index].index;

    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    // Acronyms and technical identifiers are not spelling mistakes.
    if (/^[A-Z]{2,}$/.test(word) || /\d/.test(word)) continue;
    // A sector pack is a statement that this word is correct here; checked
    // before the dictionary so it can cover jargon the base list lacks.
    if (packs && packs.has(key)) continue;

    checked += 1;
    const status = checkToken(spell, cache, word);
    if (status === 'ok') continue;

    const capitalised = /^\p{Lu}/u.test(word);
    const next = tokens[index + 1] ? tokens[index + 1][0] : '';
    // "Lisa Y. Follett, DO" and "Hertzberg, MD": a credential is the strongest
    // sign that what precedes it is a person's name. DO and MD are shorter than
    // the tokeniser's three-letter minimum, so the name-phrase test cannot see
    // them — which is why those two names were flagged while `DPM` saved the
    // colleague beside them.
    const credential = /^\s*,\s*\p{Lu}{2,6}\b/u.test(text.slice(at + word.length));
    const namePhrase = capitalised
      && (!atSentenceStart(text, at) || /^\p{Lu}/u.test(next) || credential);
    if (status === 'name' || namePhrase) {
      names += 1;
      continue;
    }

    unknown += 1;
    issues.push({
      word,
      suggestions: suggestionsFor(spell, cache, word, budget),
    });
  }

  return {
    label: (block && block.label) || 'text',
    issues,
    checked,
    unknown,
    names,
  };
}

window.__jiratackSpelling = function spellingScan(blocks, packWords, language) {
  const packs = new Set(
    (Array.isArray(packWords) ? packWords : [])
      .map((word) => String(word || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const spell = engineFor(String(language || 'en').toLowerCase());
  if (!spell) {
    throw new Error(`No ${String(language || '').toUpperCase()} dictionary is loaded.`);
  }
  const cache = cacheFor(spell);
  const budget = { left: SUGGEST_BUDGET, until: Date.now() + SUGGEST_MS };
  const result = { blocks: [], checked: 0, unknown: 0, names: 0 };
  (Array.isArray(blocks) ? blocks : []).forEach((block) => {
    const checked = checkBlock(block, packs, spell, cache, budget);
    result.blocks.push({ label: checked.label, issues: checked.issues });
    result.checked += checked.checked;
    result.unknown += checked.unknown;
    result.names += checked.names;
  });
  return result;
};

// Tells the worker the dictionary is already parsed, so a second run does not
// pay for instantiating it again.
/**
 * Register a dictionary fetched from the catalogue (D94).
 *
 * The pair is untrusted: a mismatched .aff/.dic parses and then rejects the
 * page's own words. Validation is the same everyday-word proof the run uses,
 * and the parsed engine is stored so a scan does not pay for it again.
 */
window.__jiratackRegisterDictionary = function registerDictionary(code, aff, dic) {
  const id = String(code || '').trim().toLowerCase();
  if (!/^[a-z]{2,3}$/.test(id)) return { ok: false, error: 'That language code is not valid.' };
  if (engineFor(id)) return { ok: true, cached: true, known: null, total: null };
  const checked = validateLanguagePair(aff, dic, { code: id });
  if (!checked.ok) return { ok: false, error: `That dictionary is not usable: ${checked.reason}.` };
  engines.set(id, checked.engine);
  return {
    ok: true,
    code: id,
    known: checked.known,
    total: checked.total,
    missing: checked.missing || [],
  };
};

window.__jiratackHasDictionary = function hasDictionary(code) {
  return engineFor(String(code || '').trim().toLowerCase()) !== null;
};

window.__jiratackSpellingLoaded = true;

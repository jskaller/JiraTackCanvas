/**
 * Spelling engine (QA pack, tool 1), injected into the isolated world.
 *
 * Ships in its own bundle because the dictionary is ~600 KB and MV3 forbids
 * fetching code at runtime. The page never sees it: the SDK sends text blocks
 * through the bridge, this returns the misspelled words and suggestions.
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
import aff from './dictionary/en.aff?raw';
import dic from './dictionary/en.dic?raw';

const spell = nspell(aff, dic);

const MAX_ISSUES_PER_BLOCK = 40;
const WORD = /[A-Za-z][A-Za-z'-]{2,}/g;

function checkBlock(block, packs) {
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

window.__jiratackSpelling = function spellingScan(blocks, packWords) {
  const packs = new Set(
    (Array.isArray(packWords) ? packWords : [])
      .map((word) => String(word || '').trim().toLowerCase())
      .filter(Boolean),
  );
  return (Array.isArray(blocks) ? blocks : []).slice(0, 80)
    .map((block) => checkBlock(block, packs));
};

// Tells the worker the dictionary is already parsed, so a second run does not
// pay for instantiating it again.
window.__jiratackSpellingLoaded = true;

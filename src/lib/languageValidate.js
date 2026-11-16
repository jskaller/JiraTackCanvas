import nspell from 'nspell';
import { LANGUAGE_CODES } from '../shared/languages.js';

/**
 * A few everyday words any real dictionary for a language knows.
 *
 * Structural checks cannot tell a French dictionary from a German one, and a
 * mislabelled pair is only discovered when a reviewer sees English suggestions
 * for French text. One known word is enough to catch that; the list is short
 * on purpose, and a code we do not know is not guessed at.
 */
const CANARY_WORDS = {
  ca: ['que', 'els'],
  cs: ['je', 'se'],
  da: ['og', 'det'],
  de: ['der', 'und'],
  en: ['the', 'and'],
  es: ['que', 'los'],
  fi: ['ja', 'on'],
  fr: ['que', 'les'],
  hu: ['az', 'nem'],
  it: ['che', 'per'],
  nl: ['het', 'een'],
  no: ['og', 'det'],
  pl: ['nie', 'jest'],
  pt: ['que', 'com'],
  ro: ['este', 'care'],
  sv: ['och', 'att'],
  tr: ['ve', 'bir'],
};

/**
 * Does this pair actually load as a Hunspell dictionary, and is it the
 * language it claims to be?
 *
 * Uploads are untrusted input parsed by the same library that runs in the
 * reviewer's browser, so a file that cannot parse is refused here rather than
 * discovered mid-review. `options.code` enables the canary check: a French
 * pack that does not know "que" is not going to check French.
 */
export function validateLanguagePair(aff, dic, options = {}) {
  const affText = String(aff || '');
  const dicText = String(dic || '');

  // Structural checks first: nspell happily parses nonsense into an empty
  // dictionary rather than throwing, so "it did not throw" proves nothing.
  if (!/^\s*SET\s+\S+/m.test(affText)) {
    return { ok: false, reason: 'the .aff file has no SET directive' };
  }
  const lines = dicText.split(/\r?\n/);
  const declared = Number(String(lines[0] || '').trim());
  if (!Number.isFinite(declared) || declared <= 0) {
    return { ok: false, reason: 'the .dic file does not declare any words' };
  }
  const firstWord = String(lines[1] || '').split('/')[0].trim();
  if (!firstWord) {
    return { ok: false, reason: 'the .dic file has no words' };
  }

  try {
    const spell = nspell(affText, dicText);
    if (!spell || typeof spell.correct !== 'function') {
      return { ok: false, reason: 'it is not a Hunspell .aff/.dic pair' };
    }
    // It must recognise its own first word, and be able to suggest.
    if (!spell.correct(firstWord)) {
      return { ok: false, reason: 'it does not recognise its own words' };
    }
    const suggestions = spell.suggest('dictionery');
    if (!Array.isArray(suggestions)) {
      return { ok: false, reason: 'it cannot produce suggestions' };
    }

    const code = String((options && options.code) || '').trim().toLowerCase();
    const canaries = CANARY_WORDS[code];
    if (canaries) {
      const known = canaries.filter((word) => spell.correct(word));
      if (known.length === 0) {
        const named = LANGUAGE_CODES.find(([entry]) => entry === code);
        const label = named ? named[1] : code.toUpperCase();
        return {
          ok: false,
          reason: `a ${label} dictionary should know ${canaries
            .map((word) => `"${word}"`)
            .join(' or ')}, so this does not look like a ${label} dictionary`,
        };
      }
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || 'the parser rejected it' };
  }
}

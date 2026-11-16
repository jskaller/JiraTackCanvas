import nspell from 'nspell';
import { LANGUAGE_CODES } from '../shared/languages.js';

/**
 * Everyday words any real dictionary for a language knows.
 *
 * Structural checks cannot tell a French dictionary from a German one, and a
 * mislabelled or truncated pair is only discovered when a reviewer sees English
 * suggestions for French text. A dozen common words is enough to catch that,
 * or to catch a `.aff`/`.dic` that do not belong together. Codes we do not
 * know are not guessed at.
 */
const COMMON_WORDS = {
  ca: ['que', 'els', 'una', 'per', 'amb', 'dels', 'com', 'les', 'són', 'més', 'però', 'aquest'],
  cs: ['je', 'se', 'na', 'to', 'že', 'pro', 'ale', 'jak', 'který', 'být', 'jsou', 'není'],
  da: ['og', 'det', 'er', 'en', 'til', 'af', 'for', 'med', 'den', 'som', 'ikke', 'har'],
  de: ['der', 'die', 'und', 'ist', 'den', 'von', 'zu', 'mit', 'sich', 'des', 'auf', 'nicht'],
  en: ['the', 'and', 'that', 'for', 'with', 'was', 'this', 'are', 'from', 'not', 'have', 'they'],
  es: ['que', 'los', 'las', 'una', 'para', 'con', 'por', 'del', 'como', 'más', 'pero', 'sus'],
  fi: ['ja', 'on', 'ei', 'se', 'että', 'oli', 'hän', 'ovat', 'kun', 'mutta', 'myös', 'joka'],
  fr: ['que', 'les', 'des', 'une', 'est', 'pour', 'dans', 'avec', 'plus', 'sur', 'pas', 'par'],
  hu: ['az', 'és', 'nem', 'hogy', 'egy', 'van', 'meg', 'mint', 'már', 'csak', 'volt', 'ki'],
  it: ['che', 'di', 'la', 'per', 'una', 'con', 'non', 'sono', 'più', 'anche', 'come', 'questo'],
  nl: ['het', 'een', 'van', 'dat', 'niet', 'zijn', 'voor', 'met', 'ook', 'maar', 'aan', 'worden'],
  no: ['og', 'det', 'er', 'en', 'til', 'av', 'for', 'med', 'den', 'som', 'ikke', 'har'],
  pl: ['nie', 'jest', 'się', 'na', 'do', 'to', 'że', 'jak', 'ale', 'które', 'być', 'są'],
  pt: ['que', 'os', 'uma', 'para', 'com', 'por', 'do', 'das', 'como', 'mais', 'não', 'seu'],
  ro: ['este', 'care', 'din', 'pentru', 'mai', 'sunt', 'dar', 'sau', 'fost', 'acest', 'lui', 'fără'],
  sv: ['och', 'att', 'det', 'som', 'en', 'på', 'är', 'av', 'för', 'med', 'den', 'inte'],
  tr: ['bir', 've', 'bu', 'için', 'ile', 'çok', 'daha', 'olarak', 'gibi', 'ama', 'değil', 'kadar'],
};

// A real dictionary knows nearly all of these. Two fifths is generous enough
// for a small but genuine pack, and strict enough to catch a wrong one.
const COMMON_ENOUGH = 0.4;

const LABELS = {
  ca: 'Catalan', cs: 'Czech', da: 'Danish', de: 'German', en: 'English', es: 'Spanish',
  fi: 'Finnish', fr: 'French', hu: 'Hungarian', it: 'Italian', nl: 'Dutch', no: 'Norwegian',
  pl: 'Polish', pt: 'Portuguese', ro: 'Romanian', sv: 'Swedish', tr: 'Turkish',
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
    const common = COMMON_WORDS[code];
    if (common) {
      const known = common.filter((word) => spell.correct(word));
      if (known.length / common.length < COMMON_ENOUGH) {
        const label = LABELS[code]
          || (LANGUAGE_CODES.find(([entry]) => entry === code) || [])[1]
          || code.toUpperCase();
        const missed = common.filter((word) => !spell.correct(word)).slice(0, 4);
        return {
          ok: false,
          reason: `it knows only ${known.length} of ${common.length} common ${label} words `
            + `(missing ${missed.map((word) => `"${word}"`).join(', ')}), so it is not a usable `
            + `${label} dictionary`,
        };
      }
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || 'the parser rejected it' };
  }
}

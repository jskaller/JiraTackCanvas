/**
 * The words a dictionary for a language must know to be usable.
 *
 * Structure and "it parses" prove nothing: an `.aff` from one dictionary with
 * the `.dic` from another parses fine and then fails on "les", "des" and
 * "pour" — which reads as a page full of typos. These lists are deliberately
 * small, extremely common words, so a real pack knows nearly all of them.
 *
 * Kept in `shared` because both sides use it: the upload path validates a new
 * pair in the dashboard, and the extension refuses to check a page with a pack
 * that cannot know the page's own language.
 */

export const COMMON_WORDS = {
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

export const LANGUAGE_LABELS = {
  ca: 'Catalan', cs: 'Czech', da: 'Danish', de: 'German', en: 'English', es: 'Spanish',
  fi: 'Finnish', fr: 'French', hu: 'Hungarian', it: 'Italian', nl: 'Dutch', no: 'Norwegian',
  pl: 'Polish', pt: 'Portuguese', ro: 'Romanian', sv: 'Swedish', tr: 'Turkish',
};

/** Upload sanity: a third of the list means it is broadly the right language. */
export const UPLOAD_ENOUGH = 0.4;

/**
 * Checking a page needs a dictionary that covers ordinary prose, not just
 * enough words to look plausible: a mismatched pair often knows 60%.
 */
export const RUN_ENOUGH = 0.75;

export function languageLabel(code) {
  const key = String(code || '').toLowerCase();
  return LANGUAGE_LABELS[key] || key.toUpperCase();
}

/** Which of the everyday words this dictionary does not know. */
export function commonWordReport(spell, code) {
  const words = COMMON_WORDS[String(code || '').toLowerCase()];
  if (!words || !spell || typeof spell.correct !== 'function') return null;
  const missing = words.filter((word) => !spell.correct(word));
  return {
    total: words.length,
    known: words.length - missing.length,
    missing,
  };
}

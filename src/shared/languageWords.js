/**
 * The words a dictionary for a language must know to be usable.
 *
 * Structure and "it parses" prove nothing: an `.aff` from one dictionary with
 * the `.dic` from another parses fine and then fails on "les", "des" and
 * "pour" — which reads as a page full of typos. These lists are deliberately
 * small, extremely common words, so a real pack knows nearly all of them.
 *
 * Kept in `shared` because both sides use it: the extension validates a
 * downloaded pair, and the run itself refuses a dictionary that cannot know
 * the page's own language.
 */

export const COMMON_WORDS = {
  ca: ['que', 'els', 'una', 'per', 'amb', 'dels', 'com', 'les', 'són', 'més', 'però', 'aquest'],
  cs: ['je', 'se', 'na', 'to', 'že', 'pro', 'ale', 'jak', 'který', 'být', 'jsou', 'není'],
  da: ['og', 'det', 'er', 'en', 'til', 'af', 'for', 'med', 'den', 'som', 'ikke', 'har'],
  de: ['der', 'die', 'und', 'ist', 'den', 'von', 'zu', 'mit', 'sich', 'des', 'auf', 'nicht'],
  en: ['the', 'and', 'that', 'for', 'with', 'was', 'this', 'are', 'from', 'not', 'have', 'they'],
  es: ['que', 'los', 'las', 'una', 'para', 'con', 'por', 'del', 'como', 'más', 'pero', 'sus'],
  fr: ['que', 'les', 'des', 'une', 'est', 'pour', 'dans', 'avec', 'plus', 'sur', 'pas', 'par'],
  hu: ['az', 'és', 'nem', 'hogy', 'egy', 'van', 'meg', 'mint', 'már', 'csak', 'volt', 'ki'],
  it: ['che', 'di', 'la', 'per', 'una', 'con', 'non', 'sono', 'più', 'anche', 'come', 'questo'],
  nl: ['het', 'een', 'van', 'dat', 'niet', 'zijn', 'voor', 'met', 'ook', 'maar', 'aan', 'worden'],
  nb: ['og', 'det', 'er', 'en', 'til', 'av', 'for', 'med', 'den', 'som', 'ikke', 'har'],
  pl: ['nie', 'jest', 'się', 'na', 'do', 'to', 'że', 'jak', 'ale', 'które', 'być', 'są'],
  pt: ['que', 'os', 'uma', 'para', 'com', 'por', 'do', 'das', 'como', 'mais', 'não', 'seu'],
  ro: ['este', 'care', 'din', 'pentru', 'mai', 'sunt', 'dar', 'sau', 'fost', 'acest', 'lui', 'fără'],
  sv: ['och', 'att', 'det', 'som', 'en', 'på', 'är', 'av', 'för', 'med', 'den', 'inte'],
  tr: ['bir', 've', 'bu', 'için', 'ile', 'çok', 'daha', 'olarak', 'gibi', 'ama', 'değil', 'kadar'],
};

export const LANGUAGE_LABELS = {
  ca: 'Catalan', cs: 'Czech', da: 'Danish', de: 'German', en: 'English', enGB: 'English (UK)',
  es: 'Spanish', fr: 'French', hu: 'Hungarian', it: 'Italian', nl: 'Dutch', nb: 'Norwegian',
  pl: 'Polish', pt: 'Portuguese', ro: 'Romanian', sv: 'Swedish', tr: 'Turkish',
};

/** A pair that knows fewer than this share of the everyday words is not usable. */
export const UPLOAD_ENOUGH = 0.4;

/** A run needs more than "plausibly right": a mismatched pair often knows 60%. */
export const RUN_ENOUGH = 0.75;

export function languageLabel(code) {
  const key = String(code || '').toLowerCase();
  if (key === 'en-gb') return LANGUAGE_LABELS.enGB;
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

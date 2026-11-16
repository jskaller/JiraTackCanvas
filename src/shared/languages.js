/**
 * Languages JiraTack can check, and how a canvas picks one.
 *
 * A language pack is a Hunspell pair (.aff/.dic). A canvas stores `auto` (the
 * default) or a language id; `auto` reads the page's `<html lang>` so the
 * common case needs no configuration. The list is the source for the canvas
 * selector, so a pack added later appears without a UI change.
 */

export const LANGUAGES = [
  {
    id: 'en',
    name: 'English',
    nativeName: 'English',
    bundled: true,
    version: 4,
    licence: 'MIT AND BSD',
  },
  {
    id: 'es',
    name: 'Spanish',
    nativeName: 'Espa\u00f1ol',
    bundled: true,
    version: 4,
    licence: 'GPL-3.0 OR LGPL-3.0 OR MPL-1.1 (shipped under MPL-1.1)',
  },
];

const BY_ID = new Map(LANGUAGES.map((language) => [language.id, language]));

/**
 * The codes an admin is likely to need, so the upload form can suggest rather
 * than expect them to recall ISO 639-1. The id of an uploaded pack is its code.
 */
export const LANGUAGE_CODES = [
  ['ar', 'Arabic'], ['bg', 'Bulgarian'], ['ca', 'Catalan'], ['cs', 'Czech'],
  ['cy', 'Welsh'], ['da', 'Danish'], ['de', 'German'], ['el', 'Greek'],
  ['en', 'English'], ['es', 'Spanish'], ['et', 'Estonian'], ['fi', 'Finnish'],
  ['fr', 'French'], ['he', 'Hebrew'], ['hr', 'Croatian'], ['hu', 'Hungarian'],
  ['id', 'Indonesian'], ['is', 'Icelandic'], ['it', 'Italian'], ['ko', 'Korean'],
  ['lt', 'Lithuanian'], ['lv', 'Latvian'], ['nl', 'Dutch'], ['no', 'Norwegian'],
  ['pl', 'Polish'], ['pt', 'Portuguese'], ['ro', 'Romanian'], ['ru', 'Russian'],
  ['sk', 'Slovak'], ['sl', 'Slovenian'], ['sv', 'Swedish'], ['tr', 'Turkish'],
  ['uk', 'Ukrainian'], ['vi', 'Vietnamese'],
];

/** A best guess at the code from a language name, for the upload form. */
export function codeForName(name) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return '';
  const hit = LANGUAGE_CODES.find(([, label]) => label.toLowerCase() === wanted);
  if (hit) return hit[0];
  const partial = LANGUAGE_CODES.find(([, label]) => label.toLowerCase().startsWith(wanted)
    || wanted.startsWith(label.toLowerCase())
    || wanted.includes(label.toLowerCase()));
  return partial ? partial[0] : '';
}

/** `es-MX` → `es`, `en-GB` → `en`; anything unknown → ''. */
export function normaliseLanguage(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  if (!raw) return '';
  const base = raw.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(base) ? base : '';
}

export function languageOf(id) {
  return BY_ID.get(normaliseLanguage(id)) || null;
}

/**
 * What this page will be checked in.
 *
 * An explicit canvas setting always wins; otherwise the page's own `lang`, and
 * English only as the last resort. The result may be a language we have no pack
 * for — callers must check `languageOf()` rather than assuming it is checkable.
 */
export function resolveLanguage(setting, detected) {
  const configured = normaliseLanguage(setting);
  if (configured && configured !== 'auto') return configured;
  return normaliseLanguage(detected) || 'en';
}

/** What the canvas selector offers: Auto plus the packs this build has. */
export function selectableLanguages() {
  return LANGUAGES.map((language) => ({ ...language }));
}

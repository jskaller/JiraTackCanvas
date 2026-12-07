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
    id: 'en-GB',
    name: 'English (UK)',
    nativeName: 'English (UK)',
    bundled: true,
    version: 2020,
    licence: 'public domain, BSD and MIT (SCOWL 2020.12.07)',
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

const BY_ID = new Map(LANGUAGES.map((language) => [language.id.toLowerCase(), language]));

/** The region matters for English: en-GB is a different dictionary. */
const ALIASES = new Map([
  ['en-us', 'en'],
  ['en', 'en'],
  ['es', 'es'],
  // The catalogue and the Hunspell pack call it nb; a `lang="no"` page is
  // Norwegian Bokmål in practice.
  ['no', 'nb'],
]);

/**
 * `es-MX` → `es`, `en-US` → `en`, `en-GB` → `en-GB`; anything unknown → ''.
 *
 * A variant is only preserved when this build ships it, so an `en-AU` page is
 * checked with the American list rather than silently treated as British or
 * skipped.
 */
export function normaliseLanguage(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase().replace('_', '-');
  if (!raw) return '';
  if (ALIASES.has(raw)) return ALIASES.get(raw);
  if (BY_ID.has(raw)) return BY_ID.get(raw).id;
  const base = raw.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(base) ? base : '';
}

export function languageOf(id) {
  // The map is keyed by lower case, while `normaliseLanguage` returns the
  // canonical id (`en-GB`), so the lookup must fold case too.
  return BY_ID.get(String(normaliseLanguage(id)).toLowerCase()) || null;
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

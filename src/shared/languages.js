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

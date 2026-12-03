import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  LANGUAGES,
  languageOf,
  normaliseLanguage,
  resolveLanguage,
  selectableLanguages,
} from './languages.js';

test('a locale is reduced to its language', () => {
  assert.equal(normaliseLanguage('es-MX'), 'es');
  assert.equal(normaliseLanguage('FR'), 'fr');
  assert.equal(normaliseLanguage(''), '');
  assert.equal(normaliseLanguage(null), '');
  assert.equal(normaliseLanguage('not a language'), '');
});

test('a shipped variant keeps its region', () => {
  // en-GB is a different dictionary, so it must not collapse to `en`.
  assert.equal(normaliseLanguage('en-GB'), 'en-GB');
  assert.equal(normaliseLanguage('en_gb'), 'en-GB');
  // Not shipped: the American list is the documented fallback.
  assert.equal(normaliseLanguage('en-AU'), 'en');
  assert.equal(normaliseLanguage('en-US'), 'en');
  assert.equal(languageOf('en-GB').name, 'English (UK)');
});

test('an explicit canvas language wins over the page', () => {
  assert.equal(resolveLanguage('en', 'es'), 'en');
  assert.equal(resolveLanguage('es', 'en'), 'es');
});

test('auto follows the page, and English is the last resort', () => {
  assert.equal(resolveLanguage('auto', 'es-MX'), 'es');
  assert.equal(resolveLanguage('auto', ''), 'en');
  assert.equal(resolveLanguage(null, 'fr-CA'), 'fr');
  assert.equal(resolveLanguage('auto', 'en-GB'), 'en-GB');
  assert.equal(resolveLanguage('en', 'en-GB'), 'en');
});

test('the selector offers the packs this build actually has', () => {
  const ids = selectableLanguages().map((language) => language.id);
  assert.deepEqual(ids, ['en', 'en-GB', 'es']);
  assert.ok(LANGUAGES.every((language) => language.name && language.licence));
});

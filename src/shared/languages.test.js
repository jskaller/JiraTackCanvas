import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  LANGUAGES,
  LANGUAGE_CODES,
  codeForName,
  normaliseLanguage,
  resolveLanguage,
  selectableLanguages,
} from './languages.js';

test('a locale is reduced to its language', () => {
  assert.equal(normaliseLanguage('es-MX'), 'es');
  assert.equal(normaliseLanguage('en-GB'), 'en');
  assert.equal(normaliseLanguage('FR'), 'fr');
  assert.equal(normaliseLanguage(''), '');
  assert.equal(normaliseLanguage(null), '');
  assert.equal(normaliseLanguage('not a language'), '');
});

test('an explicit canvas language wins over the page', () => {
  assert.equal(resolveLanguage('en', 'es'), 'en');
  assert.equal(resolveLanguage('es', 'en'), 'es');
});

test('auto follows the page, and English is the last resort', () => {
  assert.equal(resolveLanguage('auto', 'es-MX'), 'es');
  assert.equal(resolveLanguage('auto', ''), 'en');
  assert.equal(resolveLanguage(null, 'fr-CA'), 'fr');
});

test('the selector offers the packs this build actually has', () => {
  const ids = selectableLanguages().map((language) => language.id);
  assert.deepEqual(ids, ['en', 'es']);
  assert.ok(LANGUAGES.every((language) => language.name && language.licence));
});

test('a language name suggests its ISO code, and the list is complete enough', () => {
  assert.equal(codeForName('French'), 'fr');
  assert.equal(codeForName(' french '), 'fr');
  assert.equal(codeForName('Brazilian Portuguese'), 'pt');
  assert.equal(codeForName('Klingon'), '');
  assert.equal(codeForName(''), '');
  assert.ok(LANGUAGE_CODES.length >= 30);
  assert.ok(LANGUAGE_CODES.every(([code, label]) => /^[a-z]{2}$/.test(code) && label));
});

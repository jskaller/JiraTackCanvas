import { test } from 'node:test';
import assert from 'node:assert/strict';

import { validateLanguagePair } from './languageValidate.js';

const AFF = 'SET UTF-8\n';
const DIC = '2\nbonjour\nmonde\n';

test('a minimal pair loads and answers', () => {
  const result = validateLanguagePair(AFF, DIC);
  assert.equal(result.ok, true);
});

test('garbage is refused with a reason', () => {
  const result = validateLanguagePair('this is not aff', 'nor is this');
  assert.equal(result.ok, false);
  assert.ok(result.reason);
});

test('a pair that is not the language it claims is refused', () => {
  // Structural checks pass: it loads and answers. But it is English, and the
  // upload says French. This is the bug that read as a broken checker.
  const english = validateLanguagePair(AFF, '6\nthe\nand\nthat\nfor\nwith\nwas\n', { code: 'en' });
  assert.equal(english.ok, true);

  const mislabelled = validateLanguagePair(AFF, '6\nthe\nand\nthat\nfor\nwith\nwas\n', { code: 'fr' });
  assert.equal(mislabelled.ok, false);
  assert.match(mislabelled.reason, /French dictionary/);
  assert.match(mislabelled.reason, /knows only/);

  // A dozen everyday words; a real French pack knows nearly all of them.
  const french = validateLanguagePair(
    AFF,
    '8\nque\nles\ndes\nune\nest\npour\ndans\nbonjour\n',
    { code: 'fr' },
  );
  assert.equal(french.ok, true);
});

test('an unknown code is not guessed at', () => {
  const result = validateLanguagePair(AFF, DIC, { code: 'xx' });
  assert.equal(result.ok, true);
});

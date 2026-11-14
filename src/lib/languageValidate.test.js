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

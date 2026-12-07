import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { validateLanguagePair } from './dictionaryValidate.js';

const dictionaryDir = path.resolve('src/extension/dictionary');
const affEn = fs.readFileSync(path.join(dictionaryDir, 'en.aff'), 'utf8');
const dicEn = fs.readFileSync(path.join(dictionaryDir, 'en.dic'), 'utf8');

test('accepts the bundled English pair for English', () => {
  const result = validateLanguagePair(affEn, dicEn, { code: 'en' });
  assert.equal(result.ok, true);
});
test('refuses a pair that is not a Hunspell dictionary', () => {
  const result = validateLanguagePair('not an aff', 'not a dic', { code: 'en' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /SET/);
});
test('refuses the wrong language', () => {
  const result = validateLanguagePair(affEn, dicEn, { code: 'fr' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /French/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { listPacks, packWords, resolvePackIds } from './qaPacks.js';

test('the catalogue exposes metadata and a count, never the words', () => {
  const packs = listPacks();
  assert.ok(packs.length >= 2);
  const medical = packs.find((pack) => pack.id === 'medical');
  assert.equal(medical.name, 'Medical');
  assert.ok(medical.wordCount > 10);
  assert.equal(medical.words, undefined);
  // The samples are labelled as samples, because they are not licensed lists.
  assert.equal(medical.sample, true);
});

test('a pack returns its own words, copied', () => {
  const pack = packWords('medical');
  assert.equal(pack.id, 'medical');
  assert.ok(pack.words.includes('paclitaxel'));
  pack.words.push('mutated');
  assert.equal(packWords('medical').words.includes('mutated'), false);
});

test('an unknown pack resolves to nothing', () => {
  assert.equal(packWords('nope'), null);
  assert.deepEqual(resolvePackIds(['medical', 'nope', 7]), ['medical']);
  assert.deepEqual(resolvePackIds(null), []);
});

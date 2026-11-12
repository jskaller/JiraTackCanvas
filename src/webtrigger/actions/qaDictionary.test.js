import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { qaDictionary } from './qaDictionary.js';

function reviewer(extra = {}) {
  return {
    sub: 'acc-qa',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['ET'],
    ...extra,
  };
}

beforeEach(() => {
  resetKvs();
});

test('the dictionary is read, extended and pruned', async () => {
  const empty = await qaDictionary({ op: 'get' }, reviewer());
  assert.deepEqual(empty.data.words, []);

  const added = await qaDictionary({ op: 'add', word: 'Montefiore' }, reviewer());
  assert.deepEqual(added.data.words.map((entry) => entry.word), ['montefiore']);
  assert.equal(added.data.words[0].addedBy, 'acc-qa');

  const again = await qaDictionary({ op: 'add', word: 'montefiore' }, reviewer({ sub: 'acc-other' }));
  assert.equal(again.data.words.length, 1);
  assert.equal(again.data.words[0].addedBy, 'acc-qa');

  const removed = await qaDictionary({ op: 'remove', word: 'Montefiore' }, reviewer());
  assert.deepEqual(removed.data.words, []);
});

test('the pack gate and the guest exclusion apply to the dictionary', async () => {
  const gated = await qaDictionary({ op: 'get' }, reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');

  const guest = await qaDictionary({ op: 'get' }, reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
});

test('adding nothing is a bad request, not an empty word', async () => {
  const result = await qaDictionary({ op: 'add', word: '   ' }, reviewer());
  assert.equal(result.error.code, 'BAD_REQUEST');
});

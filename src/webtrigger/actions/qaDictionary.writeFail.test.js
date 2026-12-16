import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readKvs,
  resetKvs,
  seedKvs,
  setKvsFailure,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { qaDictionary } from './qaDictionary.js';

/**
 * RA-5: a failed dictionary store write must be reported, not answered as
 * `ok: true` with the old list. The library now returns `{ writeFailed: true }`
 * (or `report.writeFailed`) and the action maps it to INTERNAL.
 */

const DATA_KEY = 'qaDictionary:words';

const STORED = {
  version: 7,
  words: [{
    word: 'montefiore',
    definition: 'Health system',
    addedBy: 'acc-qa',
    addedAt: '2026-11-01T00:00:00.000Z',
    source: 'manual',
  }],
  updatedAt: '2026-11-01T00:00:00.000Z',
};

function reviewer(extra = {}) {
  return {
    sub: 'acc-qa',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['ET'],
    ...extra,
  };
}

function seedWord() {
  seedKvs({ [DATA_KEY]: STORED });
}

beforeEach(() => {
  resetKvs();
});

test('add answers INTERNAL when the dictionary write fails and leaves the store unchanged', async () => {
  seedWord();
  setKvsFailure([DATA_KEY]);

  const result = await qaDictionary({ op: 'add', word: 'Paclitaxel' }, reviewer());

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'INTERNAL');
  assert.deepEqual(readKvs(DATA_KEY), STORED, 'the stored dictionary was not changed');
});

test('remove answers INTERNAL when the dictionary write fails and leaves the store unchanged', async () => {
  seedWord();
  setKvsFailure([DATA_KEY]);

  const result = await qaDictionary(
    { op: 'remove', word: 'Montefiore' },
    reviewer({ isAdmin: true }),
  );

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'INTERNAL');
  assert.deepEqual(readKvs(DATA_KEY), STORED, 'the stored dictionary was not changed');
});

test('import answers INTERNAL when the dictionary write fails and leaves the store unchanged', async () => {
  seedWord();
  setKvsFailure([DATA_KEY]);

  const result = await qaDictionary({
    op: 'import',
    csv: 'word,definition\nPaclitaxel,Drug\n',
  }, reviewer({ isAdmin: true }));

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'INTERNAL');
  assert.deepEqual(readKvs(DATA_KEY), STORED, 'the stored dictionary was not changed');
});

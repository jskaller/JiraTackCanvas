import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { saveLanguagePack } from '../../lib/qaLanguagePacks.js';
import { qaLangPack } from './qaLangPack.js';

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

test('the list has the bundled languages and any uploaded one', async () => {
  await saveLanguagePack({
    name: 'French',
    aff: 'SET UTF-8\n',
    dic: '1\nbonjour\n',
    validate: () => ({ ok: true }),
  });

  const result = await qaLangPack({ op: 'list' }, reviewer());
  assert.equal(result.ok, true);
  const ids = result.data.languages.map((language) => language.id);
  assert.ok(ids.includes('en'));
  assert.ok(ids.includes('es'));
  assert.equal(result.data.languages.filter((language) => language.bundled === false).length, 1);
});

test('one uploaded pair is served as data', async () => {
  const saved = await saveLanguagePack({
    name: 'French',
    aff: 'SET UTF-8\n',
    dic: '1\nbonjour\n',
    validate: () => ({ ok: true }),
  });

  const result = await qaLangPack({ op: 'get', id: saved.pack.id }, reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.aff, 'SET UTF-8\n');
  assert.equal(result.data.dic, '1\nbonjour\n');
});

test('an unknown pack is not found, and the gate applies', async () => {
  const missing = await qaLangPack({ op: 'get', id: 'nope' }, reviewer());
  assert.equal(missing.error.code, 'NOT_FOUND');

  const gated = await qaLangPack({ op: 'list' }, reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');

  const guest = await qaLangPack({ op: 'list' }, reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
});

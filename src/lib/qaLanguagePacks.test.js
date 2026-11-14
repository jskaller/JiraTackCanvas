import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { writeCanvasQaConfig } from './qaCanvasConfig.js';
import {
  LIMITS,
  deleteLanguagePack,
  listLanguagePacks,
  readLanguagePack,
  saveLanguagePack,
} from './qaLanguagePacks.js';

const AFF = 'SET UTF-8\n';
const DIC = '2\nbonjour\nmonde\n';

beforeEach(() => {
  resetKvs();
});

test('a pair round-trips through chunked storage', async () => {
  const saved = await saveLanguagePack({
    name: 'French',
    aff: AFF,
    dic: DIC,
    licence: 'test',
    uploadedBy: 'acc-admin',
    validate: () => ({ ok: true }),
  });
  assert.ok(saved.pack.id);
  assert.equal(saved.pack.bytes, AFF.length + DIC.length);

  const pack = await readLanguagePack(saved.pack.id);
  assert.equal(pack.aff, AFF);
  assert.equal(pack.dic, DIC);
  assert.equal(pack.name, 'French');

  const list = await listLanguagePacks();
  assert.deepEqual(list.map((item) => item.id), [saved.pack.id]);
  assert.equal(list[0].uploadedBy, 'acc-admin');
});

test('a large dictionary is split into chunks and reassembled', async () => {
  const bigDic = `1\n${'a'.repeat(LIMITS.chunkChars + 10)}\n`;
  const saved = await saveLanguagePack({
    name: 'Big',
    aff: AFF,
    dic: bigDic,
    validate: () => ({ ok: true }),
  });
  assert.equal(saved.pack.chunks.dic, 2);
  const pack = await readLanguagePack(saved.pack.id);
  assert.equal(pack.dic, bigDic);
});

test('an unvalidated pair is refused', async () => {
  const result = await saveLanguagePack({
    name: 'Broken',
    aff: '',
    dic: DIC,
    validate: () => ({ ok: false, reason: 'nope' }),
  });
  assert.match(String(result.error), /required/);
});

test('a file over the hard limit is refused', async () => {
  const result = await saveLanguagePack({
    name: 'Huge',
    aff: 'x'.repeat(LIMITS.affBytes + 1),
    dic: DIC,
    validate: () => ({ ok: true }),
  });
  assert.match(String(result.error), /aff file is larger/);
});

test('a language in use cannot be deleted', async () => {
  const saved = await saveLanguagePack({
    name: 'French',
    aff: AFF,
    dic: DIC,
    validate: () => ({ ok: true }),
  });
  await writeCanvasQaConfig('Canvas A', { language: saved.pack.id }, { by: 'acc' });

  const blocked = await deleteLanguagePack(saved.pack.id);
  assert.match(String(blocked.error), /1 canvas use this language/);

  await writeCanvasQaConfig('Canvas A', { language: 'auto' }, { by: 'acc' });
  const removed = await deleteLanguagePack(saved.pack.id);
  assert.equal(removed.deleted, saved.pack.id);
  assert.deepEqual(await listLanguagePacks(), []);
});

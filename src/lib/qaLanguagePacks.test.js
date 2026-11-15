import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvsStats, resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { writeCanvasQaConfig } from './qaCanvasConfig.js';
import {
  LIMITS,
  appendLanguageChunk,
  beginLanguageUpload,
  deleteLanguagePack,
  finishLanguageUpload,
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

test('a chunked upload assembles and validates at the end', async () => {
  const begun = await beginLanguageUpload({ name: 'Chunked', code: 'fr', licence: 'test', uploadedBy: 'acc' });
  assert.ok(begun.id);

  await appendLanguageChunk({ id: begun.id, kind: 'aff', index: 0, text: AFF });
  await appendLanguageChunk({ id: begun.id, kind: 'dic', index: 0, text: DIC.slice(0, 5) });
  await appendLanguageChunk({ id: begun.id, kind: 'dic', index: 1, text: DIC.slice(5) });

  const beforeFinishing = kvsStats().gets;
  const finished = await finishLanguageUpload(begun.id);
  assert.ok(finished.pack);
  assert.equal(finished.pack.status, 'ready');
  // Finishing must not reassemble the dictionary: that is what timed out.
  assert.ok(kvsStats().gets - beforeFinishing <= 4, 'finish reads only the manifest and the heads');

  const pack = await readLanguagePack(begun.id);
  assert.equal(pack.aff, AFF);
  assert.equal(pack.dic, DIC);
  assert.deepEqual((await listLanguagePacks()).map((item) => item.id), [begun.id]);
});

test('an incomplete or invalid chunked upload is refused', async () => {
  const begun = await beginLanguageUpload({ name: 'Broken', code: 'de' });
  await appendLanguageChunk({ id: begun.id, kind: 'aff', index: 0, text: AFF });
  // The .dic was never sent.
  const incomplete = await finishLanguageUpload(begun.id);
  assert.match(String(incomplete.error), /Both the \.aff and \.dic/);
});

test('chunks are only accepted while an upload is open', async () => {
  const begun = await beginLanguageUpload({ name: 'Closed', code: 'nl' });
  await appendLanguageChunk({ id: begun.id, kind: 'aff', index: 0, text: AFF });
  await appendLanguageChunk({ id: begun.id, kind: 'dic', index: 0, text: DIC });
  await finishLanguageUpload(begun.id);

  const late = await appendLanguageChunk({ id: begun.id, kind: 'dic', index: 1, text: 'x' });
  assert.match(String(late.error), /No upload/);
});

test('a dictionary without a SET directive is refused at finish', async () => {
  const begun = await beginLanguageUpload({ name: 'NoSet', code: 'it' });
  await appendLanguageChunk({ id: begun.id, kind: 'aff', index: 0, text: 'this is not an affix file\n' });
  await appendLanguageChunk({ id: begun.id, kind: 'dic', index: 0, text: '1\nbonjour\n' });
  const finished = await finishLanguageUpload(begun.id);
  assert.match(String(finished.error), /SET directive/);
});

test('the id is the language code, and a second pack for it is refused', async () => {
  const first = await beginLanguageUpload({ name: 'French', code: 'fr' });
  assert.equal(first.id, 'fr');

  const second = await beginLanguageUpload({ name: 'French (again)', code: 'fr' });
  assert.match(String(second.error), /already installed/);

  const bad = await beginLanguageUpload({ name: 'Nope', code: 'fr-FR' });
  assert.match(String(bad.error), /two- or three-letter/);
});

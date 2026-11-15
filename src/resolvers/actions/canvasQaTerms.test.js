import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { mutateInstallationConfig } from '../../lib/config.js';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { ADMIN_CONTEXT, USER_CONTEXT } from '../../../scripts/test-support/fixtures.mjs';
import {
  addCanvasQaTerm,
  getCanvasQaTerms,
  getQaSettings,
  importCanvasQaTerms,
  removeCanvasQaTerm,
  setCanvasQaPacks,
  setCanvasQaLanguage,
  setCanvasQaTermsEnabled,
  uploadCanvasQaLanguage,
  deleteCanvasQaLanguage,
  uploadQaGlossary,
  deleteQaGlossary,
} from './admin.js';

beforeEach(async () => {
  resetKvs();
  resetApi();
});

async function seedCanvas() {
  const { record } = await ensureCanvasRecord({ name: 'Montefiore review' });
  return record;
}

test('an admin sees the list and the canvas switch', async () => {
  const canvas = await seedCanvas();
  const empty = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  assert.equal(empty.ok, true);
  assert.equal(empty.data.enabled, true);
  assert.deepEqual(empty.data.words, []);
});

test('a QA seat can edit terms; a plain user cannot', async () => {
  const canvas = await seedCanvas();

  const denied = await addCanvasQaTerm(USER_CONTEXT, { canvasKey: canvas.key, word: 'Montefiore' });
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');

  await mutateInstallationConfig((config) => ({ ...config, qaPackEnabled: true }));

  const added = await addCanvasQaTerm(USER_CONTEXT, {
    canvasKey: canvas.key,
    word: 'Montefiore',
    definition: 'Health system',
  });
  assert.equal(added.ok, true);
  assert.equal(added.data.words[0].word, 'montefiore');
  assert.equal(added.data.words[0].addedBy, 'acc-user');
  assert.equal(added.data.words[0].definition, 'Health system');

  const removed = await removeCanvasQaTerm(USER_CONTEXT, { canvasKey: canvas.key, word: 'Montefiore' });
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.data.words, []);
});

test('the switch is per canvas and survives the list changing', async () => {
  const canvas = await seedCanvas();
  const other = await ensureCanvasRecord({ name: 'Other review' });

  await setCanvasQaTermsEnabled(ADMIN_CONTEXT, { canvasKey: canvas.key, enabled: false });
  await addCanvasQaTerm(ADMIN_CONTEXT, { canvasKey: canvas.key, word: 'Taxol' });

  const thisOne = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  assert.equal(thisOne.data.enabled, false);
  assert.equal(thisOne.data.words.length, 1);

  const elsewhere = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: other.record.key });
  assert.equal(elsewhere.data.enabled, true);
});

test('a CSV import reports additions and rejections', async () => {
  const canvas = await seedCanvas();
  const result = await importCanvasQaTerms(ADMIN_CONTEXT, {
    canvasKey: canvas.key,
    csv: 'word,definition\nMontefiore,Health system\n"two words",Phrase\n',
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.added, 1);
  assert.equal(result.data.rejected.length, 1);
  assert.equal(result.data.words[0].word, 'montefiore');
});

test('sector packs are listed with the switch and enabled per canvas', async () => {
  const canvas = await seedCanvas();
  const other = await ensureCanvasRecord({ name: 'Other review' });

  const before = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  assert.ok(before.data.packs.length >= 2);
  assert.equal(before.data.packs.every((pack) => pack.enabled === false), true);

  const set = await setCanvasQaPacks(ADMIN_CONTEXT, { canvasKey: canvas.key, packs: ['medical'] });
  assert.deepEqual(set.data.packs, ['medical']);

  const after = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  assert.deepEqual(after.data.packs.filter((pack) => pack.enabled).map((pack) => pack.id), ['medical']);

  const elsewhere = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: other.record.key });
  assert.equal(elsewhere.data.packs.some((pack) => pack.enabled), false);
});

test('the language is chosen per canvas and must exist', async () => {
  const canvas = await seedCanvas();

  const before = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  assert.equal(before.data.language, 'auto');
  assert.deepEqual(before.data.languages.map((item) => item.id), ['en', 'es']);

  const set = await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: canvas.key, language: 'es' });
  assert.equal(set.data.language, 'es');

  const after = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  assert.equal(after.data.language, 'es');

  const bogus = await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: canvas.key, language: 'zz' });
  assert.equal(bogus.error.code, 'BAD_REQUEST');
});

test('an admin can add a language and it becomes selectable', async () => {
  const canvas = await seedCanvas();
  const uploaded = await uploadCanvasQaLanguage(ADMIN_CONTEXT, {
    name: 'French',
    aff: 'SET UTF-8\n',
    dic: '1\nbonjour\n',
    licence: 'test pair',
  });
  assert.equal(uploaded.ok, true);

  const data = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  const french = data.data.languages.find((item) => item.bundled === false);
  assert.ok(french);
  assert.equal(french.name, 'French');

  // It can be selected only while it exists.
  const set = await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: canvas.key, language: french.id });
  assert.equal(set.ok, true);

  const blocked = await deleteCanvasQaLanguage(ADMIN_CONTEXT, { id: french.id });
  assert.match(String(blocked.error.message), /1 canvas use this language/);

  await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: canvas.key, language: 'auto' });
  const removed = await deleteCanvasQaLanguage(ADMIN_CONTEXT, { id: french.id });
  assert.equal(removed.ok, true);
});

test('a pair that does not parse is refused', async () => {
  const result = await uploadCanvasQaLanguage(ADMIN_CONTEXT, {
    name: 'Broken',
    aff: 'not aff',
    dic: 'not dic',
  });
  assert.equal(result.error.code, 'VALIDATION_ERROR');
});

test('a QA user cannot add a language', async () => {
  const result = await uploadCanvasQaLanguage(USER_CONTEXT, {
    name: 'French',
    aff: 'SET UTF-8\n',
    dic: '1\nbonjour\n',
  });
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
});

test('QA settings list the shared objects without a canvas', async () => {
  const result = await getQaSettings(ADMIN_CONTEXT);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.languages.slice(0, 2).map((item) => item.id), ['en', 'es']);
  assert.ok(result.data.packs.length >= 2);
  assert.ok(Array.isArray(result.data.words));
});

test('a plain user cannot open QA settings', async () => {
  const denied = await getQaSettings(USER_CONTEXT);
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');

  await mutateInstallationConfig((config) => ({ ...config, qaPackEnabled: true }));
  const allowed = await getQaSettings(USER_CONTEXT);
  assert.equal(allowed.ok, true);
});

test('a QA user can add a glossary, and it appears in QA settings and on a canvas', async () => {
  await mutateInstallationConfig((config) => ({ ...config, qaPackEnabled: true }));
  const canvas = await seedCanvas();

  const saved = await uploadQaGlossary(USER_CONTEXT, {
    name: 'Service lines',
    csv: 'word\nMontefiore\npaclitaxel\n',
  });
  assert.equal(saved.ok, true);
  const glossaryId = saved.data.glossary.id;

  const settings = await getQaSettings(USER_CONTEXT);
  const custom = settings.data.packs.find((pack) => pack.custom);
  assert.equal(custom.name, 'Service lines');
  assert.equal(custom.wordCount, 2);

  const canvasData = await getCanvasQaTerms(USER_CONTEXT, { canvasKey: canvas.key });
  assert.ok(canvasData.data.packs.some((pack) => pack.id === glossaryId && pack.custom));

  const set = await setCanvasQaPacks(USER_CONTEXT, { canvasKey: canvas.key, packs: [glossaryId] });
  assert.deepEqual(set.data.packs, [glossaryId]);

  const blocked = await deleteQaGlossary(USER_CONTEXT, { id: glossaryId });
  assert.match(String(blocked.error.message), /1 canvas use this glossary/);
});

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

test('a QA seat can add terms but only an admin can remove them', async () => {
  const canvas = await seedCanvas();

  const denied = await addCanvasQaTerm(USER_CONTEXT, { canvasKey: canvas.key, word: 'Montefiore' });
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');

  await mutateInstallationConfig((config) => ({
    ...config,
    qaPackEnabled: true,
    qaAllowedUsers: [{ accountId: 'acc-user', displayName: 'QA user' }],
  }));

  const added = await addCanvasQaTerm(USER_CONTEXT, {
    canvasKey: canvas.key,
    word: 'Montefiore',
    definition: 'Health system',
  });
  assert.equal(added.ok, true);
  assert.equal(added.data.words[0].word, 'montefiore');
  assert.equal(added.data.words[0].addedBy, 'acc-user');
  assert.equal(added.data.words[0].definition, 'Health system');

  // Removal changes what every reviewer sees and is the way a hidden flag
  // comes back: admin-only (D88).
  const blockedRemove = await removeCanvasQaTerm(USER_CONTEXT, { canvasKey: canvas.key, word: 'Montefiore' });
  assert.equal(blockedRemove.error.code, 'INSUFFICIENT_SCOPE');

  const removed = await removeCanvasQaTerm(ADMIN_CONTEXT, { canvasKey: canvas.key, word: 'Montefiore' });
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
  assert.deepEqual(before.data.languages.map((item) => item.id), ['en', 'en-GB', 'es']);

  const set = await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: canvas.key, language: 'es' });
  assert.equal(set.data.language, 'es');

  const after = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  assert.equal(after.data.language, 'es');

  const bogus = await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: canvas.key, language: 'zz' });
  assert.equal(bogus.error.code, 'BAD_REQUEST');
});

test('languages come from the build, not from uploads', async () => {
  const canvas = await seedCanvas();
  const data = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  // Only the bundled dictionaries are selectable, and the list is generated
  // from the shared registry so it cannot drift (D79).
  assert.deepEqual(data.data.languages.map((item) => item.id), ['en', 'en-GB', 'es']);
  assert.equal(data.data.languages.every((item) => item.bundled === true), true);

  const unsupported = await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: canvas.key, language: 'fr' });
  assert.equal(unsupported.error.code, 'BAD_REQUEST');
});

test('QA settings list the shared objects without a canvas', async () => {
  const result = await getQaSettings(ADMIN_CONTEXT);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.languages.map((item) => item.id), ['en', 'en-GB', 'es']);
  assert.ok(result.data.packs.length >= 2);
  assert.ok(Array.isArray(result.data.words));
});

test('a plain user cannot open QA settings', async () => {
  const denied = await getQaSettings(USER_CONTEXT);
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');

  await mutateInstallationConfig((config) => ({
    ...config,
    qaPackEnabled: true,
    qaAllowedUsers: [{ accountId: 'acc-user', displayName: 'QA user' }],
  }));
  const allowed = await getQaSettings(USER_CONTEXT);
  assert.equal(allowed.ok, true);
});

test('a user not on the QA allowlist cannot open QA settings even when the pack is on', async () => {
  await mutateInstallationConfig((config) => ({
    ...config,
    qaPackEnabled: true,
    qaAllowedUsers: [{ accountId: 'acc-other', displayName: 'Other QA user' }],
  }));
  const denied = await getQaSettings(USER_CONTEXT);
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');
});

test('a QA user can add a glossary, and it appears in QA settings and on a canvas', async () => {
  await mutateInstallationConfig((config) => ({
    ...config,
    qaPackEnabled: true,
    qaAllowedUsers: [{ accountId: 'acc-user', displayName: 'QA user' }],
  }));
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

  // A QA seat can add a glossary; removing one is admin-only (D88). An admin
  // still cannot delete one a canvas is using.
  const blocked = await deleteQaGlossary(USER_CONTEXT, { id: glossaryId });
  assert.equal(blocked.error.code, 'INSUFFICIENT_SCOPE');

  const inUse = await deleteQaGlossary(ADMIN_CONTEXT, { id: glossaryId });
  assert.match(String(inUse.error.message), /1 canvas use this glossary/);
});

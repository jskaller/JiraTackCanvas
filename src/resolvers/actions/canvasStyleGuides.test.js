import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord, readCanvasRecord } from '../../lib/canvasRegistry.js';
import { readStyleGuides } from '../../lib/qaStyleGuides.js';
import { ADMIN_CONTEXT, USER_CONTEXT } from '../../../scripts/test-support/fixtures.mjs';
import {
  createQaStyleGuide,
  deleteQaStyleGuide,
  getCanvasQaTerms,
  getQaSettings,
  listQaStyleGuides,
  setCanvasStyleGuide,
  updateQaStyleGuide,
} from './admin.js';

beforeEach(async () => {
  resetKvs();
  resetApi();
});

async function seedCanvas(name = 'Montefiore review') {
  const { record } = await ensureCanvasRecord({ name });
  return record;
}

test('the QA team can create and edit a guide; a plain user cannot', async () => {
  const denied = await createQaStyleGuide(USER_CONTEXT, { name: 'Design', colours: ['#0052cc'] });
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');

  const created = await createQaStyleGuide(ADMIN_CONTEXT, {
    name: 'Design system',
    colours: ['#0052CC'],
    fonts: ['Inter'],
  });
  assert.equal(created.ok, true);
  const guide = created.data.guide;
  assert.equal(guide.name, 'Design system');
  assert.deepEqual(guide.colours, ['#0052cc']);

  const edited = await updateQaStyleGuide(ADMIN_CONTEXT, {
    id: guide.id,
    name: 'Design system v2',
    colours: ['#0052cc', '#172b4d'],
    fonts: ['Inter'],
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.data.guide.name, 'Design system v2');
  assert.deepEqual(edited.data.guide.colours, ['#0052cc', '#172b4d']);
});

test('a canvas attaches one guide, and a guide in use cannot be deleted', async () => {
  const canvas = await seedCanvas();
  const created = await createQaStyleGuide(ADMIN_CONTEXT, { name: 'Design', colours: ['#0052cc'] });
  const guide = created.data.guide;

  const attached = await setCanvasStyleGuide(ADMIN_CONTEXT, {
    canvasKey: canvas.key,
    styleGuideId: guide.id,
  });
  assert.equal(attached.ok, true);
  assert.equal((await readCanvasRecord(canvas.key)).styleGuideId, guide.id);

  const terms = await getCanvasQaTerms(ADMIN_CONTEXT, { canvasKey: canvas.key });
  assert.equal(terms.data.styleGuideId, guide.id);
  assert.deepEqual(terms.data.styleGuides.map((item) => item.id), [guide.id]);

  const blocked = await deleteQaStyleGuide(ADMIN_CONTEXT, { id: guide.id });
  assert.equal(blocked.error.code, 'BAD_REQUEST');
  assert.match(String(blocked.error.message), /still use|still uses/);

  // Detach, then the guide can go.
  await setCanvasStyleGuide(ADMIN_CONTEXT, { canvasKey: canvas.key, styleGuideId: null });
  const removed = await deleteQaStyleGuide(ADMIN_CONTEXT, { id: guide.id });
  assert.equal(removed.ok, true);
  assert.deepEqual(await readStyleGuides(), []);
});

test('deleting a guide is admin-only', async () => {
  const created = await createQaStyleGuide(ADMIN_CONTEXT, { name: 'Design', colours: ['#0052cc'] });
  const denied = await deleteQaStyleGuide(USER_CONTEXT, { id: created.data.guide.id });
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');
});

test('QA settings list guides with their usage', async () => {
  const canvas = await seedCanvas();
  const created = await createQaStyleGuide(ADMIN_CONTEXT, { name: 'Design', colours: ['#0052cc'] });
  await setCanvasStyleGuide(ADMIN_CONTEXT, {
    canvasKey: canvas.key,
    styleGuideId: created.data.guide.id,
  });

  const settings = await getQaSettings(ADMIN_CONTEXT);
  assert.equal(settings.ok, true);
  assert.equal(settings.data.styleGuides.length, 1);
  assert.equal(settings.data.styleGuides[0].usedBy, 1);

  const listed = await listQaStyleGuides(ADMIN_CONTEXT);
  assert.equal(listed.ok, true);
  assert.equal(listed.data.guides[0].usedBy, 1);
});

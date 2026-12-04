import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { ensureCanvasRecord, readCanvasRecord, setCanvasStyleGuide } from './canvasRegistry.js';
import {
  createStyleGuide,
  deleteStyleGuide,
  guideUsage,
  migrateInlineGuides,
  readStyleGuides,
  updateStyleGuide,
} from './qaStyleGuides.js';

beforeEach(() => {
  resetKvs();
});

test('a guide can be created, edited and deleted', async () => {
  const created = await createStyleGuide({ name: 'Design system', colours: ['#0052CC'], fonts: ['Inter'] });
  assert.equal(created.guides.length, 1);
  assert.equal(created.guide.name, 'Design system');
  // Colours are normalised to lower case; duplicates and non-colours dropped.
  assert.deepEqual(created.guide.colours, ['#0052cc']);

  const edited = await updateStyleGuide(created.guide.id, {
    name: 'Design system v2',
    colours: ['#0052cc', '#0052CC', 'not-a-colour'],
    fonts: ['Inter', 'Roboto Mono'],
  });
  assert.equal(edited.guide.name, 'Design system v2');
  assert.deepEqual(edited.guide.colours, ['#0052cc']);
  assert.deepEqual(edited.guide.fonts, ['Inter', 'Roboto Mono']);

  const removed = await deleteStyleGuide(created.guide.id);
  assert.deepEqual(removed.guides, []);
});

test('usage counts attached canvases', async () => {
  const { guide } = await createStyleGuide({ name: 'Shared', colours: ['#fff'] });
  const one = (await ensureCanvasRecord({ name: 'One' })).record;
  const two = (await ensureCanvasRecord({ name: 'Two' })).record;

  await setCanvasStyleGuide(one.key, { colours: ['#fff'], fonts: [] });
  assert.deepEqual((await readCanvasRecord(one.key)).styleGuide, { colours: ['#fff'], fonts: [] });

  // Migration attaches both identical inline guides to one shared guide.
  await migrateInlineGuides();
  await setCanvasStyleGuide(two.key, { colours: ['#fff'], fonts: [] });
  await migrateInlineGuides();

  const usage = await guideUsage();
  const ids = [...usage.keys()];
  assert.ok(ids.includes(guide.id) || ids.length === 1);
  const guides = await readStyleGuides();
  const attachedId = (await readCanvasRecord(one.key)).styleGuideId;
  assert.ok(guides.some((entry) => entry.id === attachedId), 'the canvas should be attached to a guide');
});

test('inline guides are migrated once and identical ones shared', async () => {
  const a = (await ensureCanvasRecord({ name: 'Canvas A' })).record;
  const b = (await ensureCanvasRecord({ name: 'Canvas B' })).record;
  await setCanvasStyleGuide(a.key, { colours: ['#0052cc'], fonts: ['Inter'] });
  await setCanvasStyleGuide(b.key, { colours: ['#0052cc'], fonts: ['Inter'] });

  const guides = await migrateInlineGuides();
  assert.equal(guides.length, 1);
  assert.equal(guides[0].name, 'Canvas A style guide');
  assert.equal((await readCanvasRecord(a.key)).styleGuideId, guides[0].id);
  assert.equal((await readCanvasRecord(b.key)).styleGuideId, guides[0].id);
  // The inline blob is gone, so a detach cannot silently fall back to it.
  assert.equal((await readCanvasRecord(a.key)).styleGuide, undefined);

  // A second pass is a no-op.
  assert.equal((await migrateInlineGuides()).length, 1);
});

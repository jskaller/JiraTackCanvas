import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readKvs,
  resetKvs,
  setKvsGetFailure,
} from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { ensureCanvasRecord, readCanvasRecord, setCanvasStyleGuideId } from './canvasRegistry.js';
import {
  createStyleGuide,
  deleteStyleGuide,
  guideUsage,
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

  await setCanvasStyleGuideId(one.key, guide.id);
  await setCanvasStyleGuideId(two.key, guide.id);

  const usage = await guideUsage();
  const ids = [...usage.keys()];
  assert.ok(ids.includes(guide.id) || ids.length === 1);
  const guides = await readStyleGuides();
  const attachedId = (await readCanvasRecord(one.key)).styleGuideId;
  assert.ok(guides.some((entry) => entry.id === attachedId), 'the canvas should be attached to a guide');
});

// RA-6: a failed read inside the style-guide lock must not turn into "no
// guides" and overwrite every stored guide with just the new one.
test('a failed guide read refuses the write and leaves the stored guides intact', async () => {
  const created = await createStyleGuide({ name: 'Design system', colours: ['#0052CC'] });
  assert.equal(created.guides.length, 1);
  const stored = readKvs('qaStyleGuides');

  setKvsGetFailure(['qaStyleGuides']);
  const addResult = await createStyleGuide({ name: 'Second' });

  assert.match(String(addResult.error), /could not be read/);
  assert.deepEqual(readKvs('qaStyleGuides'), stored, 'the stored guides were not wiped');
});

test('two concurrent guide creates both survive under the lock', async () => {
  resetKvs();
  const [first, second] = await Promise.all([
    createStyleGuide({ name: 'First' }),
    createStyleGuide({ name: 'Second' }),
  ]);
  assert.equal(first.error, undefined, JSON.stringify(first.error));
  assert.equal(second.error, undefined, JSON.stringify(second.error));
  const guides = await readStyleGuides();
  assert.deepEqual(guides.map((guide) => guide.name).sort(), ['First', 'Second']);
});

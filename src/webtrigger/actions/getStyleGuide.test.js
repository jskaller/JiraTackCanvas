import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { getStyleGuide } from './getStyleGuide.js';

beforeEach(() => {
  resetKvs();
});

// This import is the guard: the module once imported `canAccessCanvas` from
// lib/access.js, which does not export it, and nothing loaded the file to notice.
test('a canvas with no guide answers with empty arrays', async () => {
  const result = await getStyleGuide({ canvasId: 'Fixture canvas' }, { sub: 'acc-1', scope: 'create' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { colours: [], fonts: [] });
});

test('a guest cannot read a style guide for a canvas they do not have', async () => {
  const result = await getStyleGuide(
    { canvasId: 'Fixture canvas' },
    { sub: 'acc-1', scope: 'guest_create', permittedCanvases: ['Other canvas'] },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
});

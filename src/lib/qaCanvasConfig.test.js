import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { readCanvasQaConfig, writeCanvasQaConfig } from './qaCanvasConfig.js';

beforeEach(() => {
  resetKvs();
});

test('a canvas starts with Custom Terms on and no packs', async () => {
  const config = await readCanvasQaConfig('Canvas A');
  assert.equal(config.customTerms, true);
  assert.deepEqual(config.packs, []);
  assert.equal(config.updatedBy, null);
});

test('the switch is per canvas and attributed', async () => {
  await writeCanvasQaConfig('Canvas A', { customTerms: false }, { by: 'acc-josh' });

  const a = await readCanvasQaConfig('Canvas A');
  assert.equal(a.customTerms, false);
  assert.equal(a.updatedBy, 'acc-josh');

  const b = await readCanvasQaConfig('Canvas B');
  assert.equal(b.customTerms, true);
});

test('a later write keeps fields it was not asked about', async () => {
  await writeCanvasQaConfig('Canvas A', { customTerms: false, packs: ['medical'] }, { by: 'a' });
  await writeCanvasQaConfig('Canvas A', { packs: ['medical', 'legal'] }, { by: 'b' });

  const config = await readCanvasQaConfig('Canvas A');
  assert.equal(config.customTerms, false);
  assert.deepEqual(config.packs, ['medical', 'legal']);
  assert.equal(config.updatedBy, 'b');
});

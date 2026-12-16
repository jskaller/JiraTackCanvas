import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  kvsKeys,
  readKvs,
  resetKvs,
  setKvsGetFailure,
} from '../../scripts/test-support/stubs/forge-kvs.mjs';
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

test('the language defaults to auto and round-trips', async () => {
  const initial = await readCanvasQaConfig('Canvas A');
  assert.equal(initial.language, 'auto');

  await writeCanvasQaConfig('Canvas A', { language: 'es' }, { by: 'acc-josh' });
  const stored = await readCanvasQaConfig('Canvas A');
  assert.equal(stored.language, 'es');

  // Another field must not reset the language.
  await writeCanvasQaConfig('Canvas A', { customTerms: false }, { by: 'acc-josh' });
  assert.equal((await readCanvasQaConfig('Canvas A')).language, 'es');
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

// RA-6: the read-modify-write is serialised, and a failed read inside it must
// not be replaced by defaults and written over the stored settings.
test('two concurrent config writes both survive under the lock', async () => {
  await Promise.all([
    writeCanvasQaConfig('Canvas A', { customTerms: false }, { by: 'a' }),
    writeCanvasQaConfig('Canvas A', { packs: ['medical'], language: 'es' }, { by: 'b' }),
  ]);

  const config = await readCanvasQaConfig('Canvas A');
  assert.equal(config.customTerms, false, 'the customTerms switch was not lost');
  assert.deepEqual(config.packs, ['medical'], 'the packs were not lost');
  assert.equal(config.language, 'es', 'the language was not lost');
});

test('a failed read makes the write return null and leaves the stored config intact', async () => {
  await writeCanvasQaConfig('Canvas A', {
    customTerms: false,
    packs: ['medical', 'legal'],
    language: 'es',
  }, { by: 'a' });
  const key = kvsKeys().find((candidate) => candidate.startsWith('qaCanvas:'));
  assert.ok(key, 'the config document exists');
  const stored = readKvs(key);

  setKvsGetFailure(['qaCanvas:']);
  const result = await writeCanvasQaConfig(
    'Canvas A',
    { customTerms: true, packs: [], language: 'auto' },
    { by: 'b' },
  );

  assert.equal(result.ok, false, 'a failed read is not a write of the defaults');
  assert.ok(!result.busy);
  assert.deepEqual(readKvs(key), stored, 'the stored settings were not wiped');
});

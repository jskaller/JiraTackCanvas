import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { qaDictionaries } from './qaDictionaries.js';

const claims = (extra = {}) => ({
  sub: 'acc-reviewer',
  scope: 'create',
  qaAvailable: true,
  ...extra,
});

beforeEach(() => {
  resetKvs();
});

test('returns bundled languages, permanent installs and the free catalogue', async () => {
  seedKvs({ installationConfig: { qaInstalledLanguages: ['fr'] } });

  const result = await qaDictionaries({}, claims());

  assert.equal(result.ok, true);
  const bundled = result.data.bundled.map((item) => item.id);
  assert.deepEqual(bundled, ['en', 'en-GB', 'es']);
  assert.deepEqual(result.data.installed, ['fr']);
  const french = result.data.available.find((entry) => entry.id === 'fr');
  assert.ok(french);
  assert.match(french.affUrl, /^https:\/\/cdn\.jsdelivr\.net\/npm\/dictionary-fr@/);
  assert.match(french.dicSha256, /^[a-f0-9]{64}$/);
});

test('guests and installations without the pack are refused', async () => {
  const guest = await qaDictionaries({}, claims({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');

  const gated = await qaDictionaries({}, claims({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');
});

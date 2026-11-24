import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, readKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { recordWriteSpend, readHourSpend, spendKey } from './spendLedger.js';

const HOUR = Date.parse('2026-11-23T10:00:00Z');

beforeEach(() => {
  resetKvs();
});

test('spend accumulates within the installation hour', async () => {
  assert.equal(await recordWriteSpend('inst-1', 3, HOUR), 3);
  assert.equal(await recordWriteSpend('inst-1', 2, HOUR + 1000), 5);
  assert.equal(await readHourSpend('inst-1', HOUR + 2000), 5);
  assert.deepEqual(readKvs(spendKey('inst-1', HOUR)), { points: 5 });
});

test('installations and hours are isolated', async () => {
  await recordWriteSpend('inst-1', 3, HOUR);
  assert.equal(await readHourSpend('inst-2', HOUR), 0);
  assert.equal(await readHourSpend('inst-1', HOUR + 3600 * 1000), 0);
});

test('zero, negative and missing installs record nothing', async () => {
  assert.equal(await recordWriteSpend('inst-1', 0, HOUR), 0);
  assert.equal(await recordWriteSpend('', 3, HOUR), 0);
  assert.equal(await readHourSpend('', HOUR), 0);
});

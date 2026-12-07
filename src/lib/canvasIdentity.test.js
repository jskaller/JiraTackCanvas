import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  ensureCanvasRecord,
  findCanvasKeyByLabel,
  readCanvasRecord,
  renameCanvasRecord,
  setCanvasFolder,
} from './canvasRegistry.js';
import {
  canvasIdsFromPayload,
  isGeneratedCanvasKey,
  resolveCanvas,
} from './canvasIdentity.js';

beforeEach(() => {
  resetKvs();
});

async function seed({ name, seedKey = null }) {
  const { record } = await ensureCanvasRecord({ name, seedKey });
  return record;
}

test('a key resolves to its record', async () => {
  const record = await seed({ name: 'Seed canvas', seedKey: 'KAN-90' });

  assert.equal((await resolveCanvas({ canvasKey: 'KAN-90' })).key, record.key);
});

test('a display name does not resolve', async () => {
  await seed({ name: 'Shopify + Example.com' });

  assert.equal(await resolveCanvas({ canvasName: 'Shopify + Example.com' }), null);
  assert.equal(await resolveCanvas({ canvasId: 'Shopify + Example.com' }), null);
});

test('an unknown or missing key resolves to null', async () => {
  await seed({ name: 'Known' });

  assert.equal(await resolveCanvas({ canvasKey: 'KAN-404' }), null);
  assert.equal(await resolveCanvas({ canvasKey: 'c-00000000' }), null);
  assert.equal(await resolveCanvas({}), null);
  assert.equal(await resolveCanvas(), null);
});

test('the key is the identity even when the label is passed alongside', async () => {
  const record = await seed({ name: 'Cancer Pages', seedKey: 'KAN-90' });

  assert.equal(
    (await resolveCanvas(canvasIdsFromPayload({ canvasId: 'KAN-90', canvasName: 'Cancer Pages' }))).key,
    record.key,
  );
});

test('a payload id is read as a key, and a label is not turned into one', () => {
  assert.deepEqual(canvasIdsFromPayload({ canvasId: 'KAN-90' }), { canvasKey: 'KAN-90' });
  assert.deepEqual(canvasIdsFromPayload({ canvasId: 'Shopify + Example.com' }), {
    canvasKey: 'Shopify + Example.com',
  });
  assert.deepEqual(canvasIdsFromPayload({ canvasKey: 'c-abcdef12' }), { canvasKey: 'c-abcdef12' });
  assert.deepEqual(canvasIdsFromPayload({}), { canvasKey: '' });
  assert.deepEqual(canvasIdsFromPayload(null), { canvasKey: '' });
});

test('the key-shape helper only claims generated keys', () => {
  assert.equal(isGeneratedCanvasKey('c-abcdef12'), true);
  assert.equal(isGeneratedCanvasKey('c-abcdef'), false);
  assert.equal(isGeneratedCanvasKey('KAN-90'), false);
  assert.equal(isGeneratedCanvasKey('Shopify + Example.com'), false);
});

test('a record is found by its current label, for duplicate checks only', async () => {
  const record = await seed({ name: 'Shopify + Example.com', seedKey: 'KAN-20' });

  assert.equal(await findCanvasKeyByLabel('Shopify + Example.com'), record.key);
  assert.equal(await findCanvasKeyByLabel('  shopify   +   example.com '), record.key);
  assert.equal(await findCanvasKeyByLabel('not a canvas'), null);
});

test('a rename moves the label, not the key', async () => {
  const record = await seed({ name: 'Before', seedKey: 'KAN-30' });

  const renamed = await renameCanvasRecord(record.key, 'After');
  assert.equal(renamed.ok, true);
  assert.equal((await readCanvasRecord(record.key)).name, 'After');
  assert.equal(await findCanvasKeyByLabel('After'), record.key);
  assert.equal(await findCanvasKeyByLabel('Before'), null);
});

test('two canvases cannot share a label', async () => {
  const first = await seed({ name: 'Shared', seedKey: 'KAN-40' });
  const second = await seed({ name: 'Other', seedKey: 'KAN-41' });

  const renamed = await renameCanvasRecord(second.key, '  shared ');
  assert.equal(renamed.ok, false);
  assert.equal(renamed.reason, 'NAME_TAKEN');
  assert.equal(renamed.owner, first.key);
});

test('a record written at a key is not replaced by a later label', async () => {
  const record = await seed({ name: 'Original', seedKey: 'KAN-50' });
  const again = await ensureCanvasRecord({ name: 'Different label', seedKey: 'KAN-50' });

  assert.equal(again.created, false);
  assert.equal(again.record.name, 'Original');
});

test('folder changes do not touch identity', async () => {
  const record = await seed({ name: 'Foldered', seedKey: 'KAN-60' });
  await setCanvasFolder(record.key, 'QA');

  const stored = await readCanvasRecord(record.key);
  assert.equal(stored.folder, 'QA');
  assert.equal((await resolveCanvas({ canvasKey: record.key })).key, record.key);
});

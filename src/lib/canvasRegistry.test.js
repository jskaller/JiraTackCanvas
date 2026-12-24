import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetKvs,
  seedKvs,
  setKvsFailure,
  setKvsQueryFailure,
} from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { ensureCanvasRecord, findCanvasKeyByLabel, loadCanvasRecords } from './canvasRegistry.js';

beforeEach(() => {
  resetKvs();
});

/**
 * H-5: a KVS query failure used to be swallowed into an empty Map, which the
 * dashboard and the launcher reported as "no canvases". An unavailable
 * registry must reject, so callers can say it is unavailable.
 */
test('a failed record query rejects instead of resolving to an empty map', async () => {
  seedKvs({
    'canvas:KAN-118': { key: 'KAN-118', name: 'Seeded canvas' },
  });
  setKvsQueryFailure(['canvas:']);

  await assert.rejects(
    () => loadCanvasRecords(),
    /Injected KVS query failure\./,
  );
});

test('a healthy record query returns every canvas: record with normalised names', async () => {
  seedKvs({
    'canvas:KAN-118': { key: 'KAN-118', name: 'Seeded canvas' },
    'canvas:c-00000001': { key: 'c-00000001', name: 'Another', names: ['Another', 'Older'] },
    'canvasName:unrelated': { key: 'KAN-118' },
    'unrelated:key': { key: 'not-a-canvas' },
  });

  const records = await loadCanvasRecords();

  assert.equal(records.size, 2, 'only canvas: rows are records');
  assert.equal(records.get('KAN-118').name, 'Seeded canvas');
  assert.deepEqual(records.get('KAN-118').names, ['Seeded canvas']);
  assert.deepEqual(records.get('c-00000001').names, ['Another', 'Older']);
});

// L-3: a failed record write is not a created canvas. HEAD swallowed the write
// error and resolved with the unwritten record, so the caller reported success
// for a canvas that did not exist.
test('S4-03: the label clash scan pages past the 2,000-record display cap', async () => {
  const rows = {};
  for (let index = 0; index < 2005; index += 1) {
    const key = `c-${index.toString(16).padStart(8, '0')}`;
    rows[`canvas:${key}`] = { key, name: `Canvas ${index}` };
  }
  rows['canvas:zzzz-late'] = { key: 'zzzz-late', name: 'Late canvas' };
  seedKvs(rows);

  assert.equal(await findCanvasKeyByLabel('Late canvas'), 'zzzz-late');
});

test('a failed canvas record write rejects instead of resolving (L-3)', async () => {
  setKvsFailure(['canvas:']);

  await assert.rejects(
    () => ensureCanvasRecord({ name: 'Will fail', seedKey: 'TEST-77' }),
    /Injected KVS write failure\./,
  );
});

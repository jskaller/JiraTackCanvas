import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, setKvsQueryFailure } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { loadCanvasRecords } from './canvasRegistry.js';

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

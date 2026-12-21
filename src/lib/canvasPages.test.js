import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse } from '../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from './canvasRegistry.js';
import { jiraIssue, pinMetadata, searchPage } from '../../scripts/test-support/fixtures.mjs';
import { enrichCanvasAccess } from './canvasPages.js';

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('canvas access gets its root target and represented pages from the record and tickets', async () => {
  const { record } = await ensureCanvasRecord({
    name: 'Montefiore #4',
    targetUrl: 'https://montefiore.example/',
  });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'KAN-1',
      metadata: pinMetadata({
        canvas: 'Montefiore #4',
        canvasId: record.key,
        url: 'https://montefiore.example/cancer',
      }),
    }),
  ])), { method: 'POST' });

  const access = await enrichCanvasAccess([{ key: record.key, name: 'Montefiore #4' }]);
  assert.equal(access.length, 1);
  assert.equal(access[0].targetUrl, 'https://montefiore.example/');
  assert.deepEqual(access[0].urls, ['https://montefiore.example/', 'https://montefiore.example/cancer']);
});

test('existing access without a record or tickets keeps its shape', async () => {
  resetApi();
  onPath('/rest/api/3/search/jql', () => jsonResponse(404, {}), { method: 'POST' });
  const access = await enrichCanvasAccess([{ key: 'KAN-7', name: 'Guarded canvas' }]);
  assert.deepEqual(access, [{ key: 'KAN-7', name: 'Guarded canvas' }]);
});

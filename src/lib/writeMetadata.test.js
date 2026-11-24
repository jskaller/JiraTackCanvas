import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse } from '../../scripts/test-support/stubs/forge-api.mjs';
import { writeMetadata } from './metadata.js';

const META = {
  pin: {
    canvas: 'Q3 Marketing',
    canvasId: 'c-1',
    url: 'https://example.com/p',
    position: '1,2',
    selector: null,
  },
  version: 1,
};

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('a 429 fails as retryable with the wait attached', async () => {
  onPath('/properties/', () => jsonResponse(429, {}, { 'Retry-After': '25' }), { method: 'PUT' });

  const result = await writeMetadata('TEST-1', META);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.deepEqual(result.error.details, { retryAfterSec: 25 });
});

test('a 429 is not retried into', async () => {
  let puts = 0;
  onPath('/properties/', () => {
    puts += 1;
    return jsonResponse(429, {});
  }, { method: 'PUT' });

  const result = await writeMetadata('TEST-1', META);

  assert.equal(result.ok, false);
  assert.equal(puts, 1);
});

test('other failures stay INTERNAL', async () => {
  onPath('/properties/', () => jsonResponse(500, {}), { method: 'PUT' });

  const result = await writeMetadata('TEST-1', META);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INTERNAL');
});

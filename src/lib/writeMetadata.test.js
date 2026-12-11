import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../scripts/test-support/stubs/forge-api.mjs';
import { writeMetadata } from './metadata.js';
import { MAX_URL_CHARS } from '../shared/urlNormalize.js';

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

/**
 * D102: `normalizeMetadata()` refuses a pin URL over the shared ceiling rather
 * than slicing it, and `writeMetadata` applies that normalisation before the
 * PUT — so an oversize URL never reaches the issue property.
 */
const URL_CEILING = 2048;
const URL_PREFIX = 'https://example.com/';
const AT_CEILING_URL = `${URL_PREFIX}${'p'.repeat(URL_CEILING - URL_PREFIX.length)}`;
const OVER_CEILING_URL = `${AT_CEILING_URL}p`;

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

test('a pin url of exactly 2,048 characters is written whole', async () => {
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });
  assert.equal(AT_CEILING_URL.length, URL_CEILING);
  assert.equal(MAX_URL_CHARS, URL_CEILING);

  const result = await writeMetadata('TEST-1', { ...META, pin: { ...META.pin, url: AT_CEILING_URL } });

  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(result.data.pin.url, AT_CEILING_URL);
  const puts = apiCalls().filter((call) => call.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.equal(JSON.parse(puts[0].options.body).pin.url, AT_CEILING_URL, 'the stored url is not sliced');
});

test('a pin url over 2,048 characters is refused and never written', async () => {
  // No stub for the property PUT: any request would be recorded as unmatched.
  const result = await writeMetadata('TEST-1', { ...META, pin: { ...META.pin, url: OVER_CEILING_URL } });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.equal(result.error.message, 'Invalid JiraTack metadata.');
  assert.deepEqual(apiCalls(), [], 'the property PUT is never attempted');
});

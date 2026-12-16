import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse } from '../../../scripts/test-support/stubs/forge-api.mjs';
import {
  MAX_UPLOAD_BYTES,
  TRANSPORT_MAX_UPLOAD_BYTES,
  UPLOAD_CHUNK_SIZE,
  UPLOAD_MAX_CHUNKS,
} from '../../shared/attachmentLimits.js';
import { attachmentLimits } from './attachmentLimits.js';

beforeEach(() => {
  resetApi();
  resetKvs();
});

// L-5: the product limit is a whole MiB so the form's "Up to N MB" is exact,
// and it must fit inside what the chunked transport can physically carry.
const ONE_MIB = 1024 * 1024;

test('MAX_UPLOAD_BYTES is 10 MiB and fits the transport ceiling (L-5)', () => {
  assert.equal(MAX_UPLOAD_BYTES, 10 * ONE_MIB);
  assert.ok(MAX_UPLOAD_BYTES <= TRANSPORT_MAX_UPLOAD_BYTES);
  assert.equal(Math.round(MAX_UPLOAD_BYTES / ONE_MIB), 10, 'the rendered MB copy is exactly 10');
  assert.equal(
    TRANSPORT_MAX_UPLOAD_BYTES,
    Math.floor((UPLOAD_CHUNK_SIZE * UPLOAD_MAX_CHUNKS * 3) / 4),
    'the transport ceiling is still the base64-adjusted chunk capacity',
  );
});

test('attachmentLimits clamps a Jira limit larger than the transport ceiling (L-5)', async () => {
  onPath('/rest/api/3/attachment/meta', () => jsonResponse(200, {
    enabled: true,
    uploadLimit: MAX_UPLOAD_BYTES * 4,
  }));

  const result = await attachmentLimits();

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.enabled, true);
  assert.equal(result.data.uploadLimit, MAX_UPLOAD_BYTES);
});

test('attachmentLimits passes a smaller Jira limit through unchanged (L-5)', async () => {
  const smaller = 5 * 1024 * 1024;
  assert.ok(smaller < MAX_UPLOAD_BYTES, 'fixture limit is below the clamp');
  onPath('/rest/api/3/attachment/meta', () => jsonResponse(200, {
    enabled: true,
    uploadLimit: smaller,
  }));

  const result = await attachmentLimits();

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.uploadLimit, smaller);
});

test('attachmentLimits falls back to our ceiling when Jira reports no limit (RC-5)', async () => {
  onPath('/rest/api/3/attachment/meta', () => jsonResponse(200, {
    enabled: true,
    uploadLimit: 0,
  }));

  const result = await attachmentLimits();

  assert.equal(result.ok, true, JSON.stringify(result));
  // A missing Jira limit must not leave the form unguarded.
  assert.equal(result.data.uploadLimit, MAX_UPLOAD_BYTES);
});

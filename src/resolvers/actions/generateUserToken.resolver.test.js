import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readKvs,
  resetKvs,
  seedKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  jsonResponse,
  onPath,
  resetApi,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { handler } from '../index.js';
import { ADMIN_CONTEXT } from '../../../scripts/test-support/fixtures.mjs';

/**
 * RB-3: `resolvers/index.js` dropped `req.payload` when calling
 * `generateUserToken`, so the dashboard's selected canvas keys were ignored
 * and every token was minted for all canvases. The resolver must pass the
 * payload through.
 */

beforeEach(() => {
  resetKvs();
  resetApi();
  onPath('/rest/api/3/project/search', () => jsonResponse(200, { values: [{ key: 'TEST' }] }));
});

test('RB-3: generateUserToken dispatch passes the payload canvas selection', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Selected canvas', seedKey: 'TEST-90' });

  const result = await handler({
    call: {
      functionKey: 'generateUserToken',
      payload: { permittedCanvasKeys: [record.key] },
    },
    context: ADMIN_CONTEXT,
  }, {});

  assert.equal(result.ok, true, JSON.stringify(result));
  const tokenRecord = readKvs(`userTokens:${result.data.token}`);
  assert.ok(tokenRecord, 'the token record was stored');
  assert.deepEqual(
    JSON.parse(tokenRecord.permittedCanvasKeysJson),
    [record.key],
    'the selected canvas key was honoured, not dropped as "all"',
  );
});

test('RB-3: generateUserToken without a payload selection still means all canvases', async () => {
  await ensureCanvasRecord({ name: 'One', seedKey: 'TEST-91' });

  const result = await handler({
    call: { functionKey: 'generateUserToken', payload: {} },
    context: ADMIN_CONTEXT,
  }, {});

  assert.equal(result.ok, true, JSON.stringify(result));
  const tokenRecord = readKvs(`userTokens:${result.data.token}`);
  assert.equal(tokenRecord.permittedCanvasKeysJson, JSON.stringify('all'));
});

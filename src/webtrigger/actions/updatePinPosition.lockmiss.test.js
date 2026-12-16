import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  apiCalls,
  jsonResponse,
  onPath,
  resetApi,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import {
  readKvs,
  resetKvs,
  seedKvs,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { updatePinPosition } from './updatePinPosition.js';
import { CREATE_CLAIMS, jiraIssue, pinMetadata, searchPage } from '../../../scripts/test-support/fixtures.mjs';

/**
 * M-10 / D106: a move that cannot take `pinMeta:<issue key>` must refuse
 * (`RATE_LIMITED`) rather than write from a value someone else is changing.
 * `withLock`'s default bound is 3 s, so one test covers the whole refusal.
 */

const METADATA = pinMetadata({
  canvas: 'Shopify + Example.com',
  canvasId: 'c-abcdef12',
  url: 'https://shopify.example/page',
  position: '10,20',
  selector: '#old',
});

const LOCK_KEY = 'pinMeta:TEST-1';
// A live lease record, not a bare string: strings are stale by definition now (W2).
const FOREIGN = { token: 'foreign-token', expiresAt: Date.now() + 60_000 };

beforeEach(() => {
  resetKvs();
  resetApi();
  onPath('/rest/api/3/issue/TEST-1?fields=', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { project: { key: 'TEST' }, labels: ['jiratack'] },
  }), { method: 'GET' });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({ key: 'TEST-1', metadata: METADATA, statusCategory: 'new' }),
  ])), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });
  seedKvs({ [LOCK_KEY]: FOREIGN });
});

test('a move that cannot take the pin lock refuses without writing', async () => {
  const result = await updatePinPosition(
    { issueKey: 'TEST-1', pinPosition: '30,40', selector: '#new' },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.message, 'Another change to this pin is in progress. Try again.');

  const writes = apiCalls().filter(
    (call) => call.method === 'PUT' && call.path.includes('/properties/'),
  );
  assert.deepEqual(writes, [], 'the property was not written');
  assert.deepEqual(readKvs(LOCK_KEY), FOREIGN, 'the holder still owns the lock');
});

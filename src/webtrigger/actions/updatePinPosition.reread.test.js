import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  apiCalls,
  jsonResponse,
  onPath,
  resetApi,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { resetKvs, seedKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { updatePinPosition } from './updatePinPosition.js';
import {
  CREATE_CLAIMS,
  jiraIssue,
  pinMetadata,
  searchPage,
} from '../../../scripts/test-support/fixtures.mjs';

/**
 * M-10 / D106: inside `pinMeta:<issue key>` the move re-reads the property and
 * patches *that* copy.
 *
 * The re-read can fail. Falling back to the pre-lock snapshot when it did
 * re-wrote the value the lock exists to protect from — the exact lost update —
 * so a failed re-read must refuse instead. `readMetadataBySearch` reports it as
 * `lookupFailed` (HTTP failure) or as no metadata; both are covered here, plus
 * the success case proving the patch is built on the fresh copy.
 *
 * `loadJiraTackIssue` reads the property once before the lock, so the stub
 * answers the first search from the fixture and the second with the failure.
 * That is the real sequence: context read, then the locked re-read.
 */

const METADATA = pinMetadata({
  canvas: 'Shopify + Example.com',
  canvasId: 'c-abcdef12',
  url: 'https://shopify.example/page',
  position: '10,20',
  selector: '#old',
});

const CAPTURE = { viewport: { width: 1280, height: 720, devicePixelRatio: 1 } };

let searchCalls = 0;

/** The context read (call 1) succeeds; later re-reads answer however `next` says. */
function issueWithReread(next) {
  onPath('/rest/api/3/issue/TEST-1?fields=', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { project: { key: 'TEST' }, labels: ['jiratack'] },
  }), { method: 'GET' });

  onPath('/rest/api/3/search/jql', () => {
    searchCalls += 1;
    if (searchCalls === 1) {
      return jsonResponse(200, searchPage([
        jiraIssue({ key: 'TEST-1', metadata: METADATA, statusCategory: 'new' }),
      ]));
    }
    return next();
  }, { method: 'POST' });
}

/** Every property write is recorded, so "nothing was written" is observable. */
function recordPropertyWrites() {
  const writes = [];
  onPath('/properties/', (call) => {
    writes.push(call.body);
    return jsonResponse(200, {});
  }, { method: 'PUT' });
  return writes;
}

beforeEach(() => {
  resetKvs();
  resetApi();
  searchCalls = 0;
});

test('a failed re-read refuses with INTERNAL and writes nothing', async () => {
  issueWithReread(() => jsonResponse(500, { errorMessages: ['search exploded'] }));
  const writes = recordPropertyWrites();

  const result = await updatePinPosition(
    { issueKey: 'TEST-1', pinPosition: '30,40', selector: '#new' },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false, `the move must refuse: ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'INTERNAL');
  assert.equal(result.error.message, 'This pin could not be re-read. Try again.');

  assert.equal(searchCalls, 2, 'the locked re-read was attempted');
  assert.deepEqual(writes, [], 'the pre-lock snapshot was not written back');

  const propertyPuts = apiCalls().filter(
    (call) => call.method === 'PUT' && call.path.includes('/properties/'),
  );
  assert.deepEqual(propertyPuts, [], 'no issue property was written at all');
});

test('a re-read that throws refuses with INTERNAL and writes nothing', async () => {
  issueWithReread(() => { throw new Error('network down'); });
  const writes = recordPropertyWrites();

  const result = await updatePinPosition(
    { issueKey: 'TEST-1', pinPosition: '30,40', selector: '#new' },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false, `the move must refuse: ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'INTERNAL');
  assert.equal(result.error.message, 'This pin could not be re-read. Try again.');
  assert.deepEqual(writes, [], 'the pre-lock snapshot was not written back');
});

test('a move that cannot take the pin lock refuses with RATE_LIMITED and no retryAfterSec', async () => {
  // CONTRACTS §3.5b: the lock miss is RATE_LIMITED without `details`, because
  // there is no Retry-After header to read — the wait is the lock's own bound.
  issueWithReread(() => jsonResponse(200, searchPage([
    jiraIssue({ key: 'TEST-1', metadata: METADATA, statusCategory: 'new' }),
  ])));
  const writes = recordPropertyWrites();
  seedKvs({ 'pinMeta:TEST-1': { token: 'foreign-token', expiresAt: Date.now() + 60_000 } });

  const result = await updatePinPosition(
    { issueKey: 'TEST-1', pinPosition: '30,40', selector: '#new' },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false, `the move must refuse: ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.message, 'Another change to this pin is in progress. Try again.');
  assert.equal(result.error.details, null, 'no retryAfterSec on a lock miss');
  assert.deepEqual(writes, [], 'nothing was written');
  assert.equal(searchCalls, 1, 'the re-read never ran; the lock was not held');
});

test('a successful re-read patches the fresh copy, not the pre-lock snapshot', async () => {
  // Another move landed between the context read and the lock: it set a capture
  // context and counted one screenshot. This move supplies neither, so a patch
  // built from the pre-lock snapshot would drop both.
  const fresh = {
    ...structuredClone(METADATA),
    capture: CAPTURE,
    screenshotVersion: 1,
  };
  issueWithReread(() => jsonResponse(200, searchPage([
    jiraIssue({ key: 'TEST-1', metadata: fresh, statusCategory: 'new' }),
  ])));
  const writes = recordPropertyWrites();

  const result = await updatePinPosition(
    { issueKey: 'TEST-1', pinPosition: '30,40', selector: '#new' },
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true, `the move should succeed: ${JSON.stringify(result)}`);
  assert.equal(writes.length, 1);
  const written = writes[0];

  assert.equal(written.pin.position, '30,40', 'the new position was written');
  assert.equal(written.pin.selector, '#new');
  assert.deepEqual(written.capture, CAPTURE, 'the other move\'s capture context survived');
  assert.equal(written.screenshotVersion, 1, 'the other move\'s screenshot count survived');
  assert.equal(written.pin.canvasId, 'c-abcdef12', 'the canvas identity survived');
});

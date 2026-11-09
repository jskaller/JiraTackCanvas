import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord, readCanvasRecord } from '../../lib/canvasRegistry.js';
import { qaGetIgnore, qaSetIgnore } from './qaIgnore.js';

const CANVAS = 'Fixture canvas';

function reviewer(extra = {}) {
  return {
    sub: 'acc-reviewer-1',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: '*',
    isAdmin: false,
    ...extra,
  };
}

beforeEach(async () => {
  resetKvs();
  resetApi();
  await ensureCanvasRecord({ name: CANVAS });
});

test('a canvas starts with no ignored terms', async () => {
  const result = await qaGetIgnore({ canvasId: CANVAS }, reviewer());
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.terms, []);
});

test('a term is added once and stored on the canvas record', async () => {
  const first = await qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack' }, reviewer());
  assert.equal(first.ok, true);
  assert.equal(first.data.changed, true);
  assert.deepEqual(first.data.terms.map((entry) => entry.term), ['JiraTack']);

  const record = await readCanvasRecord((await ensureCanvasRecord({ name: CANVAS })).record.key);
  assert.deepEqual(record.qaIgnore.map((entry) => entry.term), ['JiraTack']);
  assert.equal(record.qaIgnore[0].by, 'acc-reviewer-1');
});

test('adding the same term twice does not duplicate it', async () => {
  await qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack' }, reviewer());
  const second = await qaSetIgnore({ canvasId: CANVAS, term: 'jiratack' }, reviewer());
  assert.equal(second.ok, true);
  assert.equal(second.data.changed, false);
  assert.deepEqual(second.data.terms.map((entry) => entry.term), ['JiraTack']);
});

test('a term can be removed, and removing an absent term is a no-op', async () => {
  await qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack' }, reviewer());
  const removed = await qaSetIgnore({ canvasId: CANVAS, term: 'JIRATACK', action: 'remove' }, reviewer());
  assert.equal(removed.ok, true);
  assert.equal(removed.data.changed, true);
  assert.deepEqual(removed.data.terms, []);

  const again = await qaSetIgnore({ canvasId: CANVAS, term: 'JiraTack', action: 'remove' }, reviewer());
  assert.equal(again.ok, true);
  assert.equal(again.data.changed, false);
});

test('guests and installations without the pack are refused', async () => {
  const guest = await qaSetIgnore({ canvasId: CANVAS, term: 'x' }, reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');

  const gated = await qaGetIgnore({ canvasId: CANVAS }, reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');
});

test('a missing canvas or term is a bad request', async () => {
  assert.equal((await qaGetIgnore({}, reviewer())).error.code, 'BAD_REQUEST');
  assert.equal((await qaSetIgnore({ canvasId: CANVAS, term: '  ' }, reviewer())).error.code, 'BAD_REQUEST');
});

test('an unknown canvas is not found', async () => {
  const result = await qaGetIgnore({ canvasId: 'No such canvas' }, reviewer());
  assert.equal(result.error.code, 'NOT_FOUND');
});

test('a very long term is clipped rather than rejected', async () => {
  const result = await qaSetIgnore({ canvasId: CANVAS, term: 'x'.repeat(200) }, reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.terms[0].term.length, 80);
});

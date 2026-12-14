import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { qaWordPacks } from './qaWordPacks.js';

function reviewer(extra = {}) {
  return {
    sub: 'acc-qa',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['ET'],
    ...extra,
  };
}

beforeEach(() => {
  resetKvs();
});

test('the catalogue says which packs this canvas has enabled', async () => {
  const empty = await qaWordPacks({ op: 'list', canvasId: 'Canvas A' }, reviewer());
  assert.equal(empty.ok, true);
  assert.equal(empty.data.packs.every((pack) => pack.enabled === false), true);

  await qaWordPacks({ op: 'set', canvasId: 'Canvas A', packs: ['medical'] }, reviewer());

  const onCanvas = await qaWordPacks({ op: 'list', canvasId: 'Canvas A' }, reviewer());
  assert.deepEqual(
    onCanvas.data.packs.filter((pack) => pack.enabled).map((pack) => pack.id),
    ['medical'],
  );

  const other = await qaWordPacks({ op: 'list', canvasId: 'Canvas B' }, reviewer());
  assert.equal(other.data.packs.some((pack) => pack.enabled), false);
});

test('a pack serves its words and a version', async () => {
  const result = await qaWordPacks({ op: 'words', id: 'medical' }, reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.id, 'medical');
  assert.ok(result.data.version >= 1);
  assert.ok(result.data.words.includes('paclitaxel'));
});

test('an unknown pack is not found, and setting one requires a canvas', async () => {
  const missing = await qaWordPacks({ op: 'words', id: 'nope' }, reviewer());
  assert.equal(missing.error.code, 'NOT_FOUND');

  const noCanvas = await qaWordPacks({ op: 'set', packs: ['medical'] }, reviewer());
  assert.equal(noCanvas.error.code, 'BAD_REQUEST');
});

test('ids that do not exist are dropped rather than stored', async () => {
  const result = await qaWordPacks({ op: 'set', canvasId: 'Canvas A', packs: ['medical', 'bogus'] }, reviewer());
  assert.deepEqual(result.data.packs, ['medical']);
});

test('the pack gate and the guest exclusion apply', async () => {
  const gated = await qaWordPacks({ op: 'list' }, reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');

  const guest = await qaWordPacks({ op: 'list' }, reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
});

// D114 (L-8): installation-level QA reads are not canvas-scoped by design. The
// pack catalogue is installation-wide, so list without a canvasId succeeds for
// any permitted seat holder. A read that names a canvas is access-checked; a
// claim that cannot reach that canvas is refused. This is intentional (D114),
// not an oversight.
test('D114 characterisation: a pack list without a canvas succeeds; an inaccessible canvas is refused (L-8)', async () => {
  const withoutCanvas = await qaWordPacks({ op: 'list' }, reviewer());

  assert.equal(withoutCanvas.ok, true, JSON.stringify(withoutCanvas));
  assert.ok(Array.isArray(withoutCanvas.data.packs));
  assert.ok(withoutCanvas.data.packs.length > 0);

  const refused = await qaWordPacks(
    { op: 'list', canvasId: 'KAN-9' },
    reviewer({ scope: 'guest_create', permittedCanvasKeys: ['KAN-1'] }),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'INSUFFICIENT_SCOPE');
});

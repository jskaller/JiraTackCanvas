import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { qaDictionary } from './qaDictionary.js';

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

test('the dictionary is read, extended and pruned', async () => {
  const empty = await qaDictionary({ op: 'get' }, reviewer());
  assert.deepEqual(empty.data.words, []);

  const added = await qaDictionary({ op: 'add', word: 'Montefiore' }, reviewer());
  assert.deepEqual(added.data.words.map((entry) => entry.word), ['montefiore']);
  assert.equal(added.data.words[0].addedBy, 'acc-qa');

  const again = await qaDictionary({ op: 'add', word: 'montefiore' }, reviewer({ sub: 'acc-other' }));
  assert.equal(again.data.words.length, 1);
  assert.equal(again.data.words[0].addedBy, 'acc-qa');

  // Removing is admin-only: it changes what every reviewer sees (D88).
  const blocked = await qaDictionary({ op: 'remove', word: 'Montefiore' }, reviewer());
  assert.equal(blocked.error.code, 'INSUFFICIENT_SCOPE');

  const removed = await qaDictionary({ op: 'remove', word: 'Montefiore' }, reviewer({ isAdmin: true }));
  assert.deepEqual(removed.data.words, []);
});

test('a canvas can turn Custom Terms off without changing the words', async () => {
  await qaDictionary({ op: 'add', word: 'Montefiore' }, reviewer());

  const on = await qaDictionary({ op: 'get', canvasId: 'Canvas A' }, reviewer());
  assert.equal(on.data.enabled, true);
  assert.equal(on.data.words.length, 1);

  const off = await qaDictionary({ op: 'setEnabled', canvasId: 'Canvas A', enabled: false }, reviewer());
  assert.equal(off.data.enabled, false);

  const after = await qaDictionary({ op: 'get', canvasId: 'Canvas A' }, reviewer());
  assert.equal(after.data.enabled, false);
  // The words are installation-wide; only the switch is per canvas.
  assert.equal(after.data.words.length, 1);

  const other = await qaDictionary({ op: 'get', canvasId: 'Canvas B' }, reviewer());
  assert.equal(other.data.enabled, true);
});

test('a CSV import reports what it did', async () => {
  const result = await qaDictionary({
    op: 'import',
    csv: 'word,definition\nMontefiore,Health system\nTaxol,Drug\n"two words",Phrase\n',
  }, reviewer({ isAdmin: true }));

  assert.equal(result.ok, true);
  assert.equal(result.data.added, 2);
  assert.deepEqual(result.data.rejected.map((row) => row.reason), ['Multi-word terms are not checked']);
  assert.deepEqual(result.data.words.map((entry) => entry.word), ['montefiore', 'taxol']);
});

test('changing the switch needs a canvas', async () => {
  const missing = await qaDictionary({ op: 'setEnabled', enabled: false }, reviewer());
  assert.equal(missing.error.code, 'BAD_REQUEST');

  const guest = await qaDictionary(
    { op: 'setEnabled', canvasId: 'Canvas A', enabled: false },
    reviewer({ scope: 'guest_create' }),
  );
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
});

test('the pack gate and the guest exclusion apply to the dictionary', async () => {
  const gated = await qaDictionary({ op: 'get' }, reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');

  const guest = await qaDictionary({ op: 'get' }, reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
});

test('adding nothing is a bad request, not an empty word', async () => {
  const result = await qaDictionary({ op: 'add', word: '   ' }, reviewer());
  assert.equal(result.error.code, 'BAD_REQUEST');
});

// D114 (L-8): installation-level QA reads are not canvas-scoped by design. The
// Custom Terms list is installation-wide, so a get without a canvasId succeeds
// for any permitted seat holder. A read that names a canvas is access-checked;
// a claim that cannot reach that canvas is refused. This is intentional (D114),
// not an oversight.
test('D114 characterisation: a dictionary read without a canvas succeeds; an inaccessible canvas is refused (L-8)', async () => {
  const withoutCanvas = await qaDictionary({ op: 'get' }, reviewer());

  assert.equal(withoutCanvas.ok, true, JSON.stringify(withoutCanvas));
  assert.equal(withoutCanvas.data.enabled, true);
  assert.deepEqual(withoutCanvas.data.words, []);

  const refused = await qaDictionary(
    { op: 'get', canvasId: 'KAN-9' },
    reviewer({ scope: 'guest_create', permittedCanvasKeys: ['KAN-1'] }),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'INSUFFICIENT_SCOPE');
});

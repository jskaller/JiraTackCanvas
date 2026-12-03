import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  addCanvasFolder,
  mergeFolderNames,
  normaliseFolderName,
  readCanvasFolders,
  removeCanvasFolder,
} from './canvasFolders.js';

test('a folder name is trimmed and bounded', () => {
  assert.equal(normaliseFolderName('  Client   A  '), 'Client A');
  assert.equal(normaliseFolderName('x'.repeat(80)).length, 60);
  assert.equal(normaliseFolderName(null), '');
});

test('a folder can exist before any canvas, and collapse again', async () => {
  resetKvs();
  assert.deepEqual(await readCanvasFolders(), []);

  const added = await addCanvasFolder('Client A', { by: 'acc-1' });
  assert.deepEqual(added.folders, ['Client A']);
  assert.deepEqual(await readCanvasFolders(), ['Client A']);

  // The same name in another case is already there, not a second folder.
  const again = await addCanvasFolder('client a');
  assert.equal(again.added, null);
  assert.deepEqual(again.folders, ['Client A']);

  const removed = await removeCanvasFolder('Client A');
  assert.deepEqual(removed.folders, []);
  assert.deepEqual(await readCanvasFolders(), []);
});

test('registry names and canvas labels merge without duplicates', () => {
  assert.deepEqual(
    mergeFolderNames([['Design', 'QA'], ['design', 'Client A']]),
    ['Client A', 'Design', 'QA'],
  );
});

test('an empty name is refused', async () => {
  resetKvs();
  const result = await addCanvasFolder('   ');
  assert.match(String(result.error), /required/);
});

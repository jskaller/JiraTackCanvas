import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord, readCanvasRecord } from '../../lib/canvasRegistry.js';
import { readCanvasFolders } from '../../lib/canvasFolders.js';
import { ADMIN_CONTEXT, USER_CONTEXT } from '../../../scripts/test-support/fixtures.mjs';
import {
  assignCanvasFolder,
  createCanvasFolder,
  deleteCanvasFolder,
} from './admin.js';

beforeEach(async () => {
  resetKvs();
  resetApi();
});

async function seedCanvas(name = 'Montefiore review') {
  const { record } = await ensureCanvasRecord({ name });
  return record;
}

test('a folder can be created empty and deleted', async () => {
  const created = await createCanvasFolder(ADMIN_CONTEXT, { name: 'Client A' });
  assert.equal(created.ok, true);
  assert.deepEqual(created.data.folders, ['Client A']);
  assert.deepEqual(await readCanvasFolders(), ['Client A']);

  const removed = await deleteCanvasFolder(ADMIN_CONTEXT, { name: 'Client A' });
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.data.folders, []);
});

test('only an admin can create or delete a folder', async () => {
  const created = await createCanvasFolder(USER_CONTEXT, { name: 'Client A' });
  assert.equal(created.error.code, 'INSUFFICIENT_SCOPE');

  const removed = await deleteCanvasFolder(USER_CONTEXT, { name: 'Client A' });
  assert.equal(removed.error.code, 'INSUFFICIENT_SCOPE');
});

test('moving a canvas registers the folder, and deleting the folder detaches it', async () => {
  const canvas = await seedCanvas();

  const moved = await assignCanvasFolder(ADMIN_CONTEXT, { canvasKey: canvas.key, folder: 'Design' });
  assert.equal(moved.ok, true);
  assert.deepEqual(await readCanvasFolders(), ['Design']);

  // Deleting a folder never refuses: a record the list cannot show (no
  // tickets, archived) must not block a folder that reads "0".
  const removed = await deleteCanvasFolder(ADMIN_CONTEXT, { name: 'Design' });
  assert.equal(removed.ok, true);
  assert.equal(removed.data.detached, 1);
  assert.deepEqual(await readCanvasFolders(), []);
  assert.equal((await readCanvasRecord(canvas.key)).folder, null);
});

test('a canvas can be moved into a folder that already exists', async () => {
  await createCanvasFolder(ADMIN_CONTEXT, { name: 'Client A' });
  const canvas = await seedCanvas('Client A review');

  const moved = await assignCanvasFolder(ADMIN_CONTEXT, { canvasKey: canvas.key, folder: 'Client A' });
  assert.equal(moved.ok, true);
  assert.equal(moved.data.folder, 'Client A');
  assert.deepEqual(await readCanvasFolders(), ['Client A']);
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord, readCanvasRecord, setCanvasArchived } from '../../lib/canvasRegistry.js';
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

test('an empty live folder can be deleted; a live canvas blocks it; an archived one does not', async () => {
  const canvas = await seedCanvas();

  const moved = await assignCanvasFolder(ADMIN_CONTEXT, { canvasKey: canvas.key, folder: 'Design' });
  assert.equal(moved.ok, true);
  assert.deepEqual(await readCanvasFolders(), ['Design']);

  const blocked = await deleteCanvasFolder(ADMIN_CONTEXT, { name: 'Design' });
  assert.equal(blocked.error.code, 'BAD_REQUEST');
  assert.match(String(blocked.error.message), /still in this folder/);

  // Archiving is the other way to empty the live folder: the canvas leaves
  // the live list, and the folder can go.
  await setCanvasArchived(canvas.key, true);
  const removed = await deleteCanvasFolder(ADMIN_CONTEXT, { name: 'Design' });
  assert.equal(removed.ok, true);
  assert.deepEqual(await readCanvasFolders(), []);

  // Archived canvases are dealt with separately: deleting the live folder does
  // not touch their label, so the archived view keeps its grouping.
  const archived = await readCanvasRecord(canvas.key);
  assert.equal(archived.archived, true);
  assert.equal(archived.folder, 'Design');
});

test('a canvas can be moved into a folder that already exists', async () => {
  await createCanvasFolder(ADMIN_CONTEXT, { name: 'Client A' });
  const canvas = await seedCanvas('Client A review');

  const moved = await assignCanvasFolder(ADMIN_CONTEXT, { canvasKey: canvas.key, folder: 'Client A' });
  assert.equal(moved.ok, true);
  assert.equal(moved.data.folder, 'Client A');
  assert.deepEqual(await readCanvasFolders(), ['Client A']);
});

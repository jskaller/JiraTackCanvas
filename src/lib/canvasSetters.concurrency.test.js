import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvs, readKvs, resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  ensureCanvasRecord,
  findCanvasKeyByLabel,
  readCanvasRecord,
  renameCanvasRecord,
  setCanvasFolder,
  setCanvasIgnoreList,
  setCanvasStyleGuideId,
  setCanvasThumbnail,
} from './canvasRegistry.js';

/**
 * M-10 / D106: every canvas setter used to read the whole record, change one
 * field and write the whole record back. Two setters touching different fields
 * of the same canvas lost one. They now serialise on `canvasRecord:<key>` and
 * re-read inside it.
 */

const THUMBNAIL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQ==';

let CANVAS = null;

beforeEach(async () => {
  resetKvs();
  const { record } = await ensureCanvasRecord({ name: 'Fixture canvas' });
  CANVAS = record.key;
});

test('a folder write and a preview write started together both survive', async () => {
  await Promise.all([
    setCanvasFolder(CANVAS, 'QA'),
    setCanvasThumbnail(CANVAS, THUMBNAIL),
  ]);

  const record = await readCanvasRecord(CANVAS);
  assert.equal(record.folder, 'QA', 'the folder was not lost to the thumbnail write');
  assert.equal(record.thumbnail, THUMBNAIL, 'the thumbnail was not lost to the folder write');
  assert.equal(record.thumbnailVersion, 2);
  assert.ok(record.thumbnailAt);
});

test('a folder write and a style-guide write started together both survive', async () => {
  await Promise.all([
    setCanvasFolder(CANVAS, 'Brand'),
    setCanvasStyleGuideId(CANVAS, 'sg-123'),
  ]);

  const record = await readCanvasRecord(CANVAS);
  assert.equal(record.folder, 'Brand');
  assert.equal(record.styleGuideId, 'sg-123');
});

test('an ignore-list write and a folder write started together both survive', async () => {
  await Promise.all([
    setCanvasIgnoreList(CANVAS, ['JiraTack']),
    setCanvasFolder(CANVAS, 'QA'),
  ]);

  const record = await readCanvasRecord(CANVAS);
  assert.equal(record.folder, 'QA');
  assert.deepEqual(record.qaIgnore.map((entry) => entry.term), ['JiraTack']);
});

test('the thumbnail write and the folder write each leave one field untouched', async () => {
  // Same race over a longer record: the two writes must not be built from the
  // same pre-race snapshot.
  await setCanvasStyleGuideId(CANVAS, 'sg-abc');
  await Promise.all([
    setCanvasThumbnail(CANVAS, THUMBNAIL),
    setCanvasFolder(CANVAS, 'Sprint 4'),
  ]);

  const stored = readKvs(`canvas:${CANVAS}`);
  assert.equal(stored.styleGuideId, 'sg-abc');
  assert.equal(stored.thumbnail, THUMBNAIL);
  assert.equal(stored.folder, 'Sprint 4');
});

test('two canvases renaming to one label: one wins, the other is refused', async () => {
  // The clash scan looks at *other* records, so locking the record being renamed
  // cannot order it. Without the label lock (`canvasName:<label>`) both scans
  // see the old registry and both renames succeed, leaving two live canvases
  // with one label.
  const { record: alpha } = await ensureCanvasRecord({ name: 'Alpha' });
  const { record: beta } = await ensureCanvasRecord({ name: 'Beta' });

  const [first, second] = await Promise.all([
    renameCanvasRecord(alpha.key, 'Shared label'),
    renameCanvasRecord(beta.key, 'Shared label'),
  ]);

  const outcomes = [first, second];
  const winners = outcomes.filter((outcome) => outcome.ok);
  const losers = outcomes.filter((outcome) => !outcome.ok);

  assert.equal(winners.length, 1, `exactly one rename must win: ${JSON.stringify(outcomes)}`);
  assert.equal(losers.length, 1);
  assert.ok(
    ['NAME_TAKEN', 'BUSY'].includes(losers[0].reason),
    `the refusal must be NAME_TAKEN (or BUSY if the wait expired): ${JSON.stringify(losers[0])}`,
  );

  const winner = winners[0].record;
  const loserKey = winner.key === alpha.key ? beta.key : alpha.key;
  const loserOldName = loserKey === alpha.key ? 'Alpha' : 'Beta';

  assert.equal(winner.name, 'Shared label');
  assert.equal((await readCanvasRecord(winner.key)).name, 'Shared label');
  assert.equal((await readCanvasRecord(loserKey)).name, loserOldName, 'the loser keeps its old name');
  assert.equal(
    await findCanvasKeyByLabel('Shared label'),
    winner.key,
    'exactly one live canvas carries the label',
  );

  // Exactly one record carries the label; the other still carries its own.
  const records = await Promise.all([
    readCanvasRecord(alpha.key),
    readCanvasRecord(beta.key),
  ]);
  assert.equal(records.filter((record) => record.name === 'Shared label').length, 1);
});

// D106/RA-8: the outer label lock is held across a full registry scan, so its
// lease is 30 s; the inner record lock keeps the default.
test('RD-2/RA-8: rename holds the label lock with a 30 s lease', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Lease canvas' });
  const realSet = kvs.set;
  const leases = {};
  kvs.set = async (key, value, options) => {
    if (typeof key === 'string' && (key.startsWith('canvasName:') || key.startsWith('canvasRecord:'))) {
      leases[key.split(':')[0]] = options && options.ttl;
    }
    return realSet(key, value, options);
  };
  try {
    const outcome = await renameCanvasRecord(record.key, 'Lease canvas v2');
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
  } finally {
    kvs.set = realSet;
  }
  assert.deepEqual(leases.canvasName, { value: 30, unit: 'SECONDS' }, 'label lock lease is 30 s');
  assert.deepEqual(leases.canvasRecord, { value: 10, unit: 'SECONDS' }, 'record lock keeps the 10 s default');
});

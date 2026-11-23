import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  runWithUsage,
  usageSnapshot,
  valueBytes,
  hashId,
  jiraEstimate,
  recordKvsRead,
  recordKvsWrite,
  recordKvsQuery,
  setUsageContext,
  logUsage,
} from './usage.js';

test('empty reads bill the 1KB minimum', () => {
  assert.equal(valueBytes(null), 1024);
  assert.equal(valueBytes(undefined), 1024);
});

test('values bill their serialised size', () => {
  assert.equal(valueBytes('hello'), 5);
  assert.equal(valueBytes({ a: 1 }), Buffer.byteLength(JSON.stringify({ a: 1 })));
});

test('hashes are stable and hide the raw id', () => {
  assert.equal(hashId('canvas-1'), hashId('canvas-1'));
  assert.notEqual(hashId('canvas-1'), hashId('canvas-2'));
  assert.ok(!hashId('canvas-1').includes('canvas-1'));
  assert.equal(hashId(''), '');
});

test('unknown actions estimate one point', () => {
  assert.equal(jiraEstimate('createIssue'), 3);
  assert.equal(jiraEstimate('getPinsForCanvasAndUrl'), 101);
  assert.equal(jiraEstimate('something-new'), 1);
});

test('records outside a context are no-ops', () => {
  recordKvsRead(5000);
  recordKvsWrite(5000);
  recordKvsQuery(2, 3000);
  const snap = usageSnapshot();
  assert.equal(snap.kvsReads, 0);
  assert.equal(snap.kvsWrites, 0);
  assert.equal(snap.kvsReadBytes, 0);
});

test('records inside a context accumulate per request', async () => {
  await runWithUsage(async () => {
    recordKvsRead(100);
    recordKvsWrite(200);
    recordKvsQuery(2, 300);
    setUsageContext({ claims: { installationId: 'inst-1' }, payload: { canvasId: 'c1' } });
    const snap = usageSnapshot();
    assert.equal(snap.kvsReads, 1 + 2);
    assert.equal(snap.kvsWrites, 1);
    assert.equal(snap.kvsReadBytes, 100 + 300);
    assert.equal(snap.kvsWriteBytes, 200);
    assert.equal(snap.installHash, hashId('inst-1'));
    assert.equal(snap.canvasHash, hashId('c1'));
  });
});

test('contexts do not leak between requests', async () => {
  await runWithUsage(async () => {
    recordKvsRead(999);
  });
  await runWithUsage(async () => {
    const snap = usageSnapshot();
    assert.equal(snap.kvsReads, 0);
    assert.equal(snap.kvsReadBytes, 0);
  });
});

test('logUsage never throws and emits one line', async () => {
  const lines = [];
  const orig = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await runWithUsage(async () => {
      recordKvsRead(50);
      logUsage({ action: 'getPinsForCanvasAndUrl', ok: true, durationMs: 12 });
    });
    logUsage({ action: 'x', ok: false, durationMs: 0 });
  } finally {
    console.log = orig;
  }
  assert.equal(lines.length, 2);
  assert.match(lines[0], /action=getPinsForCanvasAndUrl/);
  assert.match(lines[0], /ok=1/);
  assert.match(lines[0], /jiraEst=101/);
  assert.match(lines[1], /ok=0/);
});

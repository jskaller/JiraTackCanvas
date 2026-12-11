import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  apiCalls,
  jsonResponse,
  onPath,
  resetApi,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { beginScreenshotUpload, uploadScreenshotChunk } from './screenshotUpload.js';
import { updatePinPosition } from './updatePinPosition.js';
import { CREATE_CLAIMS, jiraIssue, pinMetadata, searchPage } from '../../../scripts/test-support/fixtures.mjs';

/**
 * M-10 / D106: a pin move read the issue property, patched its fields and wrote
 * the property back. Two moves of the same pin read the same property, so one
 * move's screenshot version (and its capture context) were lost. The patch now
 * runs under `pinMeta:<issue key>` and re-reads the property inside it.
 *
 * The stub keeps one live property value: the search handler answers with what
 * the last successful PUT wrote, so a re-read really sees the other move's
 * result. That is the platform behaviour being modelled — Jira has no
 * conditional write for issue properties.
 */

const CAPTURE = { viewport: { width: 1280, height: 720, devicePixelRatio: 1 } };

const METADATA = pinMetadata({
  canvas: 'Shopify + Example.com',
  canvasId: 'c-abcdef12',
  url: 'https://shopify.example/page',
  position: '10,20',
  selector: '#old',
});

/** One live issue whose property is whatever the last PUT wrote. */
function liveIssue() {
  let state = structuredClone(METADATA);

  onPath('/rest/api/3/issue/TEST-1?fields=', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { project: { key: 'TEST' }, labels: ['jiratack'] },
  }), { method: 'GET' });

  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({ key: 'TEST-1', metadata: structuredClone(state), statusCategory: 'new' }),
  ])), { method: 'POST' });

  onPath('/properties/', (call) => {
    state = structuredClone(call.body);
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  onPath('/attachments', () => jsonResponse(200, { id: 1 }), { method: 'POST' });

  return {
    current: () => structuredClone(state),
    writes: () => apiCalls()
      .filter((call) => call.method === 'PUT' && call.path.includes('/properties/'))
      .map((call) => call.body),
  };
}

async function startUpload() {
  const begun = await beginScreenshotUpload(
    { mimeType: 'image/png', filename: 'move.png', size: 4 },
    CREATE_CLAIMS,
  );
  await uploadScreenshotChunk({ uploadId: begun.data.uploadId, index: 0, data: 'AAAA' }, CREATE_CLAIMS);
  return begun.data.uploadId;
}

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('two concurrent moves both attach a screenshot: the version counts both', async () => {
  const live = liveIssue();
  const [firstUpload, secondUpload] = await Promise.all([startUpload(), startUpload()]);

  const [first, second] = await Promise.all([
    updatePinPosition({
      issueKey: 'TEST-1',
      pinPosition: '30,40',
      selector: '#first',
      screenshotUploadId: firstUpload,
    }, CREATE_CLAIMS),
    updatePinPosition({
      issueKey: 'TEST-1',
      pinPosition: '50,60',
      selector: '#second',
      screenshotUploadId: secondUpload,
    }, CREATE_CLAIMS),
  ]);

  assert.equal(first.ok, true, `first move failed: ${JSON.stringify(first)}`);
  assert.equal(second.ok, true, `second move failed: ${JSON.stringify(second)}`);
  assert.equal(first.data.screenshotAttached, true);
  assert.equal(second.data.screenshotAttached, true);

  const writes = live.writes();
  assert.equal(writes.length, 2, 'each move writes the property once');

  // A stale read leaves both writers patching version 0 and both writing 1.
  // The surviving property must count both attachments, which is only possible
  // if the second writer read the first writer's property.
  const current = live.current();
  assert.equal(current.screenshotVersion, 2, 'the second write was built on the first write');
  assert.equal(writes[writes.length - 1].screenshotVersion, 2, 'the last writer saw version 1');

  // Position and selector must come from the same move, never a mix of two
  // stale copies.
  assert.equal(current.pin.position, writes[writes.length - 1].pin.position);
  assert.equal(current.pin.selector, writes[writes.length - 1].pin.selector);
});

test('a move with a capture context and a move without both keep the capture', async () => {
  const live = liveIssue();

  const [capturing, plain] = await Promise.all([
    updatePinPosition({
      issueKey: 'TEST-1',
      pinPosition: '30,40',
      selector: '#capture',
      captureContext: CAPTURE,
    }, CREATE_CLAIMS),
    updatePinPosition({
      issueKey: 'TEST-1',
      pinPosition: '50,60',
      selector: '#plain',
    }, CREATE_CLAIMS),
  ]);

  assert.equal(capturing.ok, true, `capturing move failed: ${JSON.stringify(capturing)}`);
  assert.equal(plain.ok, true, `plain move failed: ${JSON.stringify(plain)}`);

  // The plain move's write must not overwrite the property with a copy that
  // never had the capture context.
  const current = live.current();
  assert.deepEqual(current.capture, CAPTURE, 'the capture context was not lost');
  assert.ok(current.pin.canvas, 'the canvas identity survived both moves');
  assert.equal(current.pin.canvasId, 'c-abcdef12');
});

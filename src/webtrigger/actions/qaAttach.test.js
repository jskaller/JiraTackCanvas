import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { apiCalls, jsonResponse, onRequest, resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { writeTicket } from '../../lib/qaTickets.js';
import { beginScreenshotUpload, uploadScreenshotChunk } from './screenshotUpload.js';
import { qaAttach } from './qaAttach.js';

const PAGE = 'https://shopify.example/checkout?utm_source=mail';

function reviewer(extra = {}) {
  return {
    sub: 'acc-qa',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['TEST'],
    isAdmin: false,
    ...extra,
  };
}

let canvasKey;
let attachmentsPosted;

beforeEach(async () => {
  resetKvs();
  resetApi();
  const canvas = await ensureCanvasRecord({ name: 'Checkout review' });
  canvasKey = canvas.record.key;
  attachmentsPosted = [];
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/attachments'),
    (request) => {
      attachmentsPosted.push(request.path);
      return jsonResponse(200, [{ id: 'att-1' }]);
    },
  );
});

async function stagedUpload(claims = reviewer()) {
  const begin = await beginScreenshotUpload({
    mimeType: 'text/plain',
    filename: 'evidence.txt',
    size: 4,
  }, claims);
  assert.equal(begin.ok, true, JSON.stringify(begin));
  const chunk = await uploadScreenshotChunk({
    uploadId: begin.data.uploadId,
    index: 0,
    data: 'AA==',
  }, claims);
  assert.equal(chunk.ok, true, JSON.stringify(chunk));
  return begin.data.uploadId;
}

function payload(extra = {}) {
  return {
    canvasId: canvasKey,
    pageUrl: PAGE,
    ticketKey: 'ET-100',
    uploadId: 'a'.repeat(32),
    ...extra,
  };
}

test('an uploaded file attaches to a recorded page ticket and the upload is consumed', async () => {
  await writeTicket(canvasKey, PAGE, { key: 'ET-100', tool: 'spelling' });
  const uploadId = await stagedUpload();

  const result = await qaAttach(payload({ uploadId }), reviewer());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.attached, true);
  assert.equal(result.data.ticketKey, 'ET-100');
  assert.equal(result.data.filename, 'evidence.txt');
  assert.equal(attachmentsPosted.length, 1);
  assert.ok(attachmentsPosted[0].includes('/rest/api/3/issue/ET-100/attachments'));
  assert.ok(apiCalls().some((call) => call.method === 'POST' && call.path.includes('/attachments')));

  const reused = await qaAttach(payload({ uploadId }), reviewer());
  assert.equal(reused.ok, false);
  assert.equal(reused.error.code, 'VALIDATION_ERROR');
});

test('only tickets recorded on this canvas and page can receive the upload', async () => {
  await writeTicket(canvasKey, 'https://shopify.example/other', { key: 'ET-200', tool: 'spelling' });
  const uploadId = await stagedUpload();
  const result = await qaAttach(payload({ uploadId }), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'NOT_FOUND');
  assert.equal(attachmentsPosted.length, 0);
});

test('a Jira attachment failure is reported without deleting the caller’s success silently', async () => {
  await writeTicket(canvasKey, PAGE, { key: 'ET-100', tool: 'spelling' });
  const uploadId = await stagedUpload();
  resetApi();
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/attachments'),
    () => jsonResponse(500, { errorMessages: ['boom'] }),
  );
  const result = await qaAttach(payload({ uploadId }), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INTERNAL');
});

test('gates and validation match the other QA actions', async () => {
  await writeTicket(canvasKey, PAGE, { key: 'ET-100', tool: 'spelling' });
  const uploadId = await stagedUpload();
  assert.equal((await qaAttach(payload({ uploadId }), reviewer({ scope: 'guest_create' }))).error.code, 'INSUFFICIENT_SCOPE');
  assert.equal((await qaAttach(payload({ uploadId }), reviewer({ qaAvailable: false }))).error.code, 'UPGRADE_REQUIRED');
  assert.equal((await qaAttach(payload({ uploadId, ticketKey: 'not a key' }), reviewer())).error.code, 'BAD_REQUEST');
  assert.equal((await qaAttach(payload({ uploadId: 'bad' }), reviewer())).error.code, 'BAD_REQUEST');
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  apiCalls,
  resetApi,
  onPath,
  jsonResponse,
  unmatchedRequests,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import {
  ensureCanvasRecord,
  readCanvasRecord,
  setCanvasThumbnail,
} from '../../lib/canvasRegistry.js';
import { createIssue } from './createIssue.js';
import { CREATE_CLAIMS, THUMBNAIL } from '../../../scripts/test-support/fixtures.mjs';

let CANVAS_KEY = null;

beforeEach(async () => {
  resetKvs();
  resetApi();
  ({ record: { key: CANVAS_KEY } } = await ensureCanvasRecord({
    name: 'Shopify + Example.com',
  }));
  onPath('/rest/api/3/issue?', () => jsonResponse(201, {
    id: '10001',
    key: 'TEST-9',
    self: 'https://stub.atlassian.net/rest/api/3/issue/10001',
  }), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });
});

function payload(extra = {}) {
  return {
    canvasId: CANVAS_KEY,
    url: 'https://shopify.example/page',
    pinPosition: '{"x":10,"y":20}',
    summary: 'Broken button',
    issueTypeId: '10001',
    projectKey: 'TEST',
    ...extra,
  };
}

function metadataWrite() {
  const call = apiCalls().find((entry) => entry.method === 'PUT' && entry.path.includes('/properties/'));
  return call ? call.body : null;
}

test('stores the canvas preview on the record at the first ticket', async () => {
  const result = await createIssue(payload({ canvasThumbnail: THUMBNAIL }), CREATE_CLAIMS);

  assert.equal(result.ok, true);
  assert.equal(result.data.key, 'TEST-9');

  const record = await readCanvasRecord(CANVAS_KEY);
  assert.equal(record.thumbnail, THUMBNAIL);
  assert.equal(record.thumbnailVersion, 2);
  assert.deepEqual(unmatchedRequests(), []);
});

test('never overwrites a preview the canvas already has', async () => {
  await setCanvasThumbnail(CANVAS_KEY, THUMBNAIL);

  const result = await createIssue(
    payload({ canvasThumbnail: 'data:image/jpeg;base64,REPLACEMENT' }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.equal((await readCanvasRecord(CANVAS_KEY)).thumbnail, THUMBNAIL);
});

test('records why no preview was stored instead of failing silently', async () => {
  const result = await createIssue(
    payload({ canvasThumbnail: null, canvasThumbnailNote: 'This page produced no screenshot.' }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  const record = await readCanvasRecord(CANVAS_KEY);
  assert.equal(record.thumbnail, undefined);
  assert.equal(record.thumbnailNote, 'This page produced no screenshot.');
});

test('rejects an oversized image and keeps the reason', async () => {
  const oversized = `data:image/jpeg;base64,${'A'.repeat(160000)}`;

  const result = await createIssue(payload({ canvasThumbnail: oversized }), CREATE_CLAIMS);

  assert.equal(result.ok, true);
  const record = await readCanvasRecord(CANVAS_KEY);
  assert.equal(record.thumbnail, undefined);
  assert.equal(record.thumbnailNote, 'The captured image was too large to store.');
});

test('the ticket metadata carries the canvas key and the label', async () => {
  const result = await createIssue(payload(), CREATE_CLAIMS);
  assert.equal(result.ok, true);

  const metadata = metadataWrite();
  assert.equal(metadata.pin.canvas, 'Shopify + Example.com');
  assert.equal(metadata.pin.canvasId, CANVAS_KEY);
  assert.equal(metadata.pin.position, '{"x":10,"y":20}');
});

test('a display name is not an identity: a name-shaped id is refused', async () => {
  const result = await createIssue(
    payload({ canvasId: 'Shopify + Example.com' }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'NOT_FOUND');
});

test('an unknown key is refused instead of creating a phantom canvas', async () => {
  const result = await createIssue(payload({ canvasId: 'c-00000000' }), CREATE_CLAIMS);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'NOT_FOUND');
  assert.equal(await readCanvasRecord('c-00000000'), null);
});

test('the ticket stores the label in pin.canvas and the key in pin.canvasId', async () => {
  const result = await createIssue(payload(), CREATE_CLAIMS);

  assert.equal(result.ok, true);
  const metadata = metadataWrite();
  assert.equal(metadata.pin.canvas, 'Shopify + Example.com');
  assert.equal(metadata.pin.canvasId, CANVAS_KEY);
});


test('an identical capture submitted again returns the existing ticket', async () => {
  const first = await createIssue(payload(), CREATE_CLAIMS);
  assert.equal(first.ok, true);
  assert.equal(first.data.key, 'TEST-9');
  assert.equal(first.data.deduplicated, undefined);

  const second = await createIssue(payload(), CREATE_CLAIMS);
  assert.equal(second.ok, true);
  assert.equal(second.data.key, 'TEST-9');
  assert.equal(second.data.deduplicated, true);

  const creates = apiCalls().filter((entry) => entry.method === 'POST'
    && entry.path.startsWith('/rest/api/3/issue?'));
  assert.equal(creates.length, 1, 'Jira was asked to create only one issue');
  assert.deepEqual(unmatchedRequests(), []);
});

test('a different summary is a different ticket, not a duplicate', async () => {
  const first = await createIssue(payload(), CREATE_CLAIMS);
  assert.equal(first.ok, true);
  const second = await createIssue(payload({ summary: 'Broken button again' }), CREATE_CLAIMS);
  assert.equal(second.ok, true);
  assert.notEqual(second.data.deduplicated, true);
});

test('the same summary on another page is not a duplicate', async () => {
  const first = await createIssue(payload(), CREATE_CLAIMS);
  assert.equal(first.ok, true);
  const second = await createIssue(payload({ url: 'https://shopify.example/other' }), CREATE_CLAIMS);
  assert.equal(second.ok, true);
  assert.notEqual(second.data.deduplicated, true);
});

test('a 429 on create fails as retryable, never as INTERNAL', async () => {
  resetApi();
  onPath('/rest/api/3/issue?', () => jsonResponse(429, {
    errorMessages: ['Rate limit exceeded'],
  }, { 'Retry-After': '42' }), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await createIssue(payload(), CREATE_CLAIMS);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.match(result.error.message, /42 second/);
  assert.match(result.error.message, /nothing was lost/);
  assert.deepEqual(result.error.details, { retryAfterSec: 42 });
});

test('a 429 without Retry-After still fails retryable', async () => {
  resetApi();
  onPath('/rest/api/3/issue?', () => jsonResponse(429, {
    errorMessages: ['Rate limit exceeded'],
  }), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await createIssue(payload(), CREATE_CLAIMS);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.equal(result.error.details, null);
});

test('a completed ticket records its Jira points in the ledger', async () => {
  const { readHourSpend } = await import('../../lib/spendLedger.js');
  const result = await createIssue(payload(), { ...CREATE_CLAIMS, aud: 'inst-9' });

  assert.equal(result.ok, true);
  // create (1) + property (1); no attachments on this ticket.
  assert.equal(await readHourSpend('inst-9'), 2);
});

test('a first ticket on a seed canvas counts the seed thumbnail writes (D61)', async () => {
  // The seed-thumbnail branch once read `writePoints` before its declaration
  // and threw a ReferenceError on every first-ticket create for a real-key
  // canvas. The throw was caught, so the ticket still succeeded — but the
  // seed's ledger points were lost. Counting the full write set pins the fix.
  const { readHourSpend } = await import('../../lib/spendLedger.js');
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  onPath('/rest/api/3/issue/KAN-118?fields=description', () => jsonResponse(200, {
    key: 'KAN-118',
    fields: {
      description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Seed' }] }] },
      attachment: [],
    },
  }));
  onPath('/rest/api/3/issue/KAN-118/attachments', () => jsonResponse(201, [{ id: '10000' }]), { method: 'POST' });
  onPath('/rest/api/3/attachment/content/10000', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/11111111-2222-4333-8444-555555555555/binary?token=x',
  }));
  onPath('/rest/api/3/issue/KAN-118', () => jsonResponse(204, ''), { method: 'PUT' });

  const result = await createIssue(
    payload({ canvasId: 'KAN-118', canvasThumbnail: THUMBNAIL }),
    { ...CREATE_CLAIMS, aud: 'inst-tdz' },
  );

  assert.equal(result.ok, true);
  // create (1) + seed attach (1) + seed describe (1) + property (1).
  assert.equal(await readHourSpend('inst-tdz'), 4);
});

test('a sent screenshot the server cannot assemble warns instead of vanishing (D61)', async () => {
  // A well-formed upload id with no chunks (expired, or assembled under a
  // different owner) used to log and proceed with no trace in the envelope.
  const result = await createIssue(
    payload({ screenshotUploadId: 'a'.repeat(32) }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.ok(result.data.warnings.includes('screenshot-not-attached'));
  assert.equal(result.data.warning, 'screenshot-not-attached');
});

test('a screenshot Jira refuses to store warns instead of vanishing (D61)', async () => {
  const { beginScreenshotUpload, uploadScreenshotChunk } = await import('./screenshotUpload.js');
  const begun = await beginScreenshotUpload({ mimeType: 'image/png', size: 8 }, CREATE_CLAIMS);
  assert.equal(begun.ok, true);
  const chunked = await uploadScreenshotChunk(
    { uploadId: begun.data.uploadId, index: 0, data: 'iVBORw0K' },
    CREATE_CLAIMS,
  );
  assert.equal(chunked.ok, true);
  resetApi();
  onPath('/rest/api/3/issue?', () => jsonResponse(201, {
    id: '10001',
    key: 'TEST-9',
    self: 'https://stub.atlassian.net/rest/api/3/issue/10001',
  }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-9/attachments', () => jsonResponse(500, {
    errorMessages: ['Attachment store unavailable'],
  }), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await createIssue(
    payload({ screenshotUploadId: begun.data.uploadId }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.ok(result.data.warnings.includes('screenshot-not-attached'));
});

test('a capture whose upload failed client-side still warns (D61)', async () => {
  // The client sends no id it could not finish uploading; `screenshotExpected`
  // carries the loss so the envelope can warn instead of staying quiet.
  const result = await createIssue(
    payload({ screenshotExpected: true }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  assert.ok(result.data.warnings.includes('screenshot-not-attached'));
});

test('a screenshot and a file attachment both land, and each counts (D67)', async () => {
  const { beginScreenshotUpload, uploadScreenshotChunk } = await import('./screenshotUpload.js');
  const { readHourSpend } = await import('../../lib/spendLedger.js');
  async function seedUpload(data) {
    const begun = await beginScreenshotUpload({ mimeType: 'image/png', size: data.length }, CREATE_CLAIMS);
    assert.equal(begun.ok, true);
    const chunked = await uploadScreenshotChunk(
      { uploadId: begun.data.uploadId, index: 0, data },
      CREATE_CLAIMS,
    );
    assert.equal(chunked.ok, true);
    return begun.data.uploadId;
  }
  const shotId = await seedUpload('iVBORw0K');
  const fileId = await seedUpload('JVBERi0x');
  let attachmentPosts = 0;
  resetApi();
  onPath('/rest/api/3/issue?', () => jsonResponse(201, {
    id: '10001',
    key: 'TEST-9',
    self: 'https://stub.atlassian.net/rest/api/3/issue/10001',
  }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-9/attachments', () => {
    attachmentPosts += 1;
    return jsonResponse(200, [{ id: String(70000 + attachmentPosts) }]);
  }, { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await createIssue(
    payload({ screenshotUploadId: shotId, attachmentUploadIds: [fileId] }),
    { ...CREATE_CLAIMS, aud: 'inst-attach' },
  );

  assert.equal(result.ok, true);
  assert.equal(attachmentPosts, 2, 'the screenshot and the file both attach');
  assert.ok(!result.data.warnings.includes('screenshot-not-attached'));
  assert.ok(!result.data.warnings.includes('attachment-failed'));
  // create (1) + property (1) + screenshot (1) + file (1).
  assert.equal(await readHourSpend('inst-attach'), 4);
});

test('two identical creates in flight produce one ticket (D81)', async () => {
  // The live duplicate: two submissions 2ms apart both read "no ticket yet"
  // and both created. Only one may reach Jira.
  let posts = 0;
  resetApi();
  onPath('/rest/api/3/issue?', () => {
    posts += 1;
    return jsonResponse(201, {
      id: '10001',
      key: 'TEST-9',
      self: 'https://stub.atlassian.net/rest/api/3/issue/10001',
    });
  }, { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const [first, second] = await Promise.all([
    createIssue(payload(), CREATE_CLAIMS),
    createIssue(payload(), CREATE_CLAIMS),
  ]);

  assert.equal(posts, 1, 'only one issue may be created');
  assert.equal(first.ok, true);
  // The loser either sees the winner's ticket or is told it is in flight; it
  // must never create a second one.
  if (second.ok) {
    assert.equal(second.data.key, first.data.key);
  } else {
    assert.match(second.error.message, /already being created/i);
  }
});

test('a ticket with no screenshot sent carries no screenshot warning', async () => {
  const result = await createIssue(payload(), CREATE_CLAIMS);

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.warnings, []);
});

test('a hostile description payload is bounded before it reaches Jira (M-3)', async () => {
  // The client owns descriptionAdf/consoleLog/captureContext, so none of them
  // may be trusted at their stated size. Without the server caps this request
  // writes megabytes (attacker link mark included) into the ticket.
  const href = `https://evil.example/${'e'.repeat(1024 * 1024)}`;
  const descriptionAdf = {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'heading',
        attrs: { level: 1 },
        content: [{ type: 'text', text: 'Injected heading' }],
      },
      {
        type: 'paragraph',
        attrs: { blob: 'A'.repeat(1024 * 1024) },
        content: [
          { type: 'text', text: 'B'.repeat(1024 * 1024), marks: [{ type: 'link', attrs: { href } }] },
          { type: 'mention', attrs: { id: 'acc-1' } },
        ],
      },
      ...Array.from({ length: 5000 }, (_, index) => ({
        type: 'paragraph',
        content: [{ type: 'text', text: `line ${index}` }],
      })),
    ],
  };

  const result = await createIssue(
    payload({
      descriptionAdf,
      consoleLog: 'C'.repeat(1024 * 1024),
      captureContext: {
        viewport: { width: '9'.repeat(100000), height: '9'.repeat(100000) },
        environment: { browser: 'D'.repeat(1024 * 1024), os: 'E'.repeat(1024 * 1024) },
      },
    }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true);
  const create = apiCalls().find((entry) => entry.method === 'POST'
    && entry.path.startsWith('/rest/api/3/issue?'));
  assert.ok(create && create.body, 'a create request carried a body');
  const json = JSON.stringify(create.body.fields.description);

  assert.ok(json.length < 100000, `description was ${json.length} bytes, expected under 100 KB`);
  assert.doesNotMatch(json, /evil\.example/);
  assert.doesNotMatch(json, /e{200}/, 'the attacker href is not echoed');
  assert.doesNotMatch(json, /"blob"/);
  assert.doesNotMatch(json, /"mention"/);
  assert.doesNotMatch(json, /"heading"/);
  assert.doesNotMatch(json, /line 4999/);
  assert.match(json, /The description was truncated to fit the description limit/);
  assert.match(json, /The console output was truncated/);
  assert.deepEqual(unmatchedRequests(), []);
});

// --- M-3/Warning 2: the page URL is a bounded input too (D100) ---

test('a page URL over the character cap is refused before anything is written', async () => {
  const result = await createIssue(
    payload({ url: `https://example.com/${'a'.repeat(2048)}` }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /url must be 2048 characters or fewer\./);
  assert.equal(result.data, undefined, 'no ticket envelope is returned');
  // The refusal happens before the create, the property write and the index
  // write: the same string would otherwise be the footer link and the pin URL.
  assert.equal(
    apiCalls().filter((entry) => entry.method === 'POST' && entry.path.startsWith('/rest/api/3/issue?')).length,
    0,
    'Jira was never asked to create an issue',
  );
  assert.deepEqual(apiCalls(), [], 'no Jira request was made at all');
});

test('a page URL of exactly the cap is accepted and linked', async () => {
  const url = `https://example.com/${'a'.repeat(2048 - 'https://example.com/'.length)}`;
  assert.equal(url.length, 2048);

  const result = await createIssue(payload({ url }), CREATE_CLAIMS);

  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(result.data.key, 'TEST-9');
  const create = apiCalls().find((entry) => entry.method === 'POST'
    && entry.path.startsWith('/rest/api/3/issue?'));
  assert.ok(create && create.body, 'a create request carried a body');
  const json = JSON.stringify(create.body.fields.description);

  assert.ok(json.includes(`"href":"${url}"`), 'the cap-sized URL is the footer link');
  assert.doesNotMatch(json, /page link was truncated/);
  assert.ok(json.length < 6144, `description was ${json.length} bytes`);
  assert.deepEqual(unmatchedRequests(), []);
});

test('a megabyte URL is refused and the response stays small', async () => {
  const result = await createIssue(
    payload({ url: `https://example.com/${'b'.repeat(1024 * 1024)}` }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /2048 characters or fewer/);
  assert.ok(JSON.stringify(result).length < 1000, 'the raw URL is not echoed in the error');
  assert.deepEqual(apiCalls(), [], 'no Jira request was made at all');
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvsStats, resetKvs, seedKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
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
    pinPosition: '10,20',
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

test('S6-02: a declared pre-id upload failure surfaces attachment-failed on the created ticket', async () => {
  const result = await createIssue(payload({ attachmentFailures: 2 }), CREATE_CLAIMS);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.data.warnings.includes('attachment-failed'));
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
  assert.equal(metadata.pin.position, '10,20');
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

test('S2-03: a create token with stale project access is refused by the live Jira check', async () => {
  resetApi();
  onPath('/rest/api/3/project/TEST', () => jsonResponse(200, { id: '10001', key: 'TEST' }));
  onPath('/rest/api/3/permissions/check', () => jsonResponse(200, {
    projectPermissions: [{ permissions: ['CREATE_ISSUES'], projects: [] }],
  }), { method: 'POST' });

  const result = await createIssue(payload(), {
    sub: 'acc-removed',
    scope: 'create',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.ok(apiCalls().some((call) => call.path.includes('/permissions/check')));
  assert.ok(!apiCalls().some((call) => call.method === 'POST' && call.path.includes('/rest/api/3/issue')));
});

test('S2-03: a live CREATE_ISSUES permission allows a project missing from the snapshot', async () => {
  resetApi();
  onPath('/rest/api/3/project/NEW', () => jsonResponse(200, { id: '10002', key: 'NEW' }));
  onPath('/rest/api/3/permissions/check', () => jsonResponse(200, {
    projectPermissions: [{ permissions: ['CREATE_ISSUES'], projects: [{ id: '10002' }] }],
  }), { method: 'POST' });
  onPath('/rest/api/3/issue?', () => jsonResponse(201, {
    id: '10001',
    key: 'NEW-9',
    self: 'https://stub.atlassian.net/rest/api/3/issue/10001',
  }), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await createIssue(payload({ projectKey: 'NEW' }), {
    sub: 'acc-new',
    scope: 'create',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(apiCalls().some((call) => call.path.includes('/permissions/check')));
});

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

// --- M-4: attachmentUploadIds is a bounded input too (D101) ---

/** Valid-looking upload ids: 32 hex chars, the shape the read side accepts. */
function uploadIdAt(index) {
  return index.toString(16).padStart(32, '0');
}

function uploadIds(count) {
  return Array.from({ length: count }, (_, index) => uploadIdAt(index));
}

/** A real KVS-backed upload, so the attach path has something to assemble. */
async function seedUpload(data = 'iVBORw0K') {
  const { beginScreenshotUpload, uploadScreenshotChunk } = await import('./screenshotUpload.js');
  const begun = await beginScreenshotUpload(
    { mimeType: 'image/png', size: data.length },
    CREATE_CLAIMS,
  );
  assert.equal(begun.ok, true);
  const chunked = await uploadScreenshotChunk(
    { uploadId: begun.data.uploadId, index: 0, data },
    CREATE_CLAIMS,
  );
  assert.equal(chunked.ok, true);
  return begun.data.uploadId;
}

function countAttachmentPosts() {
  return apiCalls().filter((entry) => entry.method === 'POST'
    && entry.path.startsWith('/rest/api/3/issue/TEST-9/attachments')).length;
}

test('11 attachment upload ids are refused before anything is read or written (M-4)', async () => {
  // `beforeEach` seeds the canvas, so the counters are snapshotted rather than
  // compared with zero. A no-Jira assertion alone cannot see a KVS read: the
  // cap could drift below `getInstallationConfig()` and stay green (W2).
  const before = kvsStats();
  const result = await createIssue(payload({ attachmentUploadIds: uploadIds(11) }), CREATE_CLAIMS);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /At most 10 files/);
  assert.equal(result.data, undefined, 'no ticket envelope is returned');
  // The cap runs before the dedupe claim, the metadata write and every chunked
  // upload read, so an unbounded list reaches no Jira call at all. On the
  // pre-fix code this request fanned out into eleven chunked reads and would
  // have created the ticket.
  assert.deepEqual(apiCalls(), [], 'no Jira request was made at all');
  const after = kvsStats();
  assert.deepEqual(after, before, 'the cap must run before any KVS read or write');
});

test('an over-cap refusal reserves nothing, so the retry still creates (M-4)', async () => {
  // The cap runs before the dedupe claim (D81). If it ran after, the refusal
  // would leave a claim behind and this retry would answer "already being
  // created" instead of creating the ticket.
  const refused = await createIssue(payload({ attachmentUploadIds: uploadIds(11) }), CREATE_CLAIMS);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'VALIDATION_ERROR');

  const created = await createIssue(payload(), CREATE_CLAIMS);

  assert.equal(created.ok, true, JSON.stringify(created.error || {}));
  assert.equal(created.data.deduplicated, undefined, 'no dedupe claim was left behind');
  assert.equal(
    apiCalls().filter((entry) => entry.method === 'POST' && entry.path.startsWith('/rest/api/3/issue?')).length,
    1,
  );
});

test('1,000 attachment upload ids are refused and the response stays small (M-4)', async () => {
  const before = kvsStats();
  const result = await createIssue(payload({ attachmentUploadIds: uploadIds(1000) }), CREATE_CLAIMS);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /At most 10 files/);
  assert.ok(JSON.stringify(result).length < 1000, 'the id list is not echoed in the error');
  assert.deepEqual(apiCalls(), [], 'no Jira request was made at all');
  const after = kvsStats();
  assert.deepEqual(after, before, 'the cap must run before any KVS read or write');
});

test('exactly 10 attachment upload ids are accepted and all ten attach (M-4 boundary)', async () => {
  const uploads = [];
  for (let index = 0; index < 10; index += 1) uploads.push(await seedUpload());
  let posts = 0;
  onPath('/rest/api/3/issue/TEST-9/attachments', () => {
    posts += 1;
    return jsonResponse(200, [{ id: String(70000 + posts) }]);
  }, { method: 'POST' });

  const result = await createIssue(payload({ attachmentUploadIds: uploads }), CREATE_CLAIMS);

  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(posts, 10, 'all ten files attach');
  assert.ok(!result.data.warnings.includes('attachment-failed'));
});

test('an absent, null or empty attachment list means zero attachments (M-4)', async () => {
  for (const extra of [{}, { attachmentUploadIds: null }, { attachmentUploadIds: [] }]) {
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

    const result = await createIssue(payload(extra), CREATE_CLAIMS);

    assert.equal(result.ok, true, `${JSON.stringify(extra)} was accepted`);
    assert.equal(countAttachmentPosts(), 0, `${JSON.stringify(extra)} attached nothing`);
  }
});

test('a non-array attachmentUploadIds is refused before any read or write (M-4)', async () => {
  for (const value of ['abc', {}, 5, true]) {
    resetApi();
    onPath('/rest/api/3/issue?', () => jsonResponse(201, {
      id: '10001',
      key: 'TEST-9',
      self: 'https://stub.atlassian.net/rest/api/3/issue/10001',
    }), { method: 'POST' });
    onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

    const before = kvsStats();
    const result = await createIssue(payload({ attachmentUploadIds: value }), CREATE_CLAIMS);

    assert.equal(result.ok, false, `${JSON.stringify(value)} was refused`);
    assert.equal(result.error.code, 'VALIDATION_ERROR');
    assert.match(result.error.message, /attachmentUploadIds must be an array\./);
    assert.deepEqual(apiCalls(), [], `${JSON.stringify(value)} made no Jira request`);
    const after = kvsStats();
    assert.deepEqual(after, before, `${JSON.stringify(value)} touched no KVS key`);
  }
});

test('a missing required field outranks the attachment cap (M-4 precedence)', async () => {
  // Required-field checks (BAD_REQUEST) come before the attachment cap
  // (VALIDATION_ERROR), so a payload with both faults answers BAD_REQUEST.
  const before = kvsStats();
  const result = await createIssue(
    payload({ projectKey: undefined, attachmentUploadIds: uploadIds(11) }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BAD_REQUEST');
  assert.match(result.error.message, /projectKey is required\./);
  assert.deepEqual(apiCalls(), []);
  const after = kvsStats();
  assert.deepEqual(after, before, 'a refusal at either check touches no KVS key');
});

test('the screenshot id is not counted against the ten-file cap (M-4)', async () => {
  const uploads = [];
  for (let index = 0; index < 10; index += 1) uploads.push(await seedUpload());
  const shotId = await seedUpload();
  let posts = 0;
  onPath('/rest/api/3/issue/TEST-9/attachments', () => {
    posts += 1;
    return jsonResponse(200, [{ id: String(70000 + posts) }]);
  }, { method: 'POST' });

  const result = await createIssue(
    payload({ screenshotUploadId: shotId, attachmentUploadIds: uploads }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(posts, 11, 'the screenshot and ten files all attach');
  assert.ok(!result.data.warnings.includes('screenshot-not-attached'));
});

test('the cap counts list entries, not valid ids (M-4)', async () => {
  const result = await createIssue(
    payload({ attachmentUploadIds: Array.from({ length: 11 }, () => null) }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /At most 10 files/);
  assert.deepEqual(apiCalls(), []);
});

test('non-string entries below the cap are skipped, not attached (M-4)', async () => {
  const result = await createIssue(
    payload({ attachmentUploadIds: [null, 5, {}, '', 'iVBORw0K', null, 7, false, 'x', 0] }),
    CREATE_CLAIMS,
  );

  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(countAttachmentPosts(), 0, 'no unusable entry reaches Jira');
});

// --- L-2: guest create credits the issuer as reporter (P-03) ---
// Collapsing the identical guest/non-guest branches must not change either
// half of the contract: `fields.reporter` carries the delegator, and a 400/422
// refusal of that reporter is retried without it.

function seedGuestCreate({ canvasKey, pairingId = 'pairing-l2' } = {}) {
  const inviteToken = 'e'.repeat(64);
  seedKvs({
    [`pairings:${pairingId}`]: {
      pairingId,
      inviteToken,
      state: 'active',
    },
    [`canvasTokens:${inviteToken}`]: {
      scope: 'guest_create',
      guestName: 'Guest Reviewer',
      guestEmail: 'guest@example.com',
      revoked: false,
      state: 'active',
    },
    'jiratack_licensed_users:acc-assignee': true,
  });
  return {
    sub: 'acc-issuer',
    scope: 'guest_create',
    permittedProjects: '*',
    permittedCanvasKeys: [canvasKey],
    pairingId,
    isAdmin: false,
  };
}

test('a guest create still sets reporter.accountId to the issuer (L-2)', async () => {
  const claims = seedGuestCreate({ canvasKey: CANVAS_KEY });
  let createFields = null;
  resetApi();
  onPath('/rest/api/3/issue?', (request) => {
    createFields = request.body.fields;
    return jsonResponse(201, {
      id: '10001',
      key: 'TEST-9',
      self: 'https://stub.atlassian.net/rest/api/3/issue/10001',
    });
  }, { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await createIssue(payload({ assigneeAccountId: 'acc-assignee' }), claims);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(createFields.reporter, { accountId: 'acc-issuer' });
  assert.ok(!result.data.warnings.includes('reporter-not-set'));
});

test('pinPosition must be a bounded x,y pair and is refused before Jira is called (S2-01)', async () => {
  for (const pinPosition of ['left top', '{"x":10,"y":20}', `${'1'.repeat(50)},2`]) {
    resetApi();
    const result = await createIssue(payload({ pinPosition }), CREATE_CLAIMS);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(apiCalls(), [], 'no issue or property write for invalid position');
  }
});

for (const status of [400, 422]) {
  test(`a guest create still retries without the reporter on ${status} (L-2)`, async () => {
    const claims = seedGuestCreate({ canvasKey: CANVAS_KEY });
    const reporters = [];
    resetApi();
    onPath('/rest/api/3/issue?', (request) => {
      const fields = request.body.fields;
      reporters.push(fields.reporter || null);
      if (fields.reporter) {
        return jsonResponse(status, { errorMessages: ['reporter cannot be set'] });
      }
      return jsonResponse(201, {
        id: '10001',
        key: 'TEST-9',
        self: 'https://stub.atlassian.net/rest/api/3/issue/10001',
      });
    }, { method: 'POST' });
    onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

    const result = await createIssue(payload({ assigneeAccountId: 'acc-assignee' }), claims);

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(reporters.length, 2, 'the reporter-less retry ran');
    assert.deepEqual(reporters[0], { accountId: 'acc-issuer' });
    assert.equal(reporters[1], null);
    assert.ok(result.data.warnings.includes('reporter-not-set'));
  });
}

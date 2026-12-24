import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, readKvs, kvsKeys, kvsStats } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, unmatchedRequests, apiCalls } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { tokenReference } from '../../lib/tokenRef.js';
import {
  ensureCanvasRecord,
  findCanvasKeyByLabel,
  readCanvasRecord,
  setCanvasThumbnail,
  setCanvasThumbnailNote,
} from '../../lib/canvasRegistry.js';
import { getInstallationConfig } from '../../lib/config.js';
import {
  archiveCanvas,
  assignCanvasFolder,
  clearCanvasPreview,
  createExtensionLogin,
  deleteCanvas,
  generateUserToken,
  getCanvasConfig,
  listAvailableTextFields,
  listCanvasTokens,
  renameCanvas,
  revokeCanvasToken,
  setCanvasQaLanguage,
  setQaInstalledLanguages,
} from './admin.js';
import {
  ADMIN_CONTEXT,
  THUMBNAIL,
  USER_CONTEXT,
  jiraIssue,
  pinMetadata,
  searchPage,
} from '../../../scripts/test-support/fixtures.mjs';

beforeEach(() => {
  resetKvs();
  resetApi();
});

async function seedCanvas({ name = 'Shopify + Example.com', seedKey = null } = {}) {
  const { record } = await ensureCanvasRecord({ name, seedKey });
  return record;
}

/**
 * Every dashboard action takes the canvas key. A display name is a label, not
 * an identity, so a name-shaped id is refused rather than guessed at.
 */
test('clearCanvasPreview clears a canvas given by key', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);

  const result = await clearCanvasPreview(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.equal(result.data.canvasKey, record.key);
  const stored = await readCanvasRecord(record.key);
  assert.equal(stored.thumbnail, undefined);
  assert.equal(stored.thumbnailVersion, undefined);
});

test('canvas actions refuse a display name', async () => {
  const record = await seedCanvas();

  const cleared = await clearCanvasPreview(ADMIN_CONTEXT, { canvasName: record.name });
  assert.equal(cleared.ok, false);
  assert.equal(cleared.error.code, 'NOT_FOUND');

  const archived = await archiveCanvas(ADMIN_CONTEXT, { canvasName: record.name });
  assert.equal(archived.ok, false);
  assert.equal(archived.error.code, 'BAD_REQUEST');
  assert.equal((await readCanvasRecord(record.key)).archived, false);
});

test('clearCanvasPreview is refused for a non-admin', async () => {
  const record = await seedCanvas();
  await setCanvasThumbnail(record.key, THUMBNAIL);

  const result = await clearCanvasPreview(USER_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.equal((await readCanvasRecord(record.key)).thumbnail, THUMBNAIL);
});

test('getCanvasConfig reports the stored preview state and the last failure reason', async () => {
  const record = await seedCanvas();

  await setCanvasThumbnailNote(record.key, 'The browser sent no image.');
  const withoutImage = await getCanvasConfig(ADMIN_CONTEXT, { canvasKey: record.key });
  assert.equal(withoutImage.data.thumbnailCaptured, false);
  assert.equal(withoutImage.data.thumbnailNote, 'The browser sent no image.');

  await setCanvasThumbnail(record.key, THUMBNAIL);
  const withImage = await getCanvasConfig(ADMIN_CONTEXT, { canvasKey: record.key });
  assert.equal(withImage.data.thumbnailCaptured, true);
  assert.equal(withImage.data.thumbnailNote, null);
});

test('renameCanvas changes the label and leaves the key alone', async () => {
  const record = await seedCanvas();

  const result = await renameCanvas(ADMIN_CONTEXT, {
    canvasKey: record.key,
    canvasName: 'Renamed canvas',
  });

  assert.equal(result.ok, true);
  assert.equal(await findCanvasKeyByLabel('Shopify + Example.com'), null);
  assert.equal(await findCanvasKeyByLabel('Renamed canvas'), record.key);
  const stored = await readCanvasRecord(record.key);
  assert.equal(stored.name, 'Renamed canvas');
  assert.deepEqual(stored.names.sort(), ['Renamed canvas', 'Shopify + Example.com'].sort());
});

test('renameCanvas refuses a label another canvas already uses', async () => {
  const first = await seedCanvas({ name: 'First canvas' });
  const second = await seedCanvas({ name: 'Second canvas', seedKey: 'KAN-55' });

  const result = await renameCanvas(ADMIN_CONTEXT, {
    canvasKey: second.key,
    canvasName: ' first canvas ',
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.equal((await readCanvasRecord(second.key)).name, 'Second canvas');
  assert.equal((await readCanvasRecord(first.key)).name, 'First canvas');
});

// --- D102: a rename is capped at the same 215 characters as a create. The
// ceiling lives in lib/canvasNames.js and createSeedTicket already enforced it;
// a rename used to write an unbounded label into the record and the cache.

const MAX_CANVAS_NAME = 215;

test('renameCanvas accepts a label of exactly 215 characters', async () => {
  const record = await seedCanvas();
  const canvasName = 'r'.repeat(MAX_CANVAS_NAME);

  const result = await renameCanvas(ADMIN_CONTEXT, { canvasKey: record.key, canvasName });

  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(result.data.canvasName.length, MAX_CANVAS_NAME);
  assert.equal(await findCanvasKeyByLabel(canvasName), record.key);
  const stored = await readCanvasRecord(record.key);
  assert.equal(stored.name, canvasName);
  assert.ok(stored.names.includes(canvasName), 'the label is written whole, not sliced');
});

test('renameCanvas refuses a 216-character label and writes nothing', async () => {
  const record = await seedCanvas();
  // Snapshot after the seed: the refusal must add no read and no write.
  const before = kvsStats();
  const canvasName = 'r'.repeat(MAX_CANVAS_NAME + 1);

  const result = await renameCanvas(ADMIN_CONTEXT, { canvasKey: record.key, canvasName });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.equal(result.error.message, 'canvasName must be 215 characters or fewer.');
  const after = kvsStats();
  assert.equal(after.sets, before.sets, 'no registry write for a refused rename');
  assert.equal(after.gets, before.gets, 'the record is not even read');
  assert.equal((await readCanvasRecord(record.key)).name, 'Shopify + Example.com');
  assert.equal(await findCanvasKeyByLabel(canvasName), null);
});

test('a megabyte canvas label is refused on rename and the response stays small', async () => {
  const record = await seedCanvas();
  const before = kvsStats();

  const result = await renameCanvas(ADMIN_CONTEXT, {
    canvasKey: record.key,
    canvasName: 'r'.repeat(1024 * 1024),
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /215 characters or fewer/);
  assert.ok(JSON.stringify(result).length < 1000, 'the raw label is not echoed');
  assert.equal(kvsStats().sets, before.sets);
});

test('assignCanvasFolder sets and clears the folder label', async () => {
  const record = await seedCanvas();

  const assigned = await assignCanvasFolder(ADMIN_CONTEXT, { canvasKey: record.key, folder: 'QA' });
  assert.equal(assigned.ok, true);
  assert.equal((await readCanvasRecord(record.key)).folder, 'QA');

  await assignCanvasFolder(ADMIN_CONTEXT, { canvasKey: record.key, folder: '' });
  assert.equal((await readCanvasRecord(record.key)).folder, null);
});

test('archiveCanvas archives the record', async () => {
  const record = await seedCanvas();

  const result = await archiveCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.equal((await readCanvasRecord(record.key)).archived, true);
});

test('deleteCanvas refuses while a ticket is not Done', async () => {
  const record = await seedCanvas();
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-1',
      metadata: pinMetadata({ canvas: record.name, canvasId: record.key, url: 'https://example.com/' }),
      statusCategory: 'indeterminate',
    }),
  ])));

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'CANVAS_NOT_EMPTY');
  assert.ok(await readCanvasRecord(record.key));
  assert.deepEqual(unmatchedRequests(), []);
});

test('deleteCanvas removes a canvas whose tickets are all Done', async () => {
  const record = await seedCanvas();
  seedKvs({ 'installationConfig': { projects: {}, deletedCanvasKeys: [] } });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-2',
      metadata: pinMetadata({ canvas: record.name, canvasId: record.key, url: 'https://example.com/' }),
      statusCategory: 'done',
      statusName: 'Done',
    }),
  ])));

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.equal(result.data.ticketCount, 1);
  assert.equal(await readCanvasRecord(record.key), null);
  const config = await getInstallationConfig();
  assert.ok(config.deletedCanvasKeys.includes(record.key));
  assert.deepEqual(unmatchedRequests(), []);
});

test('deleteCanvas refuses a canvas that is not known', async () => {
  seedKvs({ 'installationConfig': { projects: {}, deletedCanvasKeys: [] } });

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: 'KAN-404' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'NOT_FOUND');
});

test('archiveCanvas marks the seed ticket in Jira', async () => {
  const record = await seedCanvas({ seedKey: 'TEST-9' });
  onPath('/rest/api/3/issue/TEST-9?fields=labels', () => jsonResponse(200, {
    fields: { labels: ['jiratack'] },
  }), { method: 'GET' });
  let putBody = null;
  onPath('/rest/api/3/issue/TEST-9', (request) => {
    putBody = request.body;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const result = await archiveCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.deepEqual(putBody.fields.labels, ['jiratack', 'jiratack-archived']);
});

test('deleteCanvas deletes the seed ticket with the canvas', async () => {
  const record = await seedCanvas({ seedKey: 'TEST-9' });
  seedKvs({ 'installationConfig': { projects: {}, deletedCanvasKeys: [] } });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: record.name, canvasId: record.key, url: 'https://example.com/' }),
      statusCategory: 'done',
      statusName: 'Done',
    }),
  ])));
  onPath('/rest/api/3/issue/TEST-9', () => jsonResponse(204, ''), { method: 'DELETE' });

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.equal(result.data.seedTicket, 'deleted');
  assert.equal(await readCanvasRecord(record.key), null);
});

test('deleteCanvas marks the seed ticket when Jira refuses the delete', async () => {
  const record = await seedCanvas({ seedKey: 'TEST-9' });
  seedKvs({ 'installationConfig': { projects: {}, deletedCanvasKeys: [] } });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: record.name, canvasId: record.key, url: 'https://example.com/' }),
      statusCategory: 'done',
      statusName: 'Done',
    }),
  ])));
  onPath('/rest/api/3/issue/TEST-9', () => jsonResponse(403, {}), { method: 'DELETE' });
  onPath('/rest/api/3/issue/TEST-9?fields=labels', () => jsonResponse(200, {
    fields: { labels: ['jiratack'] },
  }), { method: 'GET' });
  let putBody = null;
  onPath('/rest/api/3/issue/TEST-9', (request) => {
    putBody = request.body;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.equal(result.data.seedTicket, 'marked');
  assert.deepEqual(putBody.fields.labels, ['jiratack', 'jiratack-deleted']);
  assert.equal(await readCanvasRecord(record.key), null);
});

test('deleteCanvas is not blocked by its own open seed ticket', async () => {
  const record = await seedCanvas({ name: 'Seed-only canvas', seedKey: 'TEST-9' });
  seedKvs({ 'installationConfig': { projects: {}, deletedCanvasKeys: [] } });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: record.name, canvasId: record.key, url: 'https://example.com/' }),
      statusCategory: 'indeterminate',
    }),
  ])));
  onPath('/rest/api/3/issue/TEST-9', () => jsonResponse(204, ''), { method: 'DELETE' });

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.equal(result.data.seedTicket, 'deleted');
  assert.equal(await readCanvasRecord(record.key), null);
});

test('deleteCanvas still refuses while a non-seed ticket is open', async () => {
  const record = await seedCanvas({ name: 'Busy canvas', seedKey: 'TEST-9' });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: record.name, canvasId: record.key, url: 'https://example.com/' }),
      statusCategory: 'done',
      statusName: 'Done',
    }),
    jiraIssue({
      key: 'TEST-10',
      metadata: pinMetadata({ canvas: record.name, canvasId: record.key, url: 'https://example.com/other' }),
      statusCategory: 'indeterminate',
    }),
  ])));

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'CANVAS_NOT_EMPTY');
  assert.deepEqual(result.error.details, { openCount: 1, total: 2 });
  assert.ok(await readCanvasRecord(record.key));
});

test('S3-02: deleteCanvas refuses when the site scan hits its cap instead of assuming empty', async () => {
  const record = await seedCanvas({ name: 'Cap canvas' });
  let page = 0;
  onPath('/rest/api/3/search/jql', () => {
    page += 1;
    const batch = Array.from({ length: 100 }, (_, index) => jiraIssue({
      key: `OTHER-${page}-${index}`,
      metadata: pinMetadata({
        canvas: 'Other',
        canvasId: 'c-other',
        url: 'https://example.com/',
      }),
      statusCategory: 'done',
    }));
    return jsonResponse(200, {
      issues: batch,
      isLast: false,
      nextPageToken: `page-${page + 1}`,
    });
  });

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'CANVAS_NOT_EMPTY');
  assert.deepEqual(result.error.details, { truncated: true });
  assert.ok(await readCanvasRecord(record.key), 'the canvas is not deleted on an incomplete proof');
  assert.ok(apiCalls().some((call) => call.as === 'app' && call.path.includes('/search/jql')),
    'the proof scans as the app, not through the admin\u2019s visibility');
});

test('a ticket with the same label but another key does not block deletion', async () => {
  const record = await seedCanvas();
  seedKvs({ 'installationConfig': { projects: {}, deletedCanvasKeys: [] } });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-11',
      metadata: pinMetadata({
        canvas: record.name,
        canvasId: 'c-00000000',
        url: 'https://example.com/',
      }),
      statusCategory: 'indeterminate',
    }),
  ])));

  const result = await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.equal(result.data.ticketCount, 0);
});

test('configured folders survive a canvas delete', async () => {
  const record = await seedCanvas({ seedKey: 'TEST-9' });
  seedKvs({
    'installationConfig': { projects: {}, deletedCanvasKeys: [] },
    canvasFolders: { names: ['QA'] },
  });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: record.name, canvasId: record.key, url: 'https://example.com/' }),
      statusCategory: 'done',
      statusName: 'Done',
    }),
  ])));
  onPath('/rest/api/3/issue/TEST-9', () => jsonResponse(204, ''), { method: 'DELETE' });

  await deleteCanvas(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.deepEqual(readKvs('canvasFolders'), { names: ['QA'] });
  assert.equal(readKvs('canvas:' + record.key), undefined);
});

test('generateUserToken stores the selected canvas keys and refuses an unknown one', async () => {
  const first = await seedCanvas({ name: 'One' });
  const second = await seedCanvas({ name: 'Two' });
  onPath('/rest/api/3/project/search', () => jsonResponse(200, { values: [] }));

  const result = await generateUserToken(ADMIN_CONTEXT, {
    permittedCanvasKeys: [first.key, second.key],
  });

  assert.equal(result.ok, true);
  const record = readKvs(`userTokens:${result.data.token}`);
  assert.deepEqual(JSON.parse(record.permittedCanvasKeysJson), [first.key, second.key]);

  const refused = await generateUserToken(ADMIN_CONTEXT, { permittedCanvasKeys: ['KAN-404'] });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'NOT_FOUND');
});

test('an admin installs a dictionary permanently; a canvas selection blocks removal', async () => {
  const record = await seedCanvas({ name: 'French canvas', seedKey: 'KAN-70' });

  const installed = await setQaInstalledLanguages(ADMIN_CONTEXT, { languages: ['fr'] });
  assert.equal(installed.ok, true);
  assert.deepEqual(installed.data.installedLanguages, ['fr']);

  const select = await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: record.key, language: 'fr' });
  assert.equal(select.ok, true);

  const blocked = await setQaInstalledLanguages(ADMIN_CONTEXT, { languages: [] });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'VALIDATION_ERROR');
  assert.match(blocked.error.message, /still selected/);

  await setCanvasQaLanguage(ADMIN_CONTEXT, { canvasKey: record.key, language: 'auto' });
  const removed = await setQaInstalledLanguages(ADMIN_CONTEXT, { languages: [] });
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.data.installedLanguages, []);
});

test('installing a dictionary is admin-only and rejects an unknown code', async () => {
  const denied = await setQaInstalledLanguages(USER_CONTEXT, { languages: ['fr'] });
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');

  const unknown = await setQaInstalledLanguages(ADMIN_CONTEXT, { languages: ['zz'] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'BAD_REQUEST');
});

/**
 * H-2: extension login is a token issuer, so it must be seat-gated. An
 * unlicensed user must not get a code the exchange can turn into a 90-day
 * create token. Assert on the store, not just the reply: the bug was the code
 * being written at all.
 */
test('createExtensionLogin refuses an unlicensed user and writes no login code', async () => {
  const result = await createExtensionLogin({
    accountId: 'acc-user',
    userAccess: { hasAccess: false, isAdmin: false },
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LICENSE_INACTIVE');
  assert.equal(result.error.message, 'JiraTack license is not active.');
  assert.deepEqual(kvsKeys().filter((key) => key.startsWith('extensionLoginCodes:')), []);
  assert.deepEqual(kvsKeys(), []);
});

test('createExtensionLogin stamps a licensed user code with the create scope', async () => {
  // computePermittedProjects reads the user's browsable projects; no projects
  // keeps the assertion on the stamped field and the identity claims narrow.
  onPath('/rest/api/3/project/search', () => jsonResponse(200, { values: [] }));

  const result = await createExtensionLogin(USER_CONTEXT);

  assert.equal(result.ok, true);
  assert.match(result.data.code, /^[a-f0-9]{64}$/);

  const record = readKvs(`extensionLoginCodes:${result.data.code}`);
  assert.equal(record.scope, 'create');
  assert.equal(record.isAdmin, false);
  assert.equal(typeof record.permittedProjectsJson, 'string');
  assert.deepEqual(JSON.parse(record.permittedProjectsJson), []);
});

test('rename and archive patch the cached summary instead of dropping it', async () => {
  const record = await seedCanvas({ name: 'Cached canvas' });
  const cacheKey = `canvasSummary:${ADMIN_CONTEXT.accountId}`;
  seedKvs({
    [cacheKey]: {
      at: Date.now(),
      canvases: [{
        canvasKey: record.key,
        canvasName: 'Cached canvas',
        names: ['Cached canvas'],
        folder: null,
        archived: false,
      }],
      folders: [],
    },
  });

  const renamed = await renameCanvas(ADMIN_CONTEXT, {
    canvasKey: record.key,
    canvasName: 'Cached renamed',
  });
  assert.equal(renamed.ok, true);
  let cached = readKvs(cacheKey);
  assert.equal(cached.canvases[0].canvasName, 'Cached renamed');
  assert.ok(cached.canvases[0].names.includes('Cached renamed'));

  const archived = await archiveCanvas(ADMIN_CONTEXT, { canvasKey: record.key });
  assert.equal(archived.ok, true);
  cached = readKvs(cacheKey);
  assert.equal(cached.canvases[0].archived, true);
});

test('S3-07: admin token list and revoke-by-ref page past 1,000 canvasTokens rows', async () => {
  const target = 'f'.repeat(64);
  const filler = {};
  for (let index = 0; index < 1005; index += 1) {
    filler[`canvasTokens:${index.toString(16).padStart(64, '0')}`] = {
      canvasKey: `c-${index}`,
      canvasName: `Canvas ${index}`,
      userId: 'acc-user',
      scope: 'create',
      issuedAt: index,
      expiresAt: Date.now() + 86400000,
      revoked: false,
    };
  }
  filler[`canvasTokens:${target}`] = {
    canvasKey: 'c-target',
    canvasName: 'Old target',
    userId: 'acc-user',
    scope: 'create',
    issuedAt: 1,
    expiresAt: Date.now() + 86400000,
    revoked: false,
  };
  seedKvs(filler);

  const listed = await listCanvasTokens(ADMIN_CONTEXT);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.ok(listed.data.tokens.some((row) => row.canvasName === 'Old target'));

  const revoked = await revokeCanvasToken(ADMIN_CONTEXT, { tokenRef: tokenReference(target) });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(readKvs(`canvasTokens:${target}`).revoked, true);
});

// L-1 / D113: the per-project `projects[key].textFields` union from the first
// D41 cut is no longer read. Only `installationConfig.textFields` is the
// catalogue, so a config carrying only the legacy per-project shape answers [].
test('listAvailableTextFields ignores per-project textFields (L-1)', async () => {
  seedKvs({
    installationConfig: {
      projects: {
        TEST: { textFields: [{ id: 'customfield_1', name: 'Figma link' }] },
      },
    },
  });

  const result = await listAvailableTextFields(ADMIN_CONTEXT);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.fields, []);
});

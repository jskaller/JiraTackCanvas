import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, setKvsFailure, kvsStats, kvsKeys } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../scripts/test-support/stubs/forge-api.mjs';
import { defaultSeedProject, createSeedTicket } from './canvas.js';
import { readCanvasRecord } from './canvasRegistry.js';
import { readCanvasFolders } from './canvasFolders.js';
import { MAX_URL_CHARS } from '../shared/urlNormalize.js';

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('no configured project means no default', () => {
  assert.equal(defaultSeedProject({}, '*'), null);
  assert.equal(defaultSeedProject({ canvasTicketProject: '' }, '*'), null);
  assert.equal(defaultSeedProject({ canvasTicketProject: '  ' }, '*'), null);
});

test('app-identity contexts require the claim to include the project', () => {
  const config = { canvasTicketProject: 'TEST' };
  assert.equal(defaultSeedProject(config, '*'), 'TEST');
  assert.equal(defaultSeedProject(config, ['TEST', 'OTHER']), 'TEST');
  assert.equal(defaultSeedProject(config, ['OTHER']), null);
  assert.equal(defaultSeedProject(config, undefined), null);
});

test('user-identity contexts trust Jira to enforce access natively', () => {
  const config = { canvasTicketProject: 'test' };
  assert.equal(defaultSeedProject(config, undefined, { enforceClaims: false }), 'TEST');
  assert.equal(defaultSeedProject(config, ['OTHER'], { enforceClaims: false }), 'TEST');
});

function stubJira() {
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { id: '10001', key: 'TEST-5' }), { method: 'POST' });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, { issues: [], isLast: true }), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });
}

async function seedInstallConfig(extra = {}) {
  seedKvs({
    installationConfig: {
      viewPermissionMode: 'per_user_projects',
      projects: {},
      archivedCanvases: [],
      deletedCanvases: [],
      configVersion: 'v',
      updatedAt: 0,
      schemaVersion: 1,
      ...extra,
    },
  });
}

async function appRequester() {
  const api = (await import('@forge/api')).default;
  return api.asApp();
}

test('the seed ticket is identified by its key, not its name', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Contenthub',
    targetUrl: 'https://montefioreeinsteinnow.org/',
    permittedProjects: ['TEST'],
  });
  assert.equal(result.ok, true);

  const write = apiCalls().find(
    (entry) => entry.method === 'PUT' && entry.path.includes('/properties/'),
  );
  assert.ok(write, 'the seed metadata should be written');
  assert.equal(write.body.pin.canvas, 'Contenthub');
  // The seed's key is the canvas key (D42); the name is a label beside it.
  assert.equal(write.body.pin.canvasId, result.data.canvasKey);
  assert.equal(write.body.pin.canvasId, 'TEST-5');
});

test('a canvas name cannot be created twice', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Contenthub',
    targetUrl: 'https://montefioreeinsteinnow.org/',
    permittedProjects: ['TEST'],
  });

  const again = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Contenthub',
    targetUrl: 'https://montefioreeinsteinnow.org/',
    permittedProjects: ['TEST'],
  });
  assert.equal(again.error.code, 'NAME_TAKEN');
  const creates = apiCalls().filter(
    (entry) => entry.method === 'POST' && entry.path.startsWith('/rest/api/3/issue')
      && entry.body && entry.body.fields && entry.body.fields.summary === 'Canvas created',
  );
  assert.equal(creates.length, 1, 'the refused attempt must not create a second seed');
});

test('an explicit project always wins over the configured default', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  onPath('/createmeta/OTHER/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Shopify + Example.com',
    targetUrl: 'https://shopify.example/page',
    projectKey: 'OTHER',
    permittedProjects: ['TEST', 'OTHER'],
  });
  const create = apiCalls().find((entry) => entry.method === 'POST' && entry.path.startsWith('/rest/api/3/issue') && entry.body.fields.summary === 'Canvas created');
  assert.equal(create.body.fields.project.key, 'OTHER');
});

test('the configured project is the default when claims allow it', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Shopify + Example.com',
    targetUrl: 'https://shopify.example/page',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.projectKey, 'TEST');
});

test('a claim outside the configured project falls back to the legacy choice', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST', projects: { OTHER: { enabled: true } } });
  stubJira();
  onPath('/createmeta/OTHER/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Shopify + Example.com',
    targetUrl: 'https://shopify.example/page',
    permittedProjects: ['OTHER'],
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.projectKey, 'OTHER');
});

test('a seed ticket is transitioned to Done when Jira offers it', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  // Registered before stubJira: the generic issue-POST stub matches any
  // POST under /rest/api/3/issue, including this one.
  onPath('/rest/api/3/issue/TEST-5/transitions', () => jsonResponse(200, {
    transitions: [{ id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }],
  }), { method: 'GET' });
  let transitionBody = null;
  onPath('/rest/api/3/issue/TEST-5/transitions', (request) => {
    transitionBody = request.body;
    return jsonResponse(204, '');
  }, { method: 'POST' });
  stubJira();
  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Shopify + Example.com',
    targetUrl: 'https://shopify.example/page',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(transitionBody, { transition: { id: '31' } });
});

test('a seed without a Done transition still creates fine', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  onPath('/rest/api/3/issue/TEST-5/transitions', () => jsonResponse(200, {
    transitions: [{ id: '11', name: 'To Do', to: { name: 'To Do', statusCategory: { key: 'new' } } }],
  }), { method: 'GET' });
  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Shopify + Example.com',
    targetUrl: 'https://shopify.example/page',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true);
  assert.ok(!apiCalls().some((entry) => entry.method === 'POST' && entry.path.endsWith('/transitions')));
});

test('a failed Done lookup still creates the seed', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  onPath('/rest/api/3/issue/TEST-5/transitions', () => jsonResponse(500, {}), { method: 'GET' });
  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Shopify + Example.com',
    targetUrl: 'https://shopify.example/page',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true);
  assert.ok(!apiCalls().some((entry) => entry.method === 'POST' && entry.path.endsWith('/transitions')));
});

test('a seed skips Epic for Task when the project lists Epic first', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [
      { id: '10001', name: 'Epic' },
      { id: '10002', name: 'Subtask', subtask: true },
      { id: '10003', name: 'Task' },
    ],
  }));
  let createBody = null;
  onPath('/rest/api/3/issue', (request) => {
    createBody = request.body;
    return jsonResponse(201, { id: '10001', key: 'TEST-5' });
  }, { method: 'POST' });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, { issues: [], isLast: true }), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });
  onPath('/rest/api/3/issue/TEST-5/transitions', () => jsonResponse(200, { transitions: [] }), { method: 'GET' });
  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Shopify + Example.com',
    targetUrl: 'https://shopify.example/page',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true);
  assert.equal(createBody.fields.issuetype.id, '10003');
});

test('a canvas can be created inside a folder, and the folder is registered', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Foldered canvas',
    folder: '  Production -Nero  ',
    targetUrl: 'https://example.com/',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.folder, 'Production -Nero');
  const record = await readCanvasRecord(result.data.canvasKey);
  assert.equal(record.folder, 'Production -Nero');
  assert.ok((await readCanvasFolders()).includes('Production -Nero'));
});

test('a blank folder leaves the canvas unfiled', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Unfiled canvas',
    folder: '   ',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.folder, null);
  assert.equal((await readCanvasRecord(result.data.canvasKey)).folder, null);
});

test('a folder name reuses the registry spelling rather than a second case', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  seedKvs({ canvasFolders: { names: ['Production -Nero'] } });
  stubJira();

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Canonical folder canvas',
    folder: 'production -nero',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.folder, 'Production -Nero');
  assert.equal((await readCanvasRecord(result.data.canvasKey)).folder, 'Production -Nero');
});

// --- M-3/W-B: the canvas name is a bounded input (D100) ---

const MAX_CANVAS_NAME = 215;

function seedCreates() {
  return apiCalls().filter((entry) => entry.method === 'POST'
    && entry.path.startsWith('/rest/api/3/issue')
    && entry.body && entry.body.fields && entry.body.fields.summary === 'Canvas created');
}

test('a canvas name of exactly 215 characters is created', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  const canvasName = 'n'.repeat(MAX_CANVAS_NAME);

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName,
    targetUrl: 'https://example.com/',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(result.data.canvasName.length, MAX_CANVAS_NAME);

  const [create] = seedCreates();
  assert.ok(create, 'the seed was created');
  // The name reaches the seed description and the record: both are written
  // whole, so the cap is what keeps either bounded.
  assert.ok(JSON.stringify(create.body.fields.description).includes(canvasName));
  assert.equal((await readCanvasRecord(result.data.canvasKey)).name.length, MAX_CANVAS_NAME);
});

test('a canvas name over 215 characters is refused before anything is created', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'n'.repeat(MAX_CANVAS_NAME + 1),
    targetUrl: 'https://example.com/',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.equal(result.error.message, 'canvasName must be 215 characters or fewer.');
  assert.deepEqual(seedCreates(), [], 'no seed ticket was created');
  assert.deepEqual(apiCalls(), [], 'no Jira request was made at all');
});

test('a megabyte canvas name is refused and the response stays small', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'n'.repeat(1024 * 1024),
    targetUrl: 'https://example.com/',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /215 characters or fewer/);
  assert.ok(JSON.stringify(result).length < 1000, 'the raw name is not echoed');
  assert.deepEqual(apiCalls(), []);
});

// --- D102: the pin URL ceiling is refused before anything is created ---
//
// writeMetadata refuses a `pin.url` over MAX_URL_CHARS, but it runs *after*
// the seed ticket, the Done transition and the registry record exist. Left to
// that check, an over-long target URL took the canvas name and answered
// INTERNAL; a retry then answered NAME_TAKEN. The guard belongs at the top of
// createSeedTicket, before any Jira or KVS write.

const URL_PREFIX = 'https://app.example.com/portal?q=';

function canvasUrlOfLength(length) {
  return URL_PREFIX + 'a'.repeat(length - URL_PREFIX.length);
}

test('a canvas target URL over 2048 characters is refused before anything is created', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  // 2,100 characters in the query: canonicalUrl keeps it whole (no noise rule
  // touches `q`), so the URL reaching the guard is 2,133 characters.
  const targetUrl = URL_PREFIX + 'a'.repeat(2100);
  assert.ok(targetUrl.length > MAX_URL_CHARS);

  const beforeStats = kvsStats();
  const beforeKeys = kvsKeys();

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Overlong target canvas',
    targetUrl,
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR', 'not INTERNAL from the late metadata write');
  assert.equal(result.error.message, `targetUrl must be ${MAX_URL_CHARS} characters or fewer.`);
  assert.match(result.error.message, /2048 characters or fewer/);
  assert.ok(JSON.stringify(result).length < 500, 'the over-long URL is not echoed back');

  // No ticket and therefore no name claim: a refused attempt must leave nothing
  // behind for a retry to trip over.
  assert.deepEqual(seedCreates(), [], 'no seed ticket was created');
  const postCreates = apiCalls().filter(
    (entry) => entry.method === 'POST' && entry.path.startsWith('/rest/api/3/issue'),
  );
  assert.deepEqual(postCreates, [], 'no Jira issue POST was made');
  assert.deepEqual(
    apiCalls().filter((entry) => entry.method === 'PUT' && entry.path.includes('/properties/')),
    [],
    'no metadata property PUT was made',
  );

  // No registry record and no index write: the KVS store is exactly as seeded.
  const afterStats = kvsStats();
  assert.equal(afterStats.sets, beforeStats.sets, 'no KVS write happened');
  assert.equal(afterStats.deletes, beforeStats.deletes, 'no KVS delete happened');
  assert.deepEqual(kvsKeys(), beforeKeys, 'the registry and index are untouched');
  assert.equal(await readCanvasRecord('TEST-5'), null, 'no record exists at the key the seed would have taken');
});

test('a canvas target URL of exactly 2048 characters is created and stored whole', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  const targetUrl = canvasUrlOfLength(MAX_URL_CHARS);
  assert.equal(targetUrl.length, MAX_URL_CHARS, 'the fixture is the ceiling, not over it');

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Ceiling target canvas',
    targetUrl,
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, true, JSON.stringify(result.error || {}));
  assert.equal(result.data.targetUrl, targetUrl);
  assert.equal(result.data.targetUrl.length, MAX_URL_CHARS);

  const write = apiCalls().find(
    (entry) => entry.method === 'PUT' && entry.path.includes('/properties/'),
  );
  assert.ok(write, 'the seed metadata should be written');
  assert.equal(write.body.pin.url, targetUrl, 'the property carries the URL whole, not truncated');
  assert.equal(write.body.pin.url.length, MAX_URL_CHARS);

  const record = await readCanvasRecord(result.data.canvasKey);
  assert.equal(record.targetUrl, targetUrl, 'the registry record carries the URL whole');
  assert.equal(record.targetUrl.length, MAX_URL_CHARS);
});

test('the URL ceiling is off by one: 2049 characters is refused', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  const targetUrl = canvasUrlOfLength(MAX_URL_CHARS + 1);

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'One over the ceiling',
    targetUrl,
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.deepEqual(seedCreates(), [], 'the guard uses >, not >=');
});

// L-3: when the canvas record cannot be stored, the seed ticket exists but the
// canvas does not. The create must report INTERNAL and must not go on to write
// seed metadata pointing at a canvas key that has no record.
test('a failed canvas record write returns INTERNAL and writes no seed metadata (L-3)', async () => {
  await seedInstallConfig({ canvasTicketProject: 'TEST' });
  stubJira();
  setKvsFailure(['canvas:']);

  const result = await createSeedTicket({
    requester: await appRequester(),
    reporterAccountId: 'acc-1',
    canvasName: 'Unstorable canvas',
    targetUrl: 'https://example.com/',
    permittedProjects: ['TEST'],
  });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'INTERNAL');
  assert.equal(result.error.message, 'Canvas seed ticket was created but its record could not be stored.');
  const propertyWrites = apiCalls().filter(
    (entry) => entry.method === 'PUT' && entry.path.includes('/properties/'),
  );
  assert.deepEqual(propertyWrites, [], 'seed metadata must not be written after the record write fails');
});

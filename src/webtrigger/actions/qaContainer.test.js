import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { apiCalls, jsonResponse, onRequest, resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { readContainer, readWorkItem, writeContainer, writeTicket } from '../../lib/qaTickets.js';
import { qaContainer } from './qaContainer.js';

function reviewer(extra = {}) {
  return {
    sub: 'acc-qa',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['ET', 'DEV'],
    isAdmin: false,
    ...extra,
  };
}

const TYPES = {
  issueTypes: [
    { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1 },
    { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
  ],
};

let canvasKey;
let created;

beforeEach(async () => {
  resetKvs();
  resetApi();
  const canvas = await ensureCanvasRecord({ name: 'Checkout review' });
  canvasKey = canvas.record.key;
  created = 0;

  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, TYPES),
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/rest/api/3/issue?'),
    () => {
      created += 1;
      return jsonResponse(201, { key: 'ET-1', self: 'https://example/browse/ET-1' });
    },
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/properties/'),
    () => jsonResponse(204, ''),
  );
});

test('creating an epic binds the canvas to it as the round', async () => {
  const result = await qaContainer({
    canvasId: canvasKey,
    mode: 'epic',
    action: 'create',
    projectKey: 'et',
    assigneeId: 'acc-josh',
    assigneeName: 'Josh',
  }, reviewer());

  assert.equal(result.ok, true);
  assert.equal(created, 1);
  assert.equal(result.data.container.epicKey, 'ET-1');
  assert.equal(result.data.container.projectKey, 'ET');
  assert.equal(result.data.container.assigneeId, 'acc-josh');
  assert.equal(result.data.container.assigneeName, 'Josh');
  assert.equal(result.data.container.roundId, 'epic:ET-1');

  // It is stored on the canvas, so a reload consumes it rather than asking again.
  const stored = await readContainer(canvasKey);
  assert.equal(stored.epicKey, 'ET-1');
});

test('joining an existing epic inherits its assignee', async () => {
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issue/ET-7?fields='),
    () => jsonResponse(200, {
      fields: {
        summary: 'Sprint 14 QA',
        project: { key: 'ET' },
        issuetype: { name: 'Epic', hierarchyLevel: 1 },
        assignee: { accountId: 'acc-owner', displayName: 'Owner' },
      },
    }),
  );

  const result = await qaContainer({
    canvasId: canvasKey,
    mode: 'epic',
    action: 'join',
    projectKey: 'ET',
    epicKey: 'ET-7',
  }, reviewer());

  assert.equal(result.ok, true);
  assert.equal(created, 0);
  assert.equal(result.data.container.epicKey, 'ET-7');
  assert.equal(result.data.container.assigneeId, 'acc-owner');
  assert.equal(result.data.container.assigneeName, 'Owner');
});

test('joining something that is not an epic is refused', async () => {
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issue/ET-7?fields='),
    () => jsonResponse(200, {
      fields: {
        project: { key: 'ET' },
        issuetype: { name: 'Task', hierarchyLevel: 0 },
      },
    }),
  );

  const result = await qaContainer({
    canvasId: canvasKey,
    mode: 'epic',
    action: 'join',
    projectKey: 'ET',
    epicKey: 'ET-7',
  }, reviewer());

  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /not an epic/);
});

test('an epic from another project cannot be joined', async () => {
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issue/DEV-3?fields='),
    () => jsonResponse(200, {
      fields: {
        project: { key: 'DEV' },
        issuetype: { name: 'Epic', hierarchyLevel: 1 },
      },
    }),
  );

  const result = await qaContainer({
    canvasId: canvasKey,
    mode: 'epic',
    action: 'join',
    projectKey: 'ET',
    epicKey: 'DEV-3',
  }, reviewer());

  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /is in DEV/);
});

test('a project with no epic type is refused, and told what to do instead', async () => {
  resetApi();
  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, {
      issueTypes: [{ id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 }],
    }),
  );

  const result = await qaContainer({
    canvasId: canvasKey,
    mode: 'epic',
    action: 'create',
    projectKey: 'ET',
  }, reviewer());

  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /standalone tasks/);
  assert.equal(await readContainer(canvasKey), null);
});

test('project mode binds a round with no epic', async () => {
  const result = await qaContainer({
    canvasId: canvasKey,
    mode: 'project',
    projectKey: 'et',
    assigneeId: 'acc-qa',
  }, reviewer());

  assert.equal(result.ok, true);
  assert.equal(created, 0);
  assert.equal(result.data.container.mode, 'project');
  assert.equal(result.data.container.epicKey, null);
  assert.equal(result.data.container.roundId, 'project:ET');
  assert.equal(result.data.container.assigneeId, 'acc-qa');
});

test('changing the epic starts a new round and leaves the old tickets alone', async () => {
  await writeContainer(canvasKey, { mode: 'epic', epicKey: 'ET-1', projectKey: 'ET' });
  await writeTicket(canvasKey, 'https://shopify.example/checkout', {
    key: 'ET-2',
    tool: 'spelling',
    roundId: 'epic:ET-1',
  });

  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issue/ET-9?fields='),
    () => jsonResponse(200, {
      fields: {
        project: { key: 'ET' },
        issuetype: { name: 'Epic', hierarchyLevel: 1 },
      },
    }),
  );

  await qaContainer({
    canvasId: canvasKey,
    mode: 'epic',
    action: 'join',
    projectKey: 'ET',
    epicKey: 'ET-9',
  }, reviewer());

  const stored = await readContainer(canvasKey);
  assert.equal(stored.roundId, 'epic:ET-9');

  // Nothing was written to the old ticket, and it is no longer this round's.
  const work = await readWorkItem(canvasKey, 'epic:ET-9', 'https://shopify.example/checkout', 'spelling');
  assert.equal(work, null);
});

test('the epic list names the epics a reviewer could join', async () => {
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/search/jql'),
    () => jsonResponse(200, {
      issues: [{
        key: 'ET-4',
        fields: {
          summary: 'Sprint 14',
          status: { name: 'In progress', statusCategory: { name: 'In Progress' } },
          assignee: null,
        },
      }],
    }),
  );

  const result = await qaContainer({
    canvasId: canvasKey,
    op: 'list',
    projectKey: 'ET',
  }, reviewer());

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.epics.map((epic) => epic.key), ['ET-4']);
  assert.equal(result.data.epics[0].statusCategory, 'In Progress');
});

test('the pack gate applies to the container too', async () => {
  const result = await qaContainer({
    canvasId: canvasKey,
    mode: 'project',
    projectKey: 'ET',
  }, reviewer({ qaAvailable: false }));

  assert.equal(result.error.code, 'UPGRADE_REQUIRED');
});

// --- H-3: an absent or empty permittedProjects snapshot is not allow-all -----

function permissionsChecks() {
  return apiCalls().filter((call) => call.path.includes('/permissions/check'));
}

function stubCreatePermission(projectKey, projects) {
  onRequest(
    (request) => request.method === 'GET' && request.path.includes(`/rest/api/3/project/${projectKey}`),
    () => jsonResponse(200, { id: '10001', key: projectKey }),
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/permissions/check'),
    () => jsonResponse(200, {
      projectPermissions: projects.length ? [{ projects }] : [],
    }),
  );
}

function bindProject(projectKey = 'ET') {
  return {
    canvasId: canvasKey,
    mode: 'project',
    op: 'bind',
    projectKey,
  };
}

test('H-3: a project bind with an empty snapshot is refused when Jira denies CREATE_ISSUES', async () => {
  stubCreatePermission('ET', []);

  const result = await qaContainer(bindProject(), reviewer({ permittedProjects: [] }));

  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.equal(permissionsChecks().length, 1);
  assert.equal(await readContainer(canvasKey), null);
});

test('H-3: a project bind with no permittedProjects claim fails closed', async () => {
  const claims = reviewer();
  delete claims.permittedProjects;

  const result = await qaContainer(bindProject(), claims);

  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.deepEqual(permissionsChecks(), []);
  assert.equal(await readContainer(canvasKey), null);
});

test('H-3: an epic bind with an empty snapshot is refused when Jira denies CREATE_ISSUES', async () => {
  stubCreatePermission('ET', []);

  const result = await qaContainer({
    canvasId: canvasKey,
    mode: 'epic',
    op: 'bind',
    action: 'create',
    projectKey: 'ET',
  }, reviewer({ permittedProjects: [] }));

  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.equal(permissionsChecks().length, 1);
  assert.equal(created, 0);
  assert.equal(await readContainer(canvasKey), null);
});

test('H-3: a project bind with an empty snapshot succeeds when Jira grants CREATE_ISSUES', async () => {
  stubCreatePermission('ET', [10001]);

  const result = await qaContainer(bindProject(), reviewer({ permittedProjects: [] }));

  assert.equal(result.ok, true);
  assert.equal(permissionsChecks().length, 1);
  assert.equal(result.data.container.projectKey, 'ET');
});

// --- H-7: the epic list is confined to permittedProjects --------------------

function jqlCalls() {
  return apiCalls().filter(
    (call) => call.method === 'POST' && call.path.includes('/search/jql'),
  );
}

function stubEpicList() {
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/search/jql'),
    () => jsonResponse(200, {
      issues: [{
        key: 'OTHER-4',
        fields: {
          summary: 'Private sprint',
          status: { name: 'In progress', statusCategory: { name: 'In Progress' } },
          assignee: null,
        },
      }],
    }),
  );
}

function assertListDenied(result) {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  // No JQL search: epic titles must not be enumerable outside the snapshot.
  assert.deepEqual(jqlCalls(), []);
}

test('H-7: an epic list for a project outside permittedProjects is refused', async () => {
  stubEpicList();

  const result = await qaContainer({
    canvasId: canvasKey,
    op: 'list',
    projectKey: 'OTHER',
  }, reviewer());

  assertListDenied(result);
});

test('H-7: an epic list with no permittedProjects claim fails closed', async () => {
  stubEpicList();
  const claims = reviewer();
  delete claims.permittedProjects;

  const result = await qaContainer({
    canvasId: canvasKey,
    op: 'list',
    projectKey: 'ET',
  }, claims);

  assertListDenied(result);
});

test('H-7: a wildcard permittedProjects claim still allows the epic list', async () => {
  stubEpicList();

  const result = await qaContainer({
    canvasId: canvasKey,
    op: 'list',
    projectKey: 'OTHER',
  }, reviewer({ permittedProjects: '*' }));

  assert.equal(result.ok, true);
  assert.equal(result.data.projectKey, 'OTHER');
  assert.deepEqual(result.data.epics.map((epic) => epic.key), ['OTHER-4']);
  assert.equal(jqlCalls().length, 1);
});

test('H-7: a stored container in a denied project cannot be listed', async () => {
  const written = await writeContainer(canvasKey, { mode: 'project', projectKey: 'OTHER' });
  assert.equal(written, true);
  stubEpicList();

  const result = await qaContainer({
    canvasId: canvasKey,
    op: 'list',
  }, reviewer());

  assertListDenied(result);
});

test('H-7: no projectKey and no container is still BAD_REQUEST', async () => {
  stubEpicList();

  const result = await qaContainer({
    canvasId: canvasKey,
    op: 'list',
  }, reviewer());

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BAD_REQUEST');
  assert.deepEqual(jqlCalls(), []);
});

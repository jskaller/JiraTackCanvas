import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { jsonResponse, onRequest, resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { qaRaise } from './qaRaise.js';

function reviewer(extra = {}) {
  return {
    sub: 'acc-reviewer-1',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['TEST'],
    isAdmin: false,
    ...extra,
  };
}

function finding(extra = {}) {
  return {
    key: 'k1',
    rule: 'wording',
    severity: 'warning',
    target: 'p#hero',
    message: 'Differs from the reference',
    evidence: { actual: 'The page says this', expected: 'The reference says that' },
    ...extra,
  };
}

function workItem(extra = {}) {
  return {
    tool: 'copy-diff',
    toolName: 'Copy diff',
    label: 'Marketing brief',
    status: 'raised',
    raised: 1,
    accepted: 1,
    findings: [finding()],
    ...extra,
  };
}

function payload(extra = {}) {
  return {
    canvasId: 'Fixture canvas',
    pageUrl: 'https://shopify.example/pricing?utm_source=mail',
    projectKey: 'TEST',
    cycleAt: '2026-11-11T10:00:00.000Z',
    reviewerName: 'Alex',
    pinPosition: '50.0,40.0',
    work: [workItem()],
    ...extra,
  };
}

const TYPES = {
  issueTypes: [
    { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1 },
    { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
    { id: '10002', name: 'Sub-task', subtask: true, hierarchyLevel: -1 },
  ],
};

let created;
let updated;
let comments;
let createdFields;

const PREVIOUS_BODY = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'The old request' }] }],
};

beforeEach(async () => {
  resetKvs();
  resetApi();
  await ensureCanvasRecord({ name: 'Fixture canvas' });
  created = 0;
  updated = [];
  comments = [];
  createdFields = [];

  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, TYPES),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issuetypes/'),
    // No Epic Link field: fall back to `parent`, as a team-managed project does.
    () => jsonResponse(200, { fields: {} }),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('fields=summary'),
    () => jsonResponse(200, { fields: { summary: 'QA' } }),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('fields=description'),
    () => jsonResponse(200, { fields: { description: PREVIOUS_BODY } }),
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/comment'),
    () => {
      comments.push(true);
      return jsonResponse(201, { id: 'c1' });
    },
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/properties/'),
    () => jsonResponse(204, ''),
  );
  onRequest(
    (request) => request.method === 'PUT'
      && request.path.includes('/rest/api/3/issue/DEV-')
      // Issue-property writes are metadata, not ticket updates.
      && request.path.includes('overrideEditableFlag'),
    (request) => {
      updated.push(request.path);
      return jsonResponse(204, '');
    },
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/rest/api/3/issue?'),
    (request) => {
      created += 1;
      createdFields.push({ path: request.path, body: request.body });
      return jsonResponse(201, { key: `DEV-${created}`, self: `https://example/browse/DEV-${created}` });
    },
  );
});

test('the first raise creates one epic and one task per work item', async () => {
  const result = await qaRaise(payload({
    work: [workItem(), workItem({ tool: 'spelling', toolName: 'Spelling', label: '', findings: [finding({ key: 'k2' })] })],
  }), reviewer());

  assert.equal(result.ok, true);
  assert.equal(result.data.epic.created, true);
  assert.equal(result.data.epic.key, 'DEV-1');
  assert.equal(result.data.degraded, false);
  assert.deepEqual(result.data.tasks.map((task) => task.key), ['DEV-2', 'DEV-3']);
  assert.ok(result.data.tasks.every((task) => task.created === true && task.updated === false));

  // The task summary carries the page and the tool, and no count.
  const taskFields = createdFields[1].body.fields;
  assert.equal(taskFields.summary, '[/pricing] [Copy diff]: Marketing brief');
  assert.equal(taskFields.parent.key, 'DEV-1');
  assert.deepEqual(taskFields.labels, ['jiratack', 'jiratack-qa', 'jiratack-qa-copy-diff']);
});

test('raising again updates the same ticket and archives the previous body', async () => {
  const first = await qaRaise(payload(), reviewer());
  const taskKey = first.data.tasks[0].key;

  const second = await qaRaise(payload({
    work: [workItem({
      updateKey: taskKey,
      raised: 2,
      findings: [finding({ key: 'k1' }), finding({ key: 'k2' })],
    })],
  }), reviewer());

  assert.equal(second.ok, true);
  // Only the epic was created the second time round, and nothing new after it.
  assert.equal(created, 2);
  assert.equal(second.data.tasks[0].key, taskKey);
  assert.equal(second.data.tasks[0].updated, true);
  assert.equal(second.data.tasks[0].created, false);
  assert.deepEqual(updated.filter((path) => path.includes(taskKey)).length, 1);
  assert.equal(comments.length, 1);
});

test('a raise that changes nothing updates no task', async () => {
  const first = await qaRaise(payload(), reviewer());
  const taskKey = first.data.tasks[0].key;
  updated = [];

  const second = await qaRaise(payload({
    work: [workItem({ updateKey: taskKey })],
  }), reviewer());

  assert.equal(second.data.tasks[0].skipped, true);
  assert.equal(second.data.tasks[0].updated, false);
  // The epic index is still rewritten; the task is not.
  assert.deepEqual(updated.filter((path) => path.includes(taskKey)), []);
  assert.equal(comments.length, 0);
});

test('a work item whose kept set empties says so and leaves the status alone', async () => {
  const first = await qaRaise(payload(), reviewer());
  const taskKey = first.data.tasks[0].key;
  updated = [];
  comments = [];

  const second = await qaRaise(payload({
    work: [workItem({ updateKey: taskKey, raised: 0, findings: [], accepted: 1 })],
  }), reviewer());

  assert.equal(second.data.tasks[0].emptied, true);
  assert.equal(second.data.tasks[0].updated, true);
  assert.equal(updated.some((path) => path.includes('fields=')), false);
  assert.equal(comments.length, 1);
});

test('a work item with nothing kept and no ticket creates nothing', async () => {
  const result = await qaRaise(payload({
    work: [workItem({ raised: 0, findings: [], accepted: 2 })],
  }), reviewer());

  assert.equal(result.ok, true);
  assert.equal(result.data.tasks[0].key, null);
  assert.equal(result.data.tasks[0].emptied, true);
  // Only the epic.
  assert.equal(created, 1);
});

test('an update key that is not a Jira key is refused', async () => {
  const result = await qaRaise(payload({
    work: [workItem({ updateKey: 'not-a-key' })],
  }), reviewer());

  assert.equal(result.error.code, 'BAD_REQUEST');
  assert.match(result.error.message, /updateKey/);
});

test('a project outside the connection snapshot is allowed when Jira says the user can create there', async () => {
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/rest/api/3/project/TEST'),
    () => jsonResponse(200, { id: '10001', key: 'TEST' }),
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/permissions/check'),
    () => jsonResponse(200, {
      projectPermissions: [{ permission: 'CREATE_ISSUES', projects: [10001] }],
    }),
  );

  const result = await qaRaise(payload(), reviewer({ permittedProjects: ['OTHER'] }));
  assert.equal(result.ok, true);
});

test('a project Jira says the user cannot create in is refused', async () => {
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/rest/api/3/project/TEST'),
    () => jsonResponse(200, { id: '10001', key: 'TEST' }),
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/permissions/check'),
    () => jsonResponse(200, { projectPermissions: [] }),
  );

  const result = await qaRaise(payload(), reviewer({ permittedProjects: ['OTHER'] }));
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
});

test('a view token is still held to its snapshot', async () => {
  const result = await qaRaise(
    payload(),
    reviewer({ scope: 'view', permittedProjects: ['OTHER'] }),
  );
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
});

test('the pack gate and the guest exclusion still apply', async () => {
  const gated = await qaRaise(payload(), reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');

  const guest = await qaRaise(payload(), reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
});

test('a project without an epic type degrades to a task with sub-tasks', async () => {
  resetApi();
  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, {
      issueTypes: [
        { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
        { id: '10002', name: 'Sub-task', subtask: true, hierarchyLevel: -1 },
      ],
    }),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('fields=summary'),
    () => jsonResponse(200, { fields: { summary: 'QA' } }),
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/properties/'),
    () => jsonResponse(204, ''),
  );
  onRequest(
    (request) => request.method === 'PUT'
      && request.path.includes('/rest/api/3/issue/')
      && request.path.includes('overrideEditableFlag'),
    () => jsonResponse(204, ''),
  );
  created = 0;
  createdFields = [];
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/rest/api/3/issue?'),
    (request) => {
      created += 1;
      createdFields.push({ path: request.path, body: request.body });
      return jsonResponse(201, { key: `DEV-${created}`, self: 'https://example/browse' });
    },
  );

  const result = await qaRaise(payload(), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.degraded, true);
  // The container is a Task, and the work item is its Sub-task.
  assert.equal(createdFields[0].body.fields.issuetype.id, '10001');
  assert.equal(createdFields[1].body.fields.issuetype.id, '10002');
  assert.equal(createdFields[1].body.fields.parent.key, 'DEV-1');
});

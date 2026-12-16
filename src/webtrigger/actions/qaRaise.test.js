import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  apiCalls,
  beginRequestProbe,
  endRequestProbe,
  jsonResponse,
  onRequest,
  peakRequestsInFlight,
  resetApi,
  settledRequests,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { kvs, readKvs, seedKvs, setKvsQueryFailure } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { readTicket, writeContainer } from '../../lib/qaTickets.js';
import { QA_RAISE_LIMITS, projectIsAllowed, qaRaise } from './qaRaise.js';
import { MAX_URL_CHARS } from '../../shared/urlNormalize.js';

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

let CANVAS_KEY = null;

function payload(extra = {}) {
  return {
    canvasId: CANVAS_KEY,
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
let nextKey;
let updated;
let comments;
let createdFields;
let propertyWrites;
let epicBodies;

const PREVIOUS_BODY = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'The old request' }] }],
};

beforeEach(async () => {
  resetKvs();
  resetApi();
  const canvas = await ensureCanvasRecord({ name: 'Fixture canvas' });
  const canvasKey = canvas.record.key;
  CANVAS_KEY = canvasKey;
  // The container is chosen before any raise; there is no lazy epic any more.
  // It is stored against the canvas *key*, which is what a raise resolves to.
  await writeContainer(canvasKey, { mode: 'epic', epicKey: 'DEV-1', projectKey: 'TEST' });
  created = 0;
  nextKey = 1;
  updated = [];
  comments = [];
  createdFields = [];
  propertyWrites = [];
  epicBodies = [];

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
    (request) => {
      // The path names the ticket, so "no archive comment for this item" is
      // observable rather than inferred from a count.
      comments.push({ path: request.path, body: request.body });
      return jsonResponse(201, { id: 'c1' });
    },
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/properties/'),
    (request) => {
      const match = /\/issue\/([^/?]+)\/properties\//.exec(request.path);
      propertyWrites.push({
        key: match ? match[1] : null,
        body: request.body,
        position: request.body && request.body.pin && request.body.pin.position,
      });
      return jsonResponse(204, '');
    },
  );
  onRequest(
    (request) => request.method === 'PUT'
      && request.path.includes('/rest/api/3/issue/DEV-')
      // Issue-property writes are metadata, not ticket updates.
      && request.path.includes('overrideEditableFlag'),
    (request) => {
      updated.push(request.path);
      if (request.path.includes('/issue/DEV-1?')) {
        epicBodies.push(request.body);
      }
      return jsonResponse(204, '');
    },
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/rest/api/3/issue?'),
    (request) => {
      created += 1;
      nextKey += 1;
      const key = `DEV-${nextKey}`;
      createdFields.push({ path: request.path, body: request.body, key });
      return jsonResponse(201, { key, self: `https://example/browse/${key}` });
    },
  );
});

test('a raise files one task per work item, under the chosen epic', async () => {
  const result = await qaRaise(payload({
    work: [workItem(), workItem({ tool: 'spelling', toolName: 'Spelling', label: '', findings: [finding({ key: 'k2' })] })],
  }), reviewer());

  assert.equal(result.ok, true);
  // The epic was not created by the raise: it is the container already chosen.
  assert.equal(result.data.epic.created, false);
  assert.equal(result.data.epic.key, 'DEV-1');
  assert.equal(result.data.degraded, false);
  assert.deepEqual(result.data.tasks.map((task) => task.key), ['DEV-2', 'DEV-3']);
  assert.ok(result.data.tasks.every((task) => task.created === true && task.updated === false));

  // The task summary carries the page and the tool, and no count.
  const taskFields = createdFields[0].body.fields;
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
  // Nothing new was created the second time round.
  assert.equal(created, 1);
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
  // No ticket: the epic is not created by a raise.
  assert.equal(created, 0);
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

test('H-3: a token with no permittedProjects claim fails closed', async () => {
  const allowed = await projectIsAllowed('TEST', { sub: 'acc', scope: 'create' });

  assert.equal(allowed, false);
  assert.deepEqual(permissionsChecks(), []);
});

test('H-3: a non-array permittedProjects claim also fails closed', async () => {
  assert.equal(await projectIsAllowed('TEST', { sub: 'acc', scope: 'create', permittedProjects: 'TEST' }), false);
  assert.equal(await projectIsAllowed('TEST', null), false);
  assert.deepEqual(permissionsChecks(), []);
});

test('H-3: an empty snapshot goes through the live CREATE_ISSUES check', async () => {
  stubCreatePermission('TEST', [10001]);
  const claims = { sub: 'acc', scope: 'create', permittedProjects: [] };

  assert.equal(await projectIsAllowed('TEST', claims), true);
  assert.equal(permissionsChecks().length, 1);
  assert.equal(permissionsChecks()[0].method, 'POST');
  assert.deepEqual(permissionsChecks()[0].body.projectPermissions[0].permissions, ['CREATE_ISSUES']);
});

test('H-3: an empty snapshot is refused when Jira denies CREATE_ISSUES', async () => {
  stubCreatePermission('TEST', []);
  const claims = { sub: 'acc', scope: 'create', permittedProjects: [] };

  assert.equal(await projectIsAllowed('TEST', claims), false);
  assert.equal(permissionsChecks().length, 1);
});

test('H-3: an empty snapshot on a view token is still held to its list', async () => {
  const claims = { sub: 'acc', scope: 'view', permittedProjects: [] };

  assert.equal(await projectIsAllowed('TEST', claims), false);
  assert.deepEqual(permissionsChecks(), []);
});

test("H-3: a '*' claim is still allow-all without a Jira check", async () => {
  const claims = { sub: 'acc', scope: 'create', permittedProjects: '*' };

  assert.equal(await projectIsAllowed('TEST', claims), true);
  assert.deepEqual(permissionsChecks(), []);
});

test('H-3: a raise with an empty snapshot is refused when Jira denies CREATE_ISSUES', async () => {
  stubCreatePermission('TEST', []);

  const result = await qaRaise(payload(), reviewer({ permittedProjects: [] }));

  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.equal(permissionsChecks().length, 1);
  assert.equal(created, 0);
});

test('H-3: a raise with no permittedProjects claim is refused', async () => {
  const claims = reviewer();
  delete claims.permittedProjects;

  const result = await qaRaise(payload(), claims);

  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.deepEqual(permissionsChecks(), []);
  assert.equal(created, 0);
});

test('H-3: a raise with an empty snapshot succeeds when Jira grants CREATE_ISSUES', async () => {
  stubCreatePermission('TEST', [10001]);

  const result = await qaRaise(payload(), reviewer({ permittedProjects: [] }));

  assert.equal(result.ok, true);
  assert.equal(permissionsChecks().length, 1);
  assert.equal(created, 1);
});

test('the pack gate and the guest exclusion still apply', async () => {
  const gated = await qaRaise(payload(), reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');

  const guest = await qaRaise(payload(), reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
});

test('project mode files standalone tasks with no parent', async () => {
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

  const canvas = await ensureCanvasRecord({ name: 'Fixture canvas' });
  const canvasKey = canvas.record.key;
  CANVAS_KEY = canvasKey;
  await writeContainer(canvasKey, { mode: 'project', projectKey: 'TEST' });

  const result = await qaRaise(payload(), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.degraded, true);
  assert.equal(result.data.epic, null);
  assert.equal(createdFields[0].body.fields.issuetype.id, '10001');
  assert.equal(createdFields[0].body.fields.parent, undefined);
  assert.equal(createdFields[0].body.fields.project.key, 'TEST');
});

test('a raise without a container is refused rather than inventing an epic', async () => {
  resetKvs();
  await ensureCanvasRecord({ name: 'Fixture canvas' });

  const result = await qaRaise(payload(), reviewer());
  assert.equal(result.error.code, 'NO_CONTAINER');
  assert.equal(created, 0);
});

test('a raise into a different project than the container is refused', async () => {
  const result = await qaRaise(payload({ projectKey: 'OTHER' }), reviewer());
  assert.equal(result.error.code, 'CONTAINER_MISMATCH');
  assert.equal(created, 0);
});

test('the task assignee is inherited from the container', async () => {
  const canvas = await ensureCanvasRecord({ name: 'Fixture canvas' });
  const canvasKey = canvas.record.key;
  CANVAS_KEY = canvasKey;
  await writeContainer(canvasKey, {
    mode: 'epic',
    epicKey: 'DEV-1',
    projectKey: 'TEST',
    assigneeId: 'acc-qa',
  });

  await qaRaise(payload(), reviewer());
  assert.equal(createdFields[0].body.fields.assignee.accountId, 'acc-qa');
});

test('a container whose epic has been deleted is reported, not recreated', async () => {
  resetApi();
  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, TYPES),
  );
  // The container still names the epic, but Jira no longer has it.
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issue/DEV-1'),
    () => jsonResponse(404, { errorMessages: ['not found'] }),
  );

  const result = await qaRaise(payload(), reviewer());
  assert.equal(result.error.code, 'CONTAINER_MISSING');
  assert.equal(created, 0);
});

// --- M-8: bounded concurrency, payload order and the call ceiling ------------

/** The ordinal encoded in a test summary (`... : item-3`). */
function ordinalOf(summary) {
  const match = /item-(\d+)/.exec(String(summary || ''));
  return match ? Number(match[1]) : null;
}

function workItems(count) {
  return Array.from({ length: count }, (_, n) => workItem({
    tool: `tool-${n}`,
    toolName: `Tool ${n}`,
    label: `item-${n}`,
  }));
}

const PAGE_URL = 'https://shopify.example/pricing?utm_source=mail';

/** The exact record `budgetRecord` must leave in `tasks` for a refused item. */
function skippedRecord(item) {
  return {
    tool: item.tool,
    label: item.label,
    key: null,
    url: '',
    created: false,
    updated: false,
    emptied: false,
    skipped: true,
  };
}

/** The Jira calls a raise made, split by the cost the ceiling assigns them. */
function countedCallsSince(callsBefore) {
  const calls = apiCalls().slice(callsBefore);
  const creates = calls.filter((call) => call.method === 'POST' && call.path.includes('/rest/api/3/issue?'));
  const properties = calls.filter((call) => call.method === 'PUT' && call.path.includes('/properties/'));
  const descriptionReads = calls.filter((call) => call.method === 'GET' && call.path.includes('fields=description'));
  const archiveComments = calls.filter((call) => call.method === 'POST' && call.path.includes('/comment'));
  const replaces = calls.filter((call) => call.method === 'PUT'
    && call.path.includes('/rest/api/3/issue/')
    && call.path.includes('overrideEditableFlag')
    // The epic index rewrite is not a work-item call.
    && !call.path.includes('/issue/DEV-1?'));
  return {
    creates,
    properties,
    descriptionReads,
    archiveComments,
    replaces,
    // A create costs its issue plus its property write.
    counted: creates.length + properties.length,
    // An update costs the read, the comment and the replace.
    countedUpdates: descriptionReads.length + archiveComments.length + replaces.length,
  };
}

test('M-8: creates overlap, but tasks and pin offsets stay in payload order', async () => {
  const COUNT = 14;
  const work = workItems(COUNT);

  // The earlier the item, the slower its create: the first payload item answers
  // last, so a result assembled in completion order would come back reversed.
  beginRequestProbe((request) => {
    if (request.method === 'POST' && request.path.includes('/rest/api/3/issue?')) {
      const n = ordinalOf(request.body && request.body.fields && request.body.fields.summary);
      if (n !== null) return (COUNT - n) * 8;
    }
    return 0;
  });

  const result = await qaRaise(payload({ work }), reviewer());
  const peak = peakRequestsInFlight();
  const settledCreates = settledRequests()
    .filter((request) => request.method === 'POST' && request.path.includes('/rest/api/3/issue?'))
    .map((request) => ordinalOf(request.body && request.body.fields && request.body.fields.summary))
    .filter((n) => n !== null);
  endRequestProbe();

  assert.equal(result.ok, true, JSON.stringify(result.error || result));

  // More than one create really was in flight, and never more than the pool.
  assert.ok(peak > 1, `peak in flight: ${peak}`);
  assert.ok(peak <= QA_RAISE_LIMITS.concurrency, `peak in flight: ${peak}`);

  // The stub really did answer out of payload order: this test would pass
  // trivially against a serial loop, so prove the reordering happened.
  assert.equal(settledCreates.length, COUNT);
  assert.notDeepEqual(settledCreates, Array.from({ length: COUNT }, (_, n) => n));
  assert.notEqual(settledCreates[0], 0, `first create to settle: ${settledCreates[0]}`);

  // ...and the results are still in payload order.
  assert.deepEqual(result.data.tasks.map((task) => task.label), work.map((item) => item.label));
  assert.deepEqual(result.data.tasks.map((task) => task.created), work.map(() => true));

  // Each row's key is the ticket created for *that* item.
  for (const [n, task] of result.data.tasks.entries()) {
    const create = createdFields.find((entry) => ordinalOf(entry.body.fields.summary) === n);
    assert.ok(create, `no create for item-${n}`);
    assert.equal(task.key, create.key, `item-${n} task key`);
  }

  // The pin offset is the payload's create-ordinal (y + ordinal * 1.5), not the
  // order in which the creates answered.
  for (const [n, task] of result.data.tasks.entries()) {
    const write = propertyWrites.find((entry) => entry.key === task.key);
    assert.ok(write, `no metadata write for ${task.key}`);
    assert.equal(write.position, `50.0,${(40 + (n + 1) * 1.5).toFixed(1)}`, `item-${n} position`);
  }
});

test('M-8: skips, updates and creates keep their payload order and shape', async () => {
  const first = await qaRaise(payload({
    work: [
      workItem({ tool: 'tool-a', toolName: 'Tool A', label: 'item-a' }),
      workItem({ tool: 'tool-b', toolName: 'Tool B', label: 'item-b' }),
    ],
  }), reviewer());
  assert.equal(first.ok, true, JSON.stringify(first.error || first));
  const keepKey = first.data.tasks[0].key;
  const changeKey = first.data.tasks[1].key;

  const callsBefore = apiCalls().length;
  comments = [];
  updated = [];

  const second = await qaRaise(payload({
    work: [
      // Identical to the first raise: nothing to do.
      workItem({ tool: 'tool-a', toolName: 'Tool A', label: 'item-a', updateKey: keepKey }),
      // Same ticket, different kept set: replace it.
      workItem({
        tool: 'tool-b',
        toolName: 'Tool B',
        label: 'item-b',
        updateKey: changeKey,
        raised: 2,
        findings: [finding({ key: 'k1' }), finding({ key: 'k2' })],
      }),
      // Nothing kept and no ticket: nothing to file.
      workItem({ tool: 'tool-c', toolName: 'Tool C', label: 'item-c', raised: 0, findings: [], accepted: 3 }),
      // Never raised before.
      workItem({ tool: 'tool-d', toolName: 'Tool D', label: 'item-d' }),
    ],
  }), reviewer());

  assert.equal(second.ok, true, JSON.stringify(second.error || second));
  assert.deepEqual(
    second.data.tasks.map((task) => task.label),
    ['item-a', 'item-b', 'item-c', 'item-d'],
  );

  assert.deepEqual(second.data.tasks[0], {
    tool: 'tool-a',
    label: 'item-a',
    key: keepKey,
    url: '',
    created: false,
    updated: false,
    emptied: false,
    skipped: true,
  });
  assert.equal(second.data.tasks[1].key, changeKey);
  assert.equal(second.data.tasks[1].updated, true);
  assert.equal(second.data.tasks[1].created, false);
  assert.equal(second.data.tasks[1].skipped, false);
  assert.deepEqual(second.data.tasks[2], {
    tool: 'tool-c',
    label: 'item-c',
    key: null,
    url: '',
    created: false,
    updated: false,
    emptied: true,
    skipped: true,
  });
  assert.equal(second.data.tasks[3].created, true);
  assert.equal(second.data.tasks[3].updated, false);

  // The unchanged item caused no Jira call at all...
  const newCalls = apiCalls().slice(callsBefore);
  assert.deepEqual(newCalls.filter((call) => call.path.includes(keepKey)), []);
  // ...while the changed one made exactly its replace and one archived comment.
  assert.equal(comments.length, 1);
  assert.equal(updated.filter((path) => path.includes(changeKey)).length, 1);
});

test('M-8: a low call ceiling reserves whole items and cannot be overshot', async () => {
  const original = QA_RAISE_LIMITS.callBudget;
  QA_RAISE_LIMITS.callBudget = 5;
  try {
    const callsBefore = apiCalls().length;
    const work = workItems(4);
    const result = await qaRaise(payload({ work }), reviewer());
    const counted = countedCallsSince(callsBefore);

    assert.equal(result.ok, true, JSON.stringify(result.error || result));

    // The ceiling is a ceiling: four in-flight items each checking a stale
    // count and reserving one call would have overshot. A create reserves its
    // worst case of three, so exactly one fits in five (a second would need 6).
    assert.equal(counted.creates.length, 1, `creates issued: ${counted.creates.length}`);
    assert.equal(counted.properties.length, 1, `property writes: ${counted.properties.length}`);
    assert.ok(counted.counted <= QA_RAISE_LIMITS.callBudget,
      `counted create calls: ${counted.counted} for a ceiling of ${QA_RAISE_LIMITS.callBudget}`);
    assert.equal(result.data.warning, 'raise-capped');

    // The first item completed...
    assert.deepEqual(result.data.tasks.map((task) => task.created), [true, false, false, false]);
    assert.ok(result.data.tasks[0].key);
    // ...and no create escaped for the refused ones.
    assert.deepEqual(
      createdFields.map((entry) => entry.body.fields.summary),
      work.slice(0, 1).map((item) => `[/pricing] [${item.toolName}]: ${item.label}`),
    );

    // The refused items are reported, with the reason a UI can render.
    assert.deepEqual(
      result.data.failed.map((failure) => failure.label).sort(),
      ['item-1', 'item-2', 'item-3'],
    );
    for (const failure of result.data.failed) {
      assert.deepEqual(failure, {
        tool: `tool-${failure.label.slice('item-'.length)}`,
        label: failure.label,
        status: null,
        detail: 'the raise reached its call ceiling',
        budget: true,
      });
    }

    // The response is not sparse: every payload slot has a record, and the two
    // refused slots are skipped records a renderer can show. (`every` and
    // `filter` both skip holes, so the index count is the real check.)
    assert.equal(result.data.tasks.length, work.length);
    assert.equal(Object.keys(result.data.tasks).length, work.length,
      `sparse tasks: ${JSON.stringify(result.data.tasks)}`);
    assert.ok(result.data.tasks.every((task) => task && typeof task === 'object'),
      `tasks: ${JSON.stringify(result.data.tasks)}`);
    assert.deepEqual(result.data.tasks[2], skippedRecord(work[2]));
    assert.deepEqual(result.data.tasks[3], skippedRecord(work[3]));
    assert.deepEqual(result.data.tasks.map((task) => task.label), work.map((item) => item.label));
  } finally {
    QA_RAISE_LIMITS.callBudget = original;
  }
});

test('M-8: a ceiling exactly equal to the demand completes every item with no warning', async () => {
  const original = QA_RAISE_LIMITS.callBudget;
  // Four creates, four reserved calls each (issue, reporter retry, property,
  // property retry). The boundary is allowed: `>` not `>=`, so a budget of
  // exactly sixteen admits all four.
  QA_RAISE_LIMITS.callBudget = 16;
  try {
    const callsBefore = apiCalls().length;
    const work = workItems(4);
    const result = await qaRaise(payload({ work }), reviewer());
    const counted = countedCallsSince(callsBefore);

    assert.equal(result.ok, true, JSON.stringify(result.error || result));
    // The reservation is the worst case (sixteen); a happy create actually
    // issues two Jira calls, so the measured count is eight.
    assert.equal(counted.counted, 8,
      `counted calls: ${counted.counted} for a ceiling of ${QA_RAISE_LIMITS.callBudget}`);
    assert.deepEqual(result.data.failed, []);
    assert.equal('warning' in result.data, false, `warning: ${result.data.warning}`);
    assert.deepEqual(result.data.tasks.map((task) => task.created), work.map(() => true));
    assert.ok(result.data.tasks.every((task) => task.skipped === false));
  } finally {
    QA_RAISE_LIMITS.callBudget = original;
  }
});

test('M-8: an update reserves read, comment and replace before it writes anything', async () => {
  // Three tickets to update. The first raise is uncapped.
  const work = workItems(3);
  const first = await qaRaise(payload({ work }), reviewer());
  assert.equal(first.ok, true, JSON.stringify(first.error || first));
  const keys = first.data.tasks.map((task) => task.key);
  assert.equal(keys.length, 3);
  assert.ok(keys.every(Boolean), `keys: ${JSON.stringify(keys)}`);

  const hashBefore = [];
  for (const key of keys) {
    const row = await readTicket(CANVAS_KEY, PAGE_URL, key);
    assert.ok(row, `no KVS row for ${key}`);
    hashBefore.push(row.bodyHash);
  }

  comments = [];
  updated = [];

  const original = QA_RAISE_LIMITS.callBudget;
  // One update costs three calls, so exactly one fits; the second reservation
  // of three would reach six.
  QA_RAISE_LIMITS.callBudget = 4;
  let second;
  let counted;
  try {
    const callsBefore = apiCalls().length;
    second = await qaRaise(payload({
      work: work.map((item, i) => workItem({
        tool: item.tool,
        toolName: item.toolName,
        label: item.label,
        updateKey: keys[i],
        raised: 2,
        findings: [finding({ key: 'k1' }), finding({ key: 'k2' })],
      })),
    }), reviewer());
    counted = countedCallsSince(callsBefore);
  } finally {
    QA_RAISE_LIMITS.callBudget = original;
  }

  assert.equal(second.ok, true, JSON.stringify(second.error || second));

  // Exactly one item did all three of its calls, and stayed within the ceiling.
  assert.equal(counted.descriptionReads.length, 1, `description reads: ${counted.descriptionReads.length}`);
  assert.equal(counted.archiveComments.length, 1, `comments: ${counted.archiveComments.length}`);
  assert.equal(counted.replaces.length, 1, `replaces: ${counted.replaces.length}`);
  assert.ok(counted.countedUpdates <= QA_RAISE_LIMITS.callBudget,
    `counted update calls: ${counted.countedUpdates} for a ceiling of ${QA_RAISE_LIMITS.callBudget}`);
  assert.equal(second.data.warning, 'raise-capped');

  // The first item was replaced; the other two were refused before any write.
  assert.equal(second.data.tasks[0].updated, true);
  assert.equal(second.data.tasks[0].key, keys[0]);
  assert.deepEqual(second.data.tasks[1], skippedRecord(work[1]));
  assert.deepEqual(second.data.tasks[2], skippedRecord(work[2]));
  assert.equal(second.data.tasks.length, 3);
  assert.equal(Object.keys(second.data.tasks).length, 3,
    `sparse tasks: ${JSON.stringify(second.data.tasks)}`);

  assert.deepEqual(
    second.data.failed.map((failure) => failure.label).sort(),
    ['item-1', 'item-2'],
  );
  assert.ok(second.data.failed.every((failure) => failure.budget === true));

  // No "Superseded" comment for a refused item: the reservation is taken
  // *before* the archive comment, so a refusal cannot orphan one.
  assert.equal(comments.length, 1);
  assert.ok(comments[0].path.includes(keys[0]), `comment path: ${comments[0].path}`);
  assert.match(JSON.stringify(comments[0].body), /Superseded/);
  for (const key of keys.slice(1)) {
    assert.deepEqual(
      comments.filter((comment) => comment.path.includes(key)),
      [],
      `an archive comment was written for refused ${key}`,
    );
  }

  // ...and the refused items' bodies are untouched, in Jira and in KVS.
  assert.deepEqual(
    updated.filter((path) => keys.slice(1).some((key) => path.includes(`${key}?`))),
    [],
    'a refused item was replaced',
  );
  assert.deepEqual(
    counted.descriptionReads.filter((call) => keys.slice(1).some((key) => call.path.includes(`${key}?`))),
    [],
    'a refused item had its description read',
  );
  for (const key of keys.slice(1)) {
    const row = await readTicket(CANVAS_KEY, PAGE_URL, key);
    assert.ok(row, `KVS row for ${key} disappeared`);
    assert.equal(row.bodyHash, hashBefore[keys.indexOf(key)], `bodyHash changed for refused ${key}`);
    assert.equal(row.label, work[keys.indexOf(key)].label);
  }
  const updatedRow = await readTicket(CANVAS_KEY, PAGE_URL, keys[0]);
  assert.notEqual(updatedRow.bodyHash, hashBefore[0], 'the completed item was not re-hashed');
});

// --- M-9: the epic index is a projection under a per-epic lock --------------

test('M-9: two raises in flight against one epic both survive in the index', async () => {
  const alpha = workItem({ tool: 'tool-alpha', toolName: 'Tool Alpha', label: 'alpha' });
  const beta = workItem({
    tool: 'tool-beta',
    toolName: 'Tool Beta',
    label: 'beta',
    findings: [finding({ key: 'k-beta' })],
  });

  // Alpha creates at once; beta's create is held 40 ms, so alpha's index read
  // happens while beta's row does not exist yet. Alpha's rewrite response is
  // then held 80 ms, so on a lockless implementation beta's complete list is
  // written first and alpha's stale list lands last, dropping beta.
  beginRequestProbe((request) => {
    if (request.method === 'POST' && request.path.includes('/rest/api/3/issue?')) {
      const summary = String((request.body && request.body.fields && request.body.fields.summary) || '');
      return summary.includes('beta') ? 40 : 0;
    }
    if (request.method === 'PUT' && request.path.includes('/issue/DEV-1?')) {
      const text = JSON.stringify(request.body || {});
      return text.includes('beta') ? 0 : 80;
    }
    return 0;
  });

  const [a, b] = await Promise.all([
    qaRaise(payload({ work: [alpha], reviewerName: 'Alex' }), reviewer()),
    qaRaise(payload({ work: [beta], reviewerName: 'Sam' }), reviewer()),
  ]);
  endRequestProbe();

  assert.equal(a.ok, true, JSON.stringify(a.error || a));
  assert.equal(b.ok, true, JSON.stringify(b.error || b));
  const aKey = a.data.tasks[0].key;
  const bKey = b.data.tasks[0].key;
  assert.ok(aKey, 'alpha was not created');
  assert.ok(bKey, 'beta was not created');
  assert.notEqual(aKey, bKey);

  // The final rewrite is the epic description the reader sees: it must name
  // both raises, whichever finished last.
  assert.ok(epicBodies.length >= 1, 'no epic rewrite happened');
  const final = JSON.stringify(epicBodies[epicBodies.length - 1]);
  assert.ok(final.includes(aKey), `final index missing ${aKey}: ${final}`);
  assert.ok(final.includes(bKey), `final index missing ${bKey}: ${final}`);

  // Both tickets exist, and the lock was released.
  assert.ok(propertyWrites.some((write) => write.key === aKey));
  assert.ok(propertyWrites.some((write) => write.key === bKey));
  assert.equal(readKvs('qaEpicIndex:DEV-1'), undefined);
});

test('M-9: a lock held by someone else defers the index without failing the raise', async () => {
  // The other invocation's lock, with a token this raise does not own.
  const foreignLock = { token: 'held-by-someone-else', expiresAt: Date.now() + 60_000 };
  seedKvs({ 'qaEpicIndex:DEV-1': foreignLock });

  const result = await qaRaise(payload({
    work: [workItem({ tool: 'tool-x', toolName: 'Tool X', label: 'item-x' })],
  }), reviewer());

  assert.equal(result.ok, true, JSON.stringify(result.error || result));
  assert.equal(result.data.tasks[0].created, true);
  assert.ok(result.data.tasks[0].key, 'the ticket was not created');

  // The index was left to the next raise, and the holder's lock was not
  // deleted: a deferred display is better than a failed raise.
  assert.deepEqual(epicBodies, []);
  assert.deepEqual(readKvs('qaEpicIndex:DEV-1'), foreignLock);
  assert.ok(propertyWrites.some((write) => write.key === result.data.tasks[0].key));
});

// --- RC-9: QA page URLs over MAX_URL_CHARS are refused up front ---

test('RC-9: a qaRaise pageUrl over MAX_URL_CHARS is VALIDATION_ERROR and creates nothing', async () => {
  const overlong = `https://shopify.example/${'a'.repeat(MAX_URL_CHARS + 1)}`;
  assert.ok(overlong.length > MAX_URL_CHARS);

  const result = await qaRaise(payload({ pageUrl: overlong }), reviewer());

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, new RegExp(`${MAX_URL_CHARS} characters or fewer`));
  assert.equal(created, 0, 'no task ticket was created');
  assert.deepEqual(epicBodies, [], 'the epic was not updated');
  assert.deepEqual(propertyWrites, []);
});

// --- RD-2/RA-8: a failed work-list read defers the epic rewrite ---

test('RA-8: a failed canvas ticket read defers the epic rewrite instead of writing an empty index', async () => {
  setKvsQueryFailure(['qaWork:']);

  const result = await qaRaise(payload({
    work: [workItem({ tool: 'tool-y', toolName: 'Tool Y', label: 'item-y' })],
  }), reviewer());

  assert.equal(result.ok, true, JSON.stringify(result.error || result));
  assert.equal(result.data.tasks[0].created, true, 'the task ticket was still filed');
  assert.deepEqual(epicBodies, [], 'no empty epic index was written');
  assert.equal(readKvs('qaEpicIndex:DEV-1'), undefined, 'the lock was released after the error');
  assert.ok(propertyWrites.some((write) => write.key === result.data.tasks[0].key));
});

test('RD-2/RA-8: the epic index lock asks for a 30 s lease', async () => {
  const realSet = kvs.set;
  const leases = {};
  kvs.set = async (key, value, options) => {
    if (String(key).startsWith('qaEpicIndex:')) leases[key] = options && options.ttl;
    return realSet(key, value, options);
  };
  try {
    const result = await qaRaise(payload({
      work: [workItem({ tool: 'tool-ttl', toolName: 'Tool TTL', label: 'ttl' })],
    }), reviewer());
    assert.equal(result.ok, true, JSON.stringify(result.error || result));
  } finally {
    kvs.set = realSet;
  }
  assert.deepEqual(leases['qaEpicIndex:DEV-1'], { value: 30, unit: 'SECONDS' });
});

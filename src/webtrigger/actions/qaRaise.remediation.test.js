/**
 * Regression tests for the third review round of the QA raise action:
 *
 *  - C1  a failed work item used to leave a hole in `tasks`; the hole
 *        serialises to `null` and the panel dereferences `task.key`.
 *  - W1  a create's worst case is four Jira calls (issue, reporter-less retry,
 *        property write, property retry), not three.
 *  - W2  two work items naming one `updateKey` must not interleave their
 *        read -> archive comment -> replace cycles.
 *
 * These live beside the main harness rather than inside it because they need a
 * stateful description stub (a replace changes what the next read sees) and a
 * call trace (the order of the three calls is the contract).
 */

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { readKvs, resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { apiCalls, jsonResponse, onRequest, resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { readTicket, writeContainer, writeTicket } from '../../lib/qaTickets.js';
import { QA_RAISE_LIMITS, qaRaise } from './qaRaise.js';

// --- fixture ---------------------------------------------------------------

const PAGE_URL = 'https://shopify.example/pricing?utm_source=mail';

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

function workItems(count) {
  return Array.from({ length: count }, (_, n) => workItem({
    tool: `tool-${n}`,
    toolName: `Tool ${n}`,
    label: `item-${n}`,
    findings: [finding({ key: `k-${n}` })],
  }));
}

let CANVAS_KEY = null;

function payload(extra = {}) {
  return {
    canvasId: CANVAS_KEY,
    pageUrl: PAGE_URL,
    projectKey: 'TEST',
    cycleAt: '2026-11-11T10:00:00.000Z',
    reviewerName: 'Alex',
    pinPosition: '50.0,40.0',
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

const PREVIOUS_BODY = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'The old request' }] }],
};

// Per-test knobs, read by the handlers at request time.
let nextKey;
let created;            // creates issued, in issue order
let descriptions;       // issue key -> current ADF description
let reads;              // every description read, in order, with what it returned
let trace;              // work-item calls, in order: read / comment / replace
let failCreate;         // [{ needle, status }] matched against the summary
let failReplace;        // Map key -> status
let rejectReporter;     // when true, a create carrying a reporter is refused 400
let propertyFailures;   // Map key -> remaining 500s before success
let epicBodies;

function keyOf(path) {
  const match = /\/rest\/api\/3\/issue\/([^/?]+)/.exec(String(path || ''));
  return match ? match[1] : null;
}

function textOf(adf) {
  return JSON.stringify(adf || {});
}

beforeEach(async () => {
  resetKvs();
  resetApi();
  const canvas = await ensureCanvasRecord({ name: 'Fixture canvas' });
  CANVAS_KEY = canvas.record.key;
  await writeContainer(CANVAS_KEY, { mode: 'epic', epicKey: 'DEV-1', projectKey: 'TEST' });

  nextKey = 1;
  created = [];
  descriptions = new Map();
  reads = [];
  trace = [];
  failCreate = [];
  failReplace = new Map();
  rejectReporter = false;
  propertyFailures = new Map();
  epicBodies = [];

  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, TYPES),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issuetypes/'),
    () => jsonResponse(200, { fields: {} }),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('fields=summary'),
    () => jsonResponse(200, { fields: { summary: 'QA' } }),
  );
  // Stateful: a replace changes what the *next* read returns, which is the only
  // way "the second item superseded the first item's body" is observable.
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('fields=description'),
    (request) => {
      const key = keyOf(request.path);
      const body = descriptions.has(key) ? descriptions.get(key) : PREVIOUS_BODY;
      reads.push({ key, body });
      trace.push({ type: 'read', key, body });
      return jsonResponse(200, { fields: { description: body } });
    },
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/comment'),
    (request) => {
      trace.push({ type: 'comment', key: keyOf(request.path), body: request.body && request.body.body });
      return jsonResponse(201, { id: 'c1' });
    },
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/properties/'),
    (request) => {
      const key = keyOf(request.path);
      const remaining = propertyFailures.get(key) || 0;
      if (remaining > 0) {
        propertyFailures.set(key, remaining - 1);
        return jsonResponse(500, { errorMessages: ['property write refused'] });
      }
      return jsonResponse(204, '');
    },
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/rest/api/3/issue/'),
    (request) => {
      const key = keyOf(request.path);
      if (key === 'DEV-1') {
        epicBodies.push(request.body);
        return jsonResponse(204, '');
      }
      const status = failReplace.get(key);
      if (status) {
        trace.push({ type: 'replace-failed', key, status });
        return jsonResponse(status, { errorMessages: ['replace refused'] });
      }
      const description = request.body && request.body.fields && request.body.fields.description;
      descriptions.set(key, description);
      trace.push({ type: 'replace', key, body: { fields: { description } } });
      return jsonResponse(204, '');
    },
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/rest/api/3/issue?'),
    (request) => {
      const fields = (request.body && request.body.fields) || {};
      const summary = String(fields.summary || '');
      for (const rule of failCreate) {
        if (summary.includes(rule.needle)) {
          return jsonResponse(rule.status, { errorMessages: ['create refused'] });
        }
      }
      if (rejectReporter && fields.reporter) {
        return jsonResponse(400, { errorMessages: ['reporter cannot be set'] });
      }
      nextKey += 1;
      const key = `DEV-${nextKey}`;
      created.push({ key, fields, hadReporter: Boolean(fields.reporter) });
      return jsonResponse(201, { key, self: `https://example/browse/${key}` });
    },
  );
});

// --- helpers ---------------------------------------------------------------

/** The exact record a refused or failed item must leave in `tasks`. */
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

/**
 * The response as the panel receives it. `postAction` in the bookmarklet reads
 * `body.data` from `response.json()`, and the wire body is JSON: a hole in an
 * array arrives as `null` — which is exactly how C1 reached the panel as
 * `Cannot read properties of null (reading 'key')`.
 */
function acrossBridge(result) {
  return JSON.parse(JSON.stringify(result.data));
}

/**
 * The panel's own loop (`src/bookmarklet/qa.js`, `submitRaise`). `qa.js` builds
 * DOM on construction and has no test harness, so the statement that threw is
 * reproduced here over the real payload rather than the module being driven.
 */
function panelTaskLoop(body) {
  const tasks = (body && body.tasks) || [];
  const keys = [];
  tasks.forEach((task) => {
    if (!task.key) return;
    keys.push(task.key);
  });
  return keys;
}

function workCallsSince(index) {
  const calls = apiCalls().slice(index);
  return {
    creates: calls.filter((call) => call.method === 'POST' && call.path.includes('/rest/api/3/issue?')),
    properties: calls.filter((call) => call.method === 'PUT' && call.path.includes('/properties/')),
    descriptionReads: calls.filter((call) => call.method === 'GET' && call.path.includes('fields=description')),
    comments: calls.filter((call) => call.method === 'POST' && call.path.includes('/comment')),
    replaces: calls.filter((call) => call.method === 'PUT'
      && call.path.includes('/rest/api/3/issue/')
      && !call.path.includes('/issue/DEV-1?')),
  };
}

// --- C1: a failed item must not leave a hole --------------------------------

test('C1: a create that fails mid-list leaves a task for every work item and no hole', async () => {
  const work = workItems(3);
  // The middle item's create is refused; its neighbours are fine.
  failCreate = [{ needle: 'item-1', status: 500 }];

  const result = await qaRaise(payload({ work }), reviewer());

  assert.equal(result.ok, true, JSON.stringify(result.error || result));
  // One record per payload slot. `every`/`filter` skip holes, so the index
  // count is the real check: three slots, three own keys.
  assert.equal(result.data.tasks.length, work.length);
  assert.equal(Object.keys(result.data.tasks).length, work.length,
    `sparse tasks: ${JSON.stringify(result.data.tasks)}`);
  // ...and none of them becomes `null` on the way to the panel.
  const serialised = JSON.parse(JSON.stringify(result.data.tasks));
  assert.equal(serialised.length, work.length);
  assert.deepEqual(serialised.filter((task) => task === null), [],
    `null task in the serialised response: ${JSON.stringify(serialised)}`);

  // The failed item's task is the skipped record, not a hole and not a success.
  assert.deepEqual(result.data.tasks[1], skippedRecord(work[1]));

  // Its neighbours still filed, under their own keys.
  assert.equal(result.data.tasks[0].created, true);
  assert.equal(result.data.tasks[2].created, true);
  assert.ok(result.data.tasks[0].key);
  assert.ok(result.data.tasks[2].key);
  assert.notEqual(result.data.tasks[0].key, result.data.tasks[2].key);
  assert.deepEqual(
    created.map((entry) => entry.fields.summary).sort(),
    ['[/pricing] [Tool 0]: item-0', '[/pricing] [Tool 2]: item-2'].sort(),
  );

  // The failure is reported once, with the status the UI can render.
  assert.equal(result.data.failed.length, 1);
  assert.equal(result.data.failed[0].label, 'item-1');
  assert.equal(result.data.failed[0].status, 500);
  assert.match(String(result.data.failed[0].detail), /create refused/);

  // A single failed item is not a capped raise.
  assert.equal('warning' in result.data, false, `warning: ${result.data.warning}`);
});

test('C1: the panel task loop does not throw on a raise with a failed create', async () => {
  const work = workItems(3);
  failCreate = [{ needle: 'item-1', status: 500 }];

  const result = await qaRaise(payload({ work }), reviewer());
  assert.equal(result.ok, true, JSON.stringify(result.error || result));

  const body = acrossBridge(result);
  // Every entry is an object that has a `key` property, null included: the
  // panel reads `task.key` before any other field.
  for (const [n, task] of body.tasks.entries()) {
    assert.notEqual(task, null, `tasks[${n}] is null`);
    assert.equal(Object.prototype.hasOwnProperty.call(task, 'key'), true,
      `tasks[${n}] has no key property: ${JSON.stringify(task)}`);
  }
  // The panel's dereference itself.
  let keys;
  assert.doesNotThrow(() => { keys = panelTaskLoop(body); });
  assert.equal(keys.length, 2, `keys: ${JSON.stringify(keys)}`);
  // The created/updated counters the panel renders are also safe.
  assert.doesNotThrow(() => { body.tasks.filter((task) => task.created).length; });
});

test('C1: an update refused with 403 leaves a task for that item and spares its neighbour', async () => {
  // A ticket this page already filed, so the item takes the update path.
  await writeTicket(CANVAS_KEY, PAGE_URL, {
    key: 'DEV-700',
    tool: 'tool-0',
    label: 'item-0',
    bodyHash: 'seeded-hash',
    roundId: 'epic:DEV-1',
  });

  failReplace = new Map([['DEV-700', 403]]);
  const work = [
    workItem({ tool: 'tool-0', toolName: 'Tool 0', label: 'item-0', updateKey: 'DEV-700', raised: 2 }),
    workItem({ tool: 'tool-9', toolName: 'Tool 9', label: 'item-9' }),
  ];

  const result = await qaRaise(payload({ work }), reviewer());

  assert.equal(result.ok, true, JSON.stringify(result.error || result));
  assert.equal(Object.keys(result.data.tasks).length, work.length,
    `sparse tasks: ${JSON.stringify(result.data.tasks)}`);
  assert.deepEqual(result.data.tasks[0], skippedRecord(work[0]));
  assert.equal(result.data.failed.length, 1);
  assert.equal(result.data.failed[0].label, 'item-0');
  assert.equal(result.data.failed[0].status, 403);

  // The neighbour was created, and the refused ticket's row was not rewritten.
  assert.equal(result.data.tasks[1].created, true);
  assert.ok(result.data.tasks[1].key);
  const row = await readTicket(CANVAS_KEY, PAGE_URL, 'DEV-700');
  assert.equal(row.bodyHash, 'seeded-hash');
  assert.equal('warning' in result.data, false, `warning: ${result.data.warning}`);

  // The panel loop survives this shape too.
  const body = acrossBridge(result);
  assert.doesNotThrow(() => { panelTaskLoop(body); });
});

// --- W1: a create's reservation covers the reporter and property retries -----

test('W1: a create with a rejected reporter and a failed property write costs exactly four', async () => {
  rejectReporter = true;                    // the create POST is repeated without a reporter
  propertyFailures = new Map([['DEV-2', 1]]); // the property write is retried once

  const original = QA_RAISE_LIMITS.callBudget;
  QA_RAISE_LIMITS.callBudget = 4;           // exactly the reserved worst case
  let result;
  let counted;
  try {
    const before = apiCalls().length;
    result = await qaRaise(payload({ work: workItems(1) }), reviewer());
    counted = workCallsSince(before);
  } finally {
    QA_RAISE_LIMITS.callBudget = original;
  }

  assert.equal(result.ok, true, JSON.stringify(result.error || result));
  // Two creates (with and without the reporter) and two property writes.
  assert.equal(counted.creates.length, 2, 'the reporter-less retry did not happen');
  assert.equal(counted.properties.length, 2, 'the property retry did not happen');
  assert.deepEqual(counted.creates.map((call) => Boolean(call.body.fields.reporter)), [true, false]);
  assert.equal(counted.creates.length + counted.properties.length, 4);
  assert.ok(counted.creates.length + counted.properties.length <= QA_RAISE_LIMITS.callBudget,
    `counted ${counted.creates.length + counted.properties.length} for a ceiling of ${QA_RAISE_LIMITS.callBudget}`);

  // A worst-case create that fits the reservation still files.
  assert.equal(result.data.tasks[0].created, true);
  assert.ok(result.data.tasks[0].key);
  assert.deepEqual(result.data.failed, []);
  assert.equal('warning' in result.data, false, `warning: ${result.data.warning}`);
});

test('W1: a ceiling of three refuses the four-call create instead of overshooting', async () => {
  rejectReporter = true;

  const original = QA_RAISE_LIMITS.callBudget;
  QA_RAISE_LIMITS.callBudget = 3;
  let result;
  let counted;
  try {
    const before = apiCalls().length;
    result = await qaRaise(payload({ work: workItems(2) }), reviewer());
    counted = workCallsSince(before);
  } finally {
    QA_RAISE_LIMITS.callBudget = original;
  }

  assert.equal(result.ok, true, JSON.stringify(result.error || result));
  // A three-call reservation would have admitted the item and then spent four.
  const spent = counted.creates.length + counted.properties.length;
  assert.ok(spent <= 3, `overshot the ceiling: ${spent} work-item calls for 3`);
  assert.equal(counted.creates.length, 0, 'a create started for a refused item');
  assert.equal(counted.properties.length, 0, 'a property write started for a refused item');
  assert.equal(result.data.warning, 'raise-capped');
  assert.deepEqual(result.data.tasks.map((task) => task.key), [null, null]);
  assert.deepEqual(
    result.data.failed.map((failure) => failure.budget),
    [true, true],
  );
});

// --- W2: two items naming one updateKey are serialised ----------------------

test('W2: two items on one ticket archive each body they actually supersede', async () => {
  await writeTicket(CANVAS_KEY, PAGE_URL, {
    key: 'DEV-500',
    tool: 'copy-diff',
    label: 'seeded',
    bodyHash: 'seeded-hash',
    roundId: 'epic:DEV-1',
  });

  const alpha = workItem({
    tool: 'copy-diff',
    toolName: 'Copy diff',
    label: 'alpha',
    updateKey: 'DEV-500',
    raised: 2,
    findings: [finding({
      key: 'alpha-1',
      target: 'p#alpha',
      message: 'ALPHA-MARKER-found',
      // copy-diff renders the evidence, not the message: this is the text the
      // ticket body (and therefore the archive comment) carries.
      evidence: { actual: 'ALPHA-MARKER-actual', expected: 'ALPHA-MARKER-expected' },
    })],
  });
  const beta = workItem({
    tool: 'copy-diff',
    toolName: 'Copy diff',
    label: 'beta',
    updateKey: 'DEV-500',
    raised: 3,
    findings: [finding({
      key: 'beta-1',
      target: 'p#beta',
      message: 'BETA-MARKER-found',
      evidence: { actual: 'BETA-MARKER-actual', expected: 'BETA-MARKER-expected' },
    })],
  });

  const result = await qaRaise(payload({ work: [alpha, beta] }), reviewer());

  assert.equal(result.ok, true, JSON.stringify(result.error || result));
  assert.equal(result.data.tasks.length, 2);
  assert.equal(Object.keys(result.data.tasks).length, 2, 'sparse tasks');
  assert.deepEqual(result.data.tasks.map((task) => task.updated), [true, true]);
  assert.deepEqual(result.data.tasks.map((task) => task.created), [false, false]);
  assert.deepEqual(result.data.tasks.map((task) => task.key), ['DEV-500', 'DEV-500']);

  // One lane: read -> comment -> replace, twice, never interleaved.
  const laneTrace = trace.filter((event) => event.key === 'DEV-500');
  assert.deepEqual(laneTrace.map((event) => event.type),
    ['read', 'comment', 'replace', 'read', 'comment', 'replace'],
    `trace: ${JSON.stringify(laneTrace.map((event) => ({ ...event, body: undefined })))}`);

  // The two reads did not both return the pre-raise body: the second saw the
  // body the first wrote.
  assert.equal(textOf(reads[0].body).includes('The old request'), true);
  assert.equal(textOf(reads[1].body).includes('The old request'), false,
    `the second read still saw the old body: ${textOf(reads[1].body)}`);
  assert.equal(textOf(reads[1].body).includes('ALPHA-MARKER'), true,
    `the second read did not see the first item's body: ${textOf(reads[1].body)}`);

  // Each comment is the body it actually superseded, and there is one per replace.
  const comments = laneTrace.filter((event) => event.type === 'comment');
  assert.equal(comments.length, 2, `archive comments: ${comments.length}`);
  assert.equal(textOf(comments[0].body).includes('The old request'), true,
    `first comment superseded the wrong body: ${textOf(comments[0].body)}`);
  assert.equal(textOf(comments[1].body).includes('ALPHA-MARKER'), true,
    `second comment superseded the wrong body: ${textOf(comments[1].body)}`);
  assert.equal(textOf(comments[1].body).includes('The old request'), false,
    `second comment archived the pre-raise body again: ${textOf(comments[1].body)}`);

  // The ticket ends on the second item's body...
  assert.equal(textOf(descriptions.get('DEV-500')).includes('BETA-MARKER'), true);
  assert.equal(textOf(descriptions.get('DEV-500')).includes('ALPHA-MARKER'), false);

  // ...and the KVS row carries the second item's hash. The hash is not exported,
  // so observe it: the same item raised against another ticket writes it.
  const finalRow = await readTicket(CANVAS_KEY, PAGE_URL, 'DEV-500');
  assert.ok(finalRow, 'no KVS row for DEV-500');
  assert.notEqual(finalRow.bodyHash, 'seeded-hash');
  assert.equal(finalRow.label, 'beta');

  await writeTicket(CANVAS_KEY, PAGE_URL, {
    key: 'DEV-601', tool: 'copy-diff', label: 'seed', bodyHash: 'x', roundId: 'epic:DEV-1',
  });
  await qaRaise(payload({ work: [{ ...alpha, updateKey: 'DEV-601' }] }), reviewer());
  const alphaRow = await readTicket(CANVAS_KEY, PAGE_URL, 'DEV-601');
  await writeTicket(CANVAS_KEY, PAGE_URL, {
    key: 'DEV-602', tool: 'copy-diff', label: 'seed', bodyHash: 'x', roundId: 'epic:DEV-1',
  });
  await qaRaise(payload({ work: [{ ...beta, updateKey: 'DEV-602' }] }), reviewer());
  const betaRow = await readTicket(CANVAS_KEY, PAGE_URL, 'DEV-602');

  assert.ok(alphaRow && betaRow, 'the hash probes did not run');
  assert.notEqual(alphaRow.bodyHash, betaRow.bodyHash, 'the two items hash the same');
  assert.equal(finalRow.bodyHash, betaRow.bodyHash,
    `the row kept ${finalRow.bodyHash}, not the second item's ${betaRow.bodyHash}`);
});

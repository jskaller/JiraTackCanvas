import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { apiCalls, jsonResponse, onRequest, resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { listTickets } from '../../lib/qaTickets.js';
import { listWizardTickets, readDraft, writeDraft } from '../../lib/qaWizard.js';
import { qaSubmit } from './qaSubmit.js';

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

const TYPES = {
  issueTypes: [
    { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1 },
    { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
  ],
};

const TASK_FIELDS = [
  { fieldId: 'summary', name: 'Summary', required: true, schema: { type: 'string', system: 'summary' } },
  { fieldId: 'description', name: 'Description', required: true, schema: { type: 'string', system: 'description' } },
  {
    fieldId: 'priority',
    name: 'Priority',
    required: true,
    schema: { type: 'priority', system: 'priority' },
    allowedValues: [{ id: '2', name: 'High' }, { id: '3', name: 'Medium' }],
  },
  { fieldId: 'assignee', name: 'Assignee', required: false, schema: { type: 'user', system: 'assignee' } },
  { fieldId: 'labels', name: 'Labels', required: false, schema: { type: 'array', items: 'string', system: 'labels' } },
  { fieldId: 'duedate', name: 'Due date', required: false, schema: { type: 'date', system: 'duedate' } },
  {
    fieldId: 'customfield_10010',
    name: 'QA area',
    required: false,
    schema: { type: 'option' },
    allowedValues: [{ id: 'area-a', value: 'Area A', name: 'Area A' }],
  },
];

const EPIC_FIELDS = [
  { fieldId: 'summary', name: 'Summary', required: true, schema: { type: 'string', system: 'summary' } },
  { fieldId: 'description', name: 'Description', required: true, schema: { type: 'string', system: 'description' } },
  { fieldId: 'assignee', name: 'Assignee', required: false, schema: { type: 'user', system: 'assignee' } },
];

let canvasKey;
let epicRequiresPriority = false;
let unsupportedRequired = false;
let createdFields;
let updates;
let createdCount;
let createdEpicCount;
let taskRateLimit;

function taskFields() {
  const fields = TASK_FIELDS.slice();
  if (unsupportedRequired) {
    fields.push({
      fieldId: 'customfield_10020',
      name: 'Release train',
      required: true,
      schema: { type: 'option-with-child' },
    });
  }
  return fields;
}

function epicFields() {
  const fields = EPIC_FIELDS.slice();
  if (epicRequiresPriority) {
    fields.push({
      fieldId: 'priority',
      name: 'Priority',
      required: true,
      schema: { type: 'priority', system: 'priority' },
      allowedValues: [{ id: '2', name: 'High' }],
    });
  }
  return fields;
}

beforeEach(async () => {
  resetKvs();
  resetApi();
  const canvas = await ensureCanvasRecord({ name: 'Checkout review' });
  canvasKey = canvas.record.key;
  epicRequiresPriority = false;
  unsupportedRequired = false;
  createdFields = [];
  updates = [];
  createdCount = 0;
  createdEpicCount = 0;
  taskRateLimit = 0;

  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, TYPES),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issuetypes/'),
    (request) => {
      if (request.path.includes('/issuetypes/10000')) return jsonResponse(200, { fields: epicFields() });
      return jsonResponse(200, { fields: taskFields() });
    },
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/rest/api/3/issue/ET-7?fields='),
    () => jsonResponse(200, {
      fields: {
        summary: 'Existing epic',
        project: { key: 'TEST' },
        issuetype: { name: 'Epic', hierarchyLevel: 1 },
      },
    }),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/rest/api/3/issue/EMAIL-7?fields='),
    () => jsonResponse(200, {
      fields: {
        project: { key: 'EMAIL' },
        issuetype: { name: 'Epic', hierarchyLevel: 1 },
      },
    }),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/rest/api/3/issue/ET-41?fields='),
    () => jsonResponse(200, {
      fields: {
        summary: 'Sprint 14 QA',
        project: { key: 'TEST' },
        issuetype: { name: 'Epic', hierarchyLevel: 1 },
      },
    }),
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/rest/api/3/issue?'),
    (request) => {
      const fields = request.body && request.body.fields;
      createdFields.push(fields);
      if (fields && fields.issuetype && fields.issuetype.id === '10000') {
        createdEpicCount += 1;
        return jsonResponse(201, { key: `ET-${40 + createdEpicCount}`, self: 'https://example/browse/epic' });
      }
      if (taskRateLimit > 0) {
        taskRateLimit -= 1;
        return jsonResponse(429, { errorMessages: ['rate limited'] }, { 'Retry-After': '7' });
      }
      const index = createdCount;
      createdCount += 1;
      return jsonResponse(201, { key: `ET-${100 + index}`, self: `https://example/browse/ticket-${index}` });
    },
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/properties/'),
    () => jsonResponse(204, ''),
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/rest/api/3/issue/'),
    (request) => {
      updates.push({ path: request.path, fields: request.body && request.body.fields });
      return jsonResponse(204, '');
    },
  );
});

function finding(extra = {}) {
  return {
    key: 'spelling:dictionary|wrod',
    rule: 'dictionary',
    severity: 'warning',
    message: '"wrod" -> "word" Repair',
    target: '60% down this page',
    fix: 'Replace with word',
    placement: '60% down this page',
    evidence: {
      word: 'wrod',
      sentence: 'A wrod appears here.',
      percent: '60',
      suggestions: ['word'],
    },
    ...extra,
  };
}

function ticket(extra = {}) {
  return {
    projectKey: 'TEST',
    issueTypeId: '10001',
    issueTypeName: 'Task',
    summary: 'Fix the checkout copy',
    parent: { mode: 'none', epicKey: '', newEpicSummary: '' },
    values: {
      priority: '3',
      assignee: { accountId: 'acc-josh', displayName: 'Josh Reviewer' },
      duedate: '2026-12-31',
      labels: 'hero, footer',
    },
    ...extra,
  };
}

function payload(extra = {}) {
  return {
    canvasId: canvasKey,
    pageUrl: PAGE,
    tool: 'spelling',
    toolName: 'Spelling',
    reviewerName: 'Alex',
    cycleAt: '2026-12-18T12:00:00.000Z',
    ticket: ticket(),
    staged: [{ label: '', finding: finding() }],
    skippedWords: ['Montefiore'],
    description: { text: '', edited: false },
    ...extra,
  };
}

function bodyText(body) {
  return JSON.stringify(body);
}

test('submit creates a ticket with the reviewed fields, parent and generated description', async () => {
  await writeDraft('acc-qa', canvasKey, PAGE, 'spelling', {
    ticket: ticket(),
    staged: [{ label: '', finding: finding() }],
    descriptionText: 'old',
    descriptionEdited: false,
  });

  const result = await qaSubmit(payload({
    ticket: ticket({
      parent: { mode: 'existing', epicKey: 'ET-7', newEpicSummary: '' },
    }),
  }), reviewer());

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.key, 'ET-100');
  assert.equal(result.data.created, true);
  assert.equal(result.data.updated, false);
  assert.equal(createdCount, 1);

  const fields = createdFields[0];
  assert.equal(fields.project.key, 'TEST');
  assert.equal(fields.issuetype.id, '10001');
  assert.equal(fields.summary, 'Fix the checkout copy');
  assert.deepEqual(fields.priority, { id: '3' });
  assert.deepEqual(fields.assignee, { accountId: 'acc-josh' });
  assert.deepEqual(fields.labels, ['jiratack', 'jiratack-qa', 'jiratack-qa-spelling', 'hero', 'footer']);
  assert.equal(fields.parent.key, 'ET-7');
  assert.deepEqual(fields.reporter, { accountId: 'acc-qa' });
  assert.match(bodyText(fields.description), /wrod/);
  assert.match(bodyText(fields.description), /A wrod appears here\./);
  assert.match(bodyText(fields.description), /Skipped by Custom Terms/);
  assert.match(bodyText(fields.description), /Montefiore/);

  assert.equal(await readDraft('acc-qa', canvasKey, PAGE, 'spelling'), null);
  const tickets = await listTickets(canvasKey, PAGE);
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].key, 'ET-100');
  assert.equal(tickets[0].tool, 'spelling');
  const states = await listWizardTickets(canvasKey, PAGE);
  assert.equal(states.length, 1);
  assert.equal(states[0].key, 'ET-100');
  assert.equal(states[0].staged.length, 1);
  assert.equal(states[0].ticket.projectKey, 'TEST');
  assert.ok(apiCalls().some((call) => call.method === 'PUT' && call.path.includes('/properties/')));
});

test('S2-09: copy-diff with more than 30 comparison labels is refused before any Jira write', async () => {
  const staged = Array.from({ length: 31 }, (_, index) => ({
    label: `Comparison ${index}`,
    finding: finding({
      key: `copy-diff:${index}`,
      rule: 'wording',
      evidence: {
        actual: `Old line ${index}`,
        expected: `New line ${index}`,
        comparison: `c${index}`,
      },
    }),
  }));

  const result = await qaSubmit(payload({
    tool: 'copy-diff',
    toolName: 'Copy diff',
    staged,
  }), reviewer());

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /30 ticket groups/);
  assert.equal(createdCount, 0);
  assert.equal(updates.length, 0);
  assert.deepEqual(apiCalls(), [], 'no Jira call is made for an oversized submit');
});

test('a hand-edited description is sent verbatim as the body text', async () => {
  const result = await qaSubmit(payload({
    description: { text: 'Manual reviewed description\nSecond line', edited: true },
  }), reviewer());
  assert.equal(result.ok, true, JSON.stringify(result));
  const description = createdFields[0].description;
  const paragraphs = (description.content || [])
    .filter((node) => node.type === 'paragraph')
    .map((node) => (node.content || []).map((child) => child.text || '').join(''));
  assert.ok(paragraphs.includes('Manual reviewed description'));
  assert.ok(paragraphs.includes('Second line'));
  assert.ok(!bodyText(description).includes('"wrod" -> "word" Repair'));
});

test('a second submit updates the same ticket instead of creating a duplicate', async () => {
  const first = await qaSubmit(payload(), reviewer());
  assert.equal(first.ok, true);
  assert.equal(first.data.key, 'ET-100');

  const second = await qaSubmit(payload({
    ticket: ticket({ summary: 'Fix the checkout copy again' }),
    description: { text: 'Updated description', edited: true },
    staged: [
      { label: '', finding: finding() },
      { label: '', finding: finding({ key: 'spelling:dictionary|teh', message: '"teh" -> "the"', evidence: { sentence: 'Teh table.' } }) },
    ],
  }), reviewer());
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.data.key, 'ET-100');
  assert.equal(second.data.created, false);
  assert.equal(second.data.updated, true);
  assert.equal(createdCount, 1);
  assert.equal(updates.length, 1);
  assert.match(updates[0].path, /\/rest\/api\/3\/issue\/ET-100\?/);
  assert.equal(updates[0].fields.summary, 'Fix the checkout copy again');
  assert.equal(updates[0].fields.project, undefined);
  assert.equal(updates[0].fields.issuetype, undefined);
  assert.equal(updates[0].fields.description.content.length > 1, true);
  assert.equal((await listTickets(canvasKey, PAGE)).length, 1);
  const states = await listWizardTickets(canvasKey, PAGE);
  assert.equal(states.length, 1);
  assert.equal(states[0].key, 'ET-100');
  assert.equal(states[0].staged.length, 2);
  assert.equal(states[0].descriptionEdited, true);
});

test('required fields are validated before Jira is called', async () => {
  const missing = await qaSubmit(payload({
    ticket: ticket({ values: { assignee: { accountId: 'acc-josh' } } }),
  }), reviewer());
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'VALIDATION_ERROR');
  assert.match(missing.error.message, /Priority/);
  assert.equal(createdFields.length, 0);

  const badParent = await qaSubmit(payload({
    ticket: ticket({
      parent: { mode: 'existing', epicKey: 'EMAIL-7', newEpicSummary: '' },
    }),
  }), reviewer());
  assert.equal(badParent.ok, false);
  assert.equal(badParent.error.code, 'VALIDATION_ERROR');
  assert.match(badParent.error.message, /EMAIL/);
  assert.equal(createdFields.length, 0);
});

test('an unsupported required field is named and blocks creation', async () => {
  unsupportedRequired = true;
  const result = await qaSubmit(payload(), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /Release train/);
  assert.equal(createdFields.length, 0);
});

test('create-new-epic creates the epic only when its type needs summary/assignee, then links the ticket', async () => {
  const result = await qaSubmit(payload({
    ticket: ticket({
      parent: { mode: 'create', epicKey: '', newEpicSummary: 'Sprint 14 QA' },
    }),
  }), reviewer());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(createdEpicCount, 1);
  assert.equal(createdCount, 1);
  assert.equal(createdFields.length, 2);
  assert.equal(createdFields[0].issuetype.id, '10000');
  assert.equal(createdFields[0].summary, 'Sprint 14 QA');
  assert.equal(createdFields[1].parent.key, 'ET-41');
  assert.equal(result.data.ticket.parent.mode, 'existing');
  assert.equal(result.data.ticket.parent.epicKey, 'ET-41');

  const states = await listWizardTickets(canvasKey, PAGE);
  assert.equal(states[0].ticket.parent.mode, 'existing');
  assert.equal(states[0].ticket.parent.epicKey, 'ET-41');
});

test('a mid-loop 429 keeps the created epic and a retry reuses it without a duplicate (S2-02)', async () => {
  const parentCreate = ticket({
    parent: { mode: 'create', epicKey: '', newEpicSummary: 'Sprint 14 QA' },
  });
  taskRateLimit = 1;

  const first = await qaSubmit(payload({ ticket: parentCreate }), reviewer());
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.equal(first.error.code, 'RATE_LIMITED');
  assert.deepEqual(first.error.details, { retryAfterSec: 7 });
  assert.equal(createdEpicCount, 1);
  assert.equal(createdCount, 0);

  const retry = await qaSubmit(payload({ ticket: parentCreate }), reviewer());
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(createdEpicCount, 1, 'the retry must not create a second epic');
  assert.equal(createdCount, 1);
  assert.equal(retry.data.ticket.parent.mode, 'existing');
  assert.equal(retry.data.ticket.parent.epicKey, 'ET-41');
  const taskCreate = createdFields.find((fields) => fields.issuetype && fields.issuetype.id === '10001');
  assert.equal(taskCreate.parent.key, 'ET-41');

  // After a successful submit the recorded epic is cleared, so a later fresh
  // create asks Jira for a new epic instead of silently reusing an old one.
  const next = await qaSubmit(payload({ ticket: parentCreate }), reviewer());
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(createdEpicCount, 2);
  assert.equal(next.data.ticket.parent.epicKey, 'ET-42');
});

test('create-new-epic is refused with the missing field names when the epic type needs more', async () => {
  epicRequiresPriority = true;
  const result = await qaSubmit(payload({
    ticket: ticket({
      parent: { mode: 'create', epicKey: '', newEpicSummary: 'Sprint 14 QA' },
    }),
  }), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, /Priority/);
  assert.match(result.error.message, /create the epic in Jira first/i);
  assert.equal(createdFields.length, 0);
});

test('copy diff keeps label-separated tickets for each comparison', async () => {
  const hero = finding({
    key: 'copy-diff:wording|hero',
    rule: 'wording',
    message: 'Differs from the reference',
    target: 'Hero',
    evidence: {
      section: 'Home',
      actual: 'Old hero line',
      expected: 'New hero line',
      comparison: 'c1',
      segments: [
        { type: 'same', text: 'Old' },
        { type: 'removed', text: 'hero' },
        { type: 'added', text: 'new' },
      ],
    },
  });
  const pricing = finding({
    key: 'copy-diff:wording|pricing',
    rule: 'wording',
    message: 'Differs from the reference',
    target: 'Pricing',
    evidence: {
      section: 'Pricing',
      actual: 'Old price',
      expected: 'New price',
      comparison: 'c2',
    },
  });
  const result = await qaSubmit(payload({
    tool: 'copy-diff',
    toolName: 'Copy diff',
    ticket: ticket({ values: { priority: '3' } }),
    staged: [
      { label: 'Hero', finding: hero },
      { label: 'Pricing', finding: pricing },
    ],
  }), reviewer());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.tickets.length, 2);
  assert.deepEqual(result.data.tickets.map((item) => item.label), ['Hero', 'Pricing']);
  assert.notEqual(result.data.tickets[0].key, result.data.tickets[1].key);
  assert.equal(createdFields.length, 2);
  assert.match(createdFields[0].summary, /Hero/);
  assert.match(createdFields[1].summary, /Pricing/);
  assert.match(bodyText(createdFields[0].description), /Old hero line|should read/);
  assert.match(bodyText(createdFields[1].description), /Old price|should read/);
  const states = await listWizardTickets(canvasKey, PAGE);
  assert.equal(states.length, 2);
  assert.deepEqual(states.map((state) => state.label).sort(), ['Hero', 'Pricing']);
  assert.equal((await listTickets(canvasKey, PAGE)).length, 2);
});

test('project permission and QA gates are enforced', async () => {
  const denied = await qaSubmit(payload({ ticket: ticket({ projectKey: 'OTHER' }) }), reviewer({ scope: 'view' }));
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');
  const guest = await qaSubmit(payload(), reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
  const gated = await qaSubmit(payload(), reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');
  assert.equal(createdFields.length, 0);
});

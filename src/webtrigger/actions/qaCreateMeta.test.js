import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { apiCalls, jsonResponse, onRequest, resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { qaCreateMeta } from './qaCreateMeta.js';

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
    { id: '10002', name: 'Sub-task', subtask: true, hierarchyLevel: -1 },
  ],
};

const EPIC_FIELDS = [
  { fieldId: 'summary', name: 'Summary', required: true, schema: { type: 'string', system: 'summary' } },
  { fieldId: 'description', name: 'Description', required: true, schema: { type: 'string', system: 'description' } },
  { fieldId: 'assignee', name: 'Assignee', required: false, schema: { type: 'user', system: 'assignee' } },
];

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
    required: true,
    schema: { type: 'option' },
    allowedValues: [{ id: 'area-a', value: 'Area A' }, { id: 'area-b', value: 'Area B' }],
  },
  { fieldId: 'customfield_10011', name: 'Optional note', required: false, schema: { type: 'string' } },
  { fieldId: 'customfield_10012', name: 'Release train', required: true, schema: { type: 'option-with-child' } },
];

let epicRequiresPriority = false;

beforeEach(() => {
  resetKvs();
  resetApi();
  epicRequiresPriority = false;
  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, TYPES),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issuetypes/'),
    (request) => {
      if (request.path.includes('/issuetypes/10000')) {
        return jsonResponse(200, {
          fields: epicRequiresPriority
            ? EPIC_FIELDS.concat([{
              fieldId: 'priority',
              name: 'Priority',
              required: true,
              schema: { type: 'priority', system: 'priority' },
              allowedValues: [{ id: '2', name: 'High' }],
            }])
            : EPIC_FIELDS,
        });
      }
      return jsonResponse(200, { fields: TASK_FIELDS });
    },
  );
});

test('project selection returns issue types and whether create-new-epic is safe', async () => {
  const result = await qaCreateMeta({ canvasId: 'canvas', projectKey: 'test' }, reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.projectKey, 'TEST');
  assert.deepEqual(result.data.issueTypes.map((type) => type.id), ['10000', '10001', '10002']);
  assert.equal(result.data.issueTypes[0].isEpic, true);
  assert.equal(result.data.epicType.id, '10000');
  assert.equal(result.data.epicType.safe, true);
  assert.deepEqual(result.data.epicType.blockedFields, []);

  epicRequiresPriority = true;
  resetApi();
  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, TYPES),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issuetypes/'),
    () => jsonResponse(200, {
      fields: EPIC_FIELDS.concat([{
        fieldId: 'priority',
        name: 'Priority',
        required: true,
        schema: { type: 'priority', system: 'priority' },
        allowedValues: [{ id: '2', name: 'High' }],
      }]),
    }),
  );
  const blocked = await qaCreateMeta({ canvasId: 'canvas', projectKey: 'TEST' }, reviewer());
  assert.equal(blocked.ok, true);
  assert.equal(blocked.data.epicType.safe, false);
  assert.deepEqual(blocked.data.epicType.blockedFields, ['Priority']);
});

test('type selection projects required fields and names unsupported ones', async () => {
  const result = await qaCreateMeta({
    canvasId: 'canvas',
    projectKey: 'TEST',
    issueTypeId: '10001',
  }, reviewer());
  assert.equal(result.ok, true);
  const fields = result.data.fields;
  const byId = new Map(fields.map((field) => [field.id, field]));
  assert.equal(byId.get('summary').kind, 'text');
  assert.equal(byId.get('summary').required, true);
  assert.equal(byId.get('description').kind, 'description');
  assert.equal(byId.get('priority').kind, 'select');
  assert.deepEqual(byId.get('priority').allowedValues.map((option) => option.id), ['2', '3']);
  assert.equal(byId.get('assignee').kind, 'user');
  assert.equal(byId.get('labels').kind, 'labels');
  assert.equal(byId.get('duedate').kind, 'date');
  assert.equal(byId.get('customfield_10010').kind, 'select');
  assert.equal(byId.get('customfield_10010').required, true);
  assert.equal(byId.get('customfield_10011'), undefined);
  assert.equal(byId.get('customfield_10012').kind, 'unsupported');
  assert.equal(byId.get('customfield_10012').required, true);
  assert.equal(fields[0].id, 'summary');
});

test('field pagination is followed to the end', async () => {
  resetApi();
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issuetypes/10001') && request.path.includes('startAt=0'),
    () => jsonResponse(200, {
      fields: [{ fieldId: 'summary', name: 'Summary', required: true, schema: { type: 'string' } }],
      total: 2,
      maxResults: 1,
      isLast: false,
    }),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issuetypes/10001') && request.path.includes('startAt=1'),
    () => jsonResponse(200, {
      fields: [{ fieldId: 'customfield_77', name: 'Story points', required: true, schema: { type: 'number' } }],
      total: 2,
      maxResults: 1,
      isLast: true,
    }),
  );
  const result = await qaCreateMeta({
    canvasId: 'canvas',
    projectKey: 'TEST',
    issueTypeId: '10001',
  }, reviewer());
  assert.equal(result.ok, true);
  const ids = result.data.fields.map((field) => field.id);
  assert.ok(ids.includes('customfield_77'));
  assert.ok(apiCalls().some((call) => call.path.includes('startAt=1')));
});

test('the schema lookup is gated like the rest of the QA read actions', async () => {
  assert.equal((await qaCreateMeta({ canvasId: 'canvas', projectKey: 'TEST' }, reviewer({ scope: 'guest_create' }))).error.code, 'INSUFFICIENT_SCOPE');
  assert.equal((await qaCreateMeta({ canvasId: 'canvas', projectKey: 'TEST' }, reviewer({ qaAvailable: false }))).error.code, 'UPGRADE_REQUIRED');
  assert.equal((await qaCreateMeta({ canvasId: 'canvas', projectKey: 'OTHER' }, reviewer())).error.code, 'INSUFFICIENT_SCOPE');
  assert.equal((await qaCreateMeta({ canvasId: '', projectKey: 'TEST' }, reviewer())).error.code, 'BAD_REQUEST');
});

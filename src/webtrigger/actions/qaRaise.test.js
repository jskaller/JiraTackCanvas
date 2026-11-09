import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  apiCalls,
  jsonResponse,
  onPath,
  resetApi,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord, readCanvasRecord } from '../../lib/canvasRegistry.js';
import { qaRaiseGroup } from './qaRaise.js';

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

function payload(extra = {}) {
  return {
    canvasId: 'Fixture canvas',
    pageUrl: 'https://shopify.example/pricing?utm_source=mail',
    projectKey: 'TEST',
    cycleAt: '2026-11-09T17:00:00.000Z',
    reviewerName: 'Alex',
    pinPosition: '50.0,40.0',
    accepted: 3,
    tools: [
      {
        id: 'spelling',
        name: 'Spelling',
        status: 'raised',
        raised: 2,
        accepted: 3,
        findings: [
          { key: 'k1', rule: 'dictionary', target: 'p#intro', message: '"teh" \u2192 the' },
          { key: 'k2', rule: 'dictionary', target: 'p#body', message: '"recieve" \u2192 receive' },
        ],
      },
      { id: 'links', name: 'Link checker', status: 'clean', raised: 0, accepted: 0, findings: [] },
    ],
    ...extra,
  };
}

const TYPES_WITH_SUBTASK = {
  issueTypes: [
    { id: '10001', name: 'Task', subtask: false },
    { id: '10002', name: 'Sub-task', subtask: true },
  ],
};

let created;

beforeEach(async () => {
  resetKvs();
  resetApi();
  created = 0;
  await ensureCanvasRecord({ name: 'Fixture canvas' });
  onPath('/issue/createmeta/', () => jsonResponse(200, TYPES_WITH_SUBTASK));
  onPath('/rest/api/3/issue?', () => {
    created += 1;
    return jsonResponse(201, {
      id: String(10000 + created),
      key: `TEST-${created}`,
      self: `https://stub.atlassian.net/rest/api/3/issue/${10000 + created}`,
    });
  }, { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });
});

function creates() {
  return apiCalls().filter((call) => call.method === 'POST' && call.path.startsWith('/rest/api/3/issue?'));
}

function propertyWrites() {
  return apiCalls().filter((call) => call.method === 'PUT' && call.path.includes('/properties/'));
}

test('a QA group is a master task plus one subtask per tool with findings', async () => {
  const result = await qaRaiseGroup(payload(), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.master.key, 'TEST-1');
  assert.equal(result.data.subtasks.length, 1);
  assert.equal(result.data.subtasks[0].tool, 'spelling');
  assert.equal(result.data.subtasks[0].key, 'TEST-2');
  assert.equal(result.data.degraded, false);

  const calls = creates();
  assert.equal(calls.length, 2);

  const master = calls[0].body.fields;
  assert.equal(master.issuetype.id, '10001');
  assert.deepEqual(master.labels, ['jiratack', 'jiratack-qa', 'jiratack-qa-master']);
  assert.equal(master.summary, '[JiraTack] QA \u2014 Fixture canvas \u2014 /pricing');

  const subtask = calls[1].body.fields;
  assert.equal(subtask.issuetype.id, '10002');
  assert.deepEqual(subtask.parent, { key: 'TEST-1' });
  assert.deepEqual(subtask.labels, ['jiratack', 'jiratack-qa', 'jiratack-qa-spelling']);
  assert.equal(subtask.summary, '[JiraTack] QA \u2014 Spelling (2 findings)');

  // The clean tool produces no subtask, but the master still lists it.
  assert.ok(JSON.stringify(master.description).includes('Link checker'));
  assert.ok(JSON.stringify(master.description).includes('clean'));
});

test('the findings reach the subtask body with their context', async () => {
  await qaRaiseGroup(payload(), reviewer());
  const body = JSON.stringify(creates()[1].body.fields.description);
  assert.ok(body.includes('teh'));
  assert.ok(body.includes('p#intro'));
  assert.ok(body.includes('3 further findings were accepted'));
});

test('both issues carry QA metadata, and the master records the cycle', async () => {
  const result = await qaRaiseGroup(payload(), reviewer());
  const writes = propertyWrites();
  assert.equal(writes.length, 2);

  const masterMeta = writes.find((call) => call.path.includes('TEST-1')).body;
  assert.equal(masterMeta.qa.role, 'master');
  assert.equal(masterMeta.qa.canvasKey, (await ensureCanvasRecord({ name: 'Fixture canvas' })).record.key);
  assert.equal(masterMeta.qa.pageUrl, 'https://shopify.example/pricing');
  assert.equal(masterMeta.qa.raised, 2);
  assert.equal(masterMeta.qa.accepted, 3);
  assert.equal(masterMeta.qa.cycleId, result.data.cycleId);

  const toolMeta = writes.find((call) => call.path.includes('TEST-2')).body;
  assert.equal(toolMeta.qa.role, 'tool');
  assert.equal(toolMeta.qa.tool, 'spelling');
  assert.equal(toolMeta.pin.position, '50.0,41.5');
});

test('a project without a subtask type degrades to flat tasks and says so', async () => {
  resetApi();
  onPath('/issue/createmeta/', () => jsonResponse(200, {
    issueTypes: [{ id: '10001', name: 'Task', subtask: false }],
  }));
  onPath('/rest/api/3/issue?', () => {
    created += 1;
    return jsonResponse(201, { key: `TEST-${created}`, self: 'u' });
  }, { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await qaRaiseGroup(payload(), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.degraded, true);

  const calls = creates();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.fields.parent, undefined);
  assert.equal(calls[1].body.fields.issuetype.id, '10001');

  const masterMeta = propertyWrites()[0].body;
  assert.equal(masterMeta.qa.degraded, true);
});

test('a project with no usable ticket type is a validation error', async () => {
  resetApi();
  onPath('/issue/createmeta/', () => jsonResponse(200, { issueTypes: [] }));
  const result = await qaRaiseGroup(payload(), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
});

test('guests, the pack gate and project permission are enforced', async () => {
  assert.equal((await qaRaiseGroup(payload(), reviewer({ scope: 'guest_create' }))).error.code, 'INSUFFICIENT_SCOPE');
  assert.equal((await qaRaiseGroup(payload(), reviewer({ qaAvailable: false }))).error.code, 'UPGRADE_REQUIRED');
  assert.equal((await qaRaiseGroup(payload(), reviewer({ permittedProjects: ['OTHER'] }))).error.code, 'INSUFFICIENT_SCOPE');
});

test('a missing project, page or canvas is a bad request', async () => {
  assert.equal((await qaRaiseGroup(payload({ projectKey: '' }), reviewer())).error.code, 'BAD_REQUEST');
  assert.equal((await qaRaiseGroup(payload({ pageUrl: '' }), reviewer())).error.code, 'BAD_REQUEST');
  assert.equal((await qaRaiseGroup(payload({ canvasId: '' }), reviewer())).error.code, 'BAD_REQUEST');
});

test('a rejected master task creates nothing else', async () => {
  resetApi();
  onPath('/issue/createmeta/', () => jsonResponse(200, TYPES_WITH_SUBTASK));
  onPath('/rest/api/3/issue?', () => jsonResponse(400, { errors: { summary: 'nope' } }), { method: 'POST' });

  const result = await qaRaiseGroup(payload(), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  // Two attempts: the rejected create and its reporter-less retry, then stop.
  assert.equal(creates().length, 2);
  assert.equal(propertyWrites().length, 0);
});

test('a failed subtask does not lose the master or the other subtasks', async () => {
  resetApi();
  onPath('/issue/createmeta/', () => jsonResponse(200, TYPES_WITH_SUBTASK));
  let attempt = 0;
  onPath('/rest/api/3/issue?', () => {
    attempt += 1;
    if (attempt === 2) return jsonResponse(500, { errors: {} });
    return jsonResponse(201, { key: `TEST-${attempt}`, self: 'u' });
  }, { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });

  const result = await qaRaiseGroup(payload({
    tools: [
      { id: 'links', name: 'Link checker', status: 'raised', raised: 1, accepted: 0, findings: [{ key: 'l1', message: '404' }] },
      { id: 'spelling', name: 'Spelling', status: 'raised', raised: 1, accepted: 0, findings: [{ key: 's1', message: 'teh' }] },
    ],
  }), reviewer());

  assert.equal(result.ok, true);
  assert.equal(result.data.master.key, 'TEST-1');
  assert.equal(result.data.subtasks.length, 1);
  assert.equal(result.data.subtasks[0].tool, 'spelling');
  assert.equal(result.data.failed.length, 1);
  assert.equal(result.data.failed[0].tool, 'links');
});

test('findings per tool are capped rather than rejected', async () => {
  const findings = Array.from({ length: 150 }, (_, index) => ({ key: `k${index}`, message: `issue ${index}` }));
  const result = await qaRaiseGroup(payload({
    tools: [{ id: 'spelling', name: 'Spelling', status: 'raised', raised: 150, accepted: 0, findings }],
  }), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.subtasks.length, 1);
});

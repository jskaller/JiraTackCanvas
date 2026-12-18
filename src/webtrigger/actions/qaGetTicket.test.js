import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { apiCalls, jsonResponse, onRequest, resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { writeTicket } from '../../lib/qaTickets.js';
import { qaGetTicket } from './qaGetTicket.js';

const PAGE = 'https://shopify.example/pricing?utm_source=mail';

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

let canvasKey;

beforeEach(async () => {
  resetKvs();
  resetApi();
  const canvas = await ensureCanvasRecord({ name: 'Checkout review' });
  canvasKey = canvas.record.key;
});

function payload(extra = {}) {
  return { canvasId: canvasKey, pageUrl: PAGE, ticketKey: 'ET-2', ...extra };
}

function stubIssue(fields) {
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/rest/api/3/issue/ET-2?fields='),
    () => jsonResponse(200, { key: 'ET-2', fields }),
  );
}

test('reads the actual Jira ticket fields for a recorded page ticket', async () => {
  await writeTicket(canvasKey, PAGE, { key: 'ET-2', tool: 'accessibility', roundId: 'epic:ET-1' });
  stubIssue({
    summary: 'Text contrast failures on checkout',
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
    priority: { name: 'High' },
    issuetype: { name: 'Task' },
    assignee: { accountId: 'acc-josh', displayName: 'Josh Reviewer' },
    reporter: { accountId: 'acc-rep', displayName: 'Reviewer One' },
    project: { key: 'TEST', name: 'Test project' },
    labels: ['jiratack', 'jiratack-qa'],
    parent: { key: 'ET-1' },
    updated: '2026-12-18T12:00:00.000Z',
    description: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '[JiraTack] QA ticket' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Text contrast too low' }] },
      ],
    },
  });

  const result = await qaGetTicket(payload(), reviewer());
  assert.equal(result.ok, true);
  const { ticket } = result.data;
  assert.equal(ticket.key, 'ET-2');
  assert.equal(ticket.summary, 'Text contrast failures on checkout');
  assert.deepEqual(ticket.status, { name: 'In Progress', category: 'indeterminate' });
  assert.equal(ticket.priority, 'High');
  assert.equal(ticket.issueType, 'Task');
  assert.equal(ticket.assignee, 'Josh Reviewer');
  assert.equal(ticket.reporter, 'Reviewer One');
  assert.deepEqual(ticket.project, { key: 'TEST', name: 'Test project' });
  assert.deepEqual(ticket.labels, ['jiratack', 'jiratack-qa']);
  assert.equal(ticket.parentKey, 'ET-1');
  assert.match(ticket.descriptionText, /\[JiraTack\] QA ticket\nText contrast too low/);
  assert.ok(apiCalls().some((call) => call.path.includes('/issue/ET-2')));
});

test('refuses a ticket key that is not recorded for this page', async () => {
  const result = await qaGetTicket(payload({ ticketKey: 'ET-9' }), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'NOT_FOUND');
  assert.equal(apiCalls().filter((call) => call.path.includes('/issue/')).length, 0);
});

test('gates and validation match the other QA reads', async () => {
  const guest = await qaGetTicket(payload(), reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
  const gated = await qaGetTicket(payload(), reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');
  const badKey = await qaGetTicket(payload({ ticketKey: 'not a key' }), reviewer());
  assert.equal(badKey.error.code, 'BAD_REQUEST');
});

test('a missing Jira ticket is reported as NOT_FOUND', async () => {
  await writeTicket(canvasKey, PAGE, { key: 'ET-2', tool: 'spelling' });
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/rest/api/3/issue/ET-2?fields='),
    () => jsonResponse(404, { errorMessages: ['not found'] }),
  );
  const result = await qaGetTicket(payload(), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'NOT_FOUND');
});

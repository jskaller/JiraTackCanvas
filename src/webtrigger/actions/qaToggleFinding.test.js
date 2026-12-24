import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { jsonResponse, onRequest, resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { readWorkItem, writeContainer, writeTicket } from '../../lib/qaTickets.js';
import { qaToggleFinding } from './qaToggleFinding.js';
import { MAX_URL_CHARS } from '../../shared/urlNormalize.js';

const PAGE = 'https://shopify.example/checkout?utm_source=mail';

function reviewer(extra = {}) {
  return {
    sub: 'acc-qa',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['ET'],
    isAdmin: false,
    ...extra,
  };
}

function finding(word, extra = {}) {
  return {
    key: `spelling:${word}`,
    rule: 'dictionary',
    severity: 'warning',
    message: `"${word}" \u2192 ${word} Repair`,
    target: '62% down this page',
    evidence: { sentence: `We repaired the ${word} today.`, percent: '62' },
    ...extra,
  };
}

let canvasKey;
let created;
let createdFields;
let updates;

beforeEach(async () => {
  resetKvs();
  resetApi();
  const canvas = await ensureCanvasRecord({ name: 'Checkout review' });
  canvasKey = canvas.record.key;
  created = 0;
  createdFields = [];
  updates = [];

  await writeContainer(canvasKey, {
    mode: 'epic',
    epicKey: 'ET-1',
    projectKey: 'ET',
    assigneeId: 'acc-josh',
  });

  onRequest(
    (request) => request.method === 'GET' && request.path.endsWith('/issuetypes'),
    () => jsonResponse(200, {
      issueTypes: [
        { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1 },
        { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
      ],
    }),
  );
  onRequest(
    (request) => request.method === 'GET' && request.path.includes('/issuetypes/'),
    () => jsonResponse(200, { fields: {} }),
  );
  onRequest(
    (request) => request.method === 'POST' && request.path.includes('/rest/api/3/issue?'),
    (request) => {
      created += 1;
      createdFields.push(request.body && request.body.fields ? request.body.fields : null);
      return jsonResponse(201, { key: `ET-${created + 1}`, self: `https://example/browse/ET-${created + 1}` });
    },
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/properties/'),
    () => jsonResponse(204, ''),
  );
  onRequest(
    (request) => request.method === 'PUT' && request.path.includes('/rest/api/3/issue/'),
    (request) => {
      updates.push(request.body);
      return jsonResponse(204, '');
    },
  );
});

function payload(extra = {}) {
  return {
    canvasId: canvasKey,
    pageUrl: PAGE,
    tool: 'spelling',
    toolName: 'Spelling',
    roundId: 'epic:ET-1',
    finding: finding('Montefiore'),
    onTicket: true,
    cycleAt: '2026-11-12T09:00:00.000Z',
    reviewerName: 'Alex',
    ...extra,
  };
}

function bodyText(body) {
  return JSON.stringify(body);
}

test('the first click creates the ticket, with the assignee inherited from the epic', async () => {
  const result = await qaToggleFinding(payload(), reviewer());

  assert.equal(result.ok, true);
  assert.equal(result.data.action, 'created');
  assert.equal(result.data.key, 'ET-2');
  assert.equal(created, 1);

  const fields = createdFields[0];
  assert.equal(fields.assignee.accountId, 'acc-josh');
  assert.equal(fields.parent.key, 'ET-1');
  assert.deepEqual(fields.labels, ['jiratack', 'jiratack-qa', 'jiratack-qa-spelling']);
  assert.match(bodyText(fields.description), /Montefiore/);
  assert.match(bodyText(fields.description), /62% down this page/);

  const work = await readWorkItem(canvasKey, 'epic:ET-1', PAGE, 'spelling');
  assert.equal(work.key, 'ET-2');
  assert.equal(work.findings.length, 1);
});

test('copy diff comparisons keep separate work items and tickets by label', async () => {
  const hero = finding('Hero', {
    key: 'copy-diff:hero',
    evidence: {
      actual: 'Old hero line',
      expected: 'New hero line',
      segments: [
        { type: 'same', text: 'Old' },
        { type: 'removed', text: 'hero' },
        { type: 'added', text: 'new' },
      ],
      comparison: 'c1',
    },
  });
  const pricing = finding('Pricing', {
    key: 'copy-diff:pricing',
    evidence: { actual: 'Old price', expected: 'New price', comparison: 'c2' },
  });

  const first = await qaToggleFinding(payload({
    tool: 'copy-diff',
    toolName: 'Copy diff',
    label: 'Hero',
    finding: hero,
  }), reviewer());
  const second = await qaToggleFinding(payload({
    tool: 'copy-diff',
    toolName: 'Copy diff',
    label: 'Pricing',
    finding: pricing,
  }), reviewer());

  assert.equal(first.data.action, 'created');
  assert.equal(second.data.action, 'created');
  assert.notEqual(first.data.key, second.data.key);
  assert.equal(created, 2);

  const heroWork = await readWorkItem(canvasKey, 'epic:ET-1', PAGE, 'copy-diff', 'Hero');
  const pricingWork = await readWorkItem(canvasKey, 'epic:ET-1', PAGE, 'copy-diff', 'Pricing');
  assert.equal(heroWork.key, first.data.key);
  assert.equal(heroWork.label, 'Hero');
  assert.equal(pricingWork.key, second.data.key);
  assert.equal(pricingWork.label, 'Pricing');
  assert.equal(heroWork.findings[0].evidence.comparison, 'c1');
  assert.ok(Array.isArray(heroWork.findings[0].evidence.segments));

  const removed = await qaToggleFinding(payload({
    tool: 'copy-diff',
    toolName: 'Copy diff',
    label: 'Hero',
    finding: hero,
    onTicket: false,
  }), reviewer());
  assert.equal(removed.data.key, first.data.key);
  assert.equal(removed.data.action, 'emptied');
  assert.equal((await readWorkItem(canvasKey, 'epic:ET-1', PAGE, 'copy-diff', 'Pricing')).findings.length, 1);
});

test('S2-08: two simultaneous clicks on different findings both survive on one ticket', async () => {
  const [first, second] = await Promise.all([
    qaToggleFinding(payload({ finding: finding('Montefiore') }), reviewer()),
    qaToggleFinding(payload({ finding: finding('Necrology') }), reviewer()),
  ]);

  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(created, 1, 'only one ticket is filed');
  assert.equal(first.data.key, second.data.key);
  const work = await readWorkItem(canvasKey, 'epic:ET-1', PAGE, 'spelling');
  assert.equal(work.findings.length, 2, 'both findings survive the concurrent clicks');
  assert.deepEqual(
    work.findings.map((entry) => entry.key).sort(),
    ['spelling:Montefiore', 'spelling:Necrology'],
  );
});

test('a second click adds to the same ticket instead of creating another', async () => {
  await qaToggleFinding(payload(), reviewer());
  const second = await qaToggleFinding(payload({ finding: finding('Necrology') }), reviewer());

  assert.equal(second.data.action, 'updated');
  assert.equal(second.data.key, 'ET-2');
  assert.equal(second.data.count, 2);
  assert.equal(created, 1);
  assert.match(bodyText(updates.at(-1).fields.description), /Necrology/);
  assert.match(bodyText(updates.at(-1).fields.description), /Montefiore/);
});

test('clicking an on-ticket finding removes just that one and keeps the ticket', async () => {
  await qaToggleFinding(payload(), reviewer());
  await qaToggleFinding(payload({ finding: finding('Necrology') }), reviewer());

  const removed = await qaToggleFinding(
    payload({ finding: finding('Montefiore'), onTicket: false }),
    reviewer(),
  );

  assert.equal(removed.ok, true);
  assert.equal(removed.data.action, 'updated');
  assert.equal(removed.data.key, 'ET-2');
  assert.equal(removed.data.count, 1);
  assert.doesNotMatch(bodyText(updates.at(-1).fields.description), /Montefiore/);
  assert.match(bodyText(updates.at(-1).fields.description), /Necrology/);
});

test('removing the last finding empties the ticket and never deletes it', async () => {
  await qaToggleFinding(payload(), reviewer());
  const emptied = await qaToggleFinding(payload({ onTicket: false }), reviewer());

  assert.equal(emptied.data.action, 'emptied');
  assert.equal(emptied.data.key, 'ET-2');
  assert.equal(emptied.data.count, 0);
  assert.match(bodyText(updates.at(-1).fields.description), /No spelling suggestions at this time/);

  // Still there, and still this round's work item: clicking it back on updates
  // the same ticket rather than filing a new one.
  const work = await readWorkItem(canvasKey, 'epic:ET-1', PAGE, 'spelling');
  assert.equal(work.key, 'ET-2');

  const restored = await qaToggleFinding(payload(), reviewer());
  assert.equal(restored.data.action, 'updated');
  assert.equal(restored.data.key, 'ET-2');
  assert.equal(created, 1);
});

test('removing a finding before any ticket exists does nothing', async () => {
  const result = await qaToggleFinding(payload({ onTicket: false }), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.action, 'none');
  assert.equal(result.data.key, null);
  assert.equal(created, 0);
});

test('a canvas with no container is refused before anything is written', async () => {
  resetKvs();
  const canvas = await ensureCanvasRecord({ name: 'Checkout review' });

  const result = await qaToggleFinding(payload({ canvasId: canvas.record.key }), reviewer());
  assert.equal(result.error.code, 'NO_CONTAINER');
  assert.equal(created, 0);
});

test('a click from an earlier round cannot update the old ticket', async () => {
  await qaToggleFinding(payload(), reviewer());
  await writeContainer(canvasKey, { mode: 'epic', epicKey: 'ET-9', projectKey: 'ET' });

  const stale = await qaToggleFinding(payload(), reviewer());
  assert.equal(stale.error.code, 'CONTAINER_MISMATCH');
  assert.equal(updates.length, 0);
});

test('a missing work item record adopts the round ticket instead of filing a second one', async () => {
  // The ticket exists and is recorded for this page and round, but the
  // identity record write was lost.
  await writeTicket(canvasKey, PAGE, {
    key: 'ET-5',
    tool: 'spelling',
    roundId: 'epic:ET-1',
  });

  const result = await qaToggleFinding(payload(), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.action, 'updated');
  assert.equal(result.data.key, 'ET-5');
  assert.equal(created, 0);
});

test('project mode files a task with no parent', async () => {
  await writeContainer(canvasKey, { mode: 'project', projectKey: 'ET' });

  const result = await qaToggleFinding(payload({ roundId: 'project:ET' }), reviewer());

  assert.equal(result.ok, true);
  assert.equal(result.data.action, 'created');
  assert.equal(createdFields[0].parent, undefined);
  assert.equal(createdFields[0].project.key, 'ET');
});

test('the findings are written in page order, not click order', async () => {
  await qaToggleFinding(payload({
    finding: finding('Zebra', { evidence: { sentence: 'A zebra.', percent: '90' } }),
  }), reviewer());
  await qaToggleFinding(payload({
    finding: finding('Anchor', { evidence: { sentence: 'An anchor.', percent: '5' } }),
  }), reviewer());

  const text = bodyText(updates.at(-1).fields.description);
  assert.ok(text.indexOf('Anchor') < text.indexOf('Zebra'));
});

test('the ticket records the dictionary words that were skipped', async () => {
  const result = await qaToggleFinding(payload({ skippedWords: ['montefiore', 'taxol'] }), reviewer());

  assert.equal(result.ok, true);
  const body = bodyText(createdFields[0].description);
  assert.match(body, /Skipped by Custom Terms: /);
  assert.match(body, /montefiore, taxol/);

  const work = await readWorkItem(canvasKey, 'epic:ET-1', PAGE, 'spelling');
  assert.deepEqual(work.skippedWords, ['montefiore', 'taxol']);
});

test('the pack gate and the guest exclusion apply', async () => {
  const gated = await qaToggleFinding(payload(), reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');

  const guest = await qaToggleFinding(payload(), reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');
});

// RC-9: the metadata property refuses a URL over MAX_URL_CHARS, so the QA
// click must be refused before creating a ticket that would lose its property.
test('RC-9: a qaToggleFinding pageUrl over MAX_URL_CHARS is VALIDATION_ERROR and creates nothing', async () => {
  const overlong = `https://shopify.example/${'a'.repeat(MAX_URL_CHARS + 1)}`;
  assert.ok(overlong.length > MAX_URL_CHARS);

  const result = await qaToggleFinding(payload({ pageUrl: overlong }), reviewer());

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'VALIDATION_ERROR');
  assert.match(result.error.message, new RegExp(`${MAX_URL_CHARS} characters or fewer`));
  assert.equal(created, 0, 'no ticket was created');
  assert.deepEqual(updates, [], 'no update was issued');
});

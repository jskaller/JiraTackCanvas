import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { writeContainer, writeEpic, writeTicket } from '../../lib/qaTickets.js';
import { writeDraft, writeWizardTicket } from '../../lib/qaWizard.js';
import { qaGetTickets } from './qaGetTickets.js';

let CANVAS = null;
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

function payload(extra = {}) {
  return { canvasId: CANVAS, pageUrl: PAGE, ...extra };
}

beforeEach(async () => {
  resetKvs();
  const { record } = await ensureCanvasRecord({ name: 'Fixture canvas' });
  CANVAS = record.key;
});

test('a page with nothing raised returns no epic and no tickets', async () => {
  const result = await qaGetTickets(payload(), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.epic, null);
  assert.deepEqual(result.data.tickets, []);
});

test('the epic and this page’s tickets come back, newest key first', async () => {
  const canvasKey = CANVAS;
  const page = 'https://shopify.example/pricing';

  await writeEpic(canvasKey, { key: 'DEV-3', url: 'https://example/browse/DEV-3' });
  await writeTicket(canvasKey, page, { key: 'DEV-9', tool: 'spelling', roundId: 'epic:DEV-3' });
  await writeTicket(canvasKey, page, { key: 'DEV-12', tool: 'copy-diff', label: 'Brief', roundId: 'epic:DEV-3' });
  // Another page's ticket must not leak into this page's list.
  await writeTicket(canvasKey, 'https://shopify.example/other', { key: 'DEV-50', tool: 'links', roundId: 'epic:DEV-3' });

  const result = await qaGetTickets(payload(), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.epic.key, 'DEV-3');
  assert.deepEqual(result.data.tickets.map((ticket) => ticket.key), ['DEV-12', 'DEV-9']);
  assert.equal(result.data.tickets[0].label, 'Brief');
  assert.deepEqual(result.data.earlier, []);
});

test('a ticket from an earlier round is listed as earlier, not as this round', async () => {
  const canvasKey = CANVAS;
  const page = 'https://shopify.example/pricing';

  await writeContainer(canvasKey, { mode: 'epic', epicKey: 'DEV-7', projectKey: 'TEST' });
  await writeTicket(canvasKey, page, { key: 'DEV-8', tool: 'spelling', roundId: 'epic:DEV-3' });

  const result = await qaGetTickets(payload(), reviewer());
  assert.deepEqual(result.data.tickets, []);
  assert.deepEqual(result.data.earlier.map((ticket) => ticket.key), ['DEV-8']);
  assert.equal(result.data.container.roundId, 'epic:DEV-7');
});

test('guests and installations without the pack are refused', async () => {
  const guest = await qaGetTickets(payload(), reviewer({ scope: 'guest_create' }));
  assert.equal(guest.error.code, 'INSUFFICIENT_SCOPE');

  const gated = await qaGetTickets(payload(), reviewer({ qaAvailable: false }));
  assert.equal(gated.error.code, 'UPGRADE_REQUIRED');
});

test('a missing page is a bad request, not an empty list', async () => {
  const result = await qaGetTickets({ canvasId: CANVAS }, reviewer());
  assert.equal(result.error.code, 'BAD_REQUEST');
});

test('wizard drafts and submitted ticket states come back for the page', async () => {
  const finding = { key: 'spelling:dictionary|wrod', rule: 'dictionary', severity: 'warning', message: '"wrod"' };
  await writeDraft('acc-reviewer-1', CANVAS, PAGE, 'spelling', {
    ticket: { projectKey: 'TEST', issueTypeId: '10001', summary: 'Draft summary' },
    staged: [{ label: '', finding }],
    descriptionText: 'Draft description',
    descriptionEdited: true,
    scanAt: '2026-12-18T12:00:00.000Z',
  });
  await writeWizardTicket(CANVAS, PAGE, 'spelling', '', {
    key: 'DEV-9',
    ticket: { projectKey: 'TEST', issueTypeId: '10001', summary: 'Submitted summary' },
    staged: [{ label: '', finding }],
    descriptionText: 'Submitted description',
    descriptionEdited: false,
    scanAt: '2026-12-18T11:00:00.000Z',
  });

  const result = await qaGetTickets(payload(), reviewer());
  assert.equal(result.ok, true);
  assert.equal(result.data.wizard.drafts.length, 1);
  assert.equal(result.data.wizard.drafts[0].tool, 'spelling');
  assert.equal(result.data.wizard.drafts[0].descriptionEdited, true);
  assert.equal(result.data.wizard.submitted.length, 1);
  assert.equal(result.data.wizard.submitted[0].tool, 'spelling');
  assert.equal(result.data.wizard.submitted[0].key, 'DEV-9');
  assert.equal(result.data.wizard.submitted[0].staged[0].finding.rule, 'dictionary');
});

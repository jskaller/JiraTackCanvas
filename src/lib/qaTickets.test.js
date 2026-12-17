import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, setKvsQueryFailure } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  compactFindings,
  epicStorageKey,
  isTicketKey,
  keyNumber,
  listCanvasTickets,
  listTickets,
  readContainer,
  readEpic,
  readTicket,
  readWorkItem,
  roundIdFor,
  sortTickets,
  workItemStorageKey,
  workStorageKey,
  writeContainer,
  writeEpic,
  writeTicket,
  writeWorkItem,
} from './qaTickets.js';

const CANVAS = 'Fixture canvas';
const PAGE = 'https://shopify.example/pricing?utm_source=mail&currency=USD';

beforeEach(() => {
  resetKvs();
});

test('a Jira key is the only thing accepted as a ticket key', () => {
  assert.equal(isTicketKey('DEV-12'), true);
  assert.equal(isTicketKey('MY_PROJECT-1'), true);
  assert.equal(isTicketKey('dev-12'), false);
  assert.equal(isTicketKey('DEV-'), false);
  assert.equal(isTicketKey(''), false);
  assert.equal(isTicketKey(null), false);
});

test('the key number orders tickets, not the string', () => {
  assert.equal(keyNumber('DEV-9'), 9);
  assert.equal(keyNumber('DEV-100'), 100);
  assert.equal(keyNumber('nonsense'), 0);
  assert.deepEqual(
    sortTickets([{ key: 'DEV-9' }, { key: 'DEV-100' }, { key: 'DEV-12' }]).map((ticket) => ticket.key),
    ['DEV-100', 'DEV-12', 'DEV-9'],
  );
});

test('the epic round-trips per canvas', async () => {
  assert.equal(await readEpic(CANVAS), null);

  assert.equal(await writeEpic(CANVAS, { key: 'DEV-3', url: 'https://example/browse/DEV-3' }), true);
  const epic = await readEpic(CANVAS);
  assert.equal(epic.key, 'DEV-3');
  assert.equal(epic.url, 'https://example/browse/DEV-3');

  // A different canvas is a different epic.
  assert.equal(await readEpic('Another canvas'), null);
});

test('an epic write refuses a key Jira could not have issued', async () => {
  assert.equal(await writeEpic(CANVAS, { key: 'not a key' }), false);
  assert.equal(await readEpic(CANVAS), null);
});

test('a work item round-trips for its canvas and page', async () => {
  await writeTicket(CANVAS, PAGE, {
    key: 'DEV-12',
    tool: 'copy-diff',
    label: 'Marketing brief',
    bodyHash: 'abc123',
  });

  const ticket = await readTicket(CANVAS, PAGE, 'DEV-12');
  assert.equal(ticket.tool, 'copy-diff');
  assert.equal(ticket.label, 'Marketing brief');
  assert.equal(ticket.bodyHash, 'abc123');

  // The same key on another page is a different work item.
  assert.equal(await readTicket(CANVAS, 'https://shopify.example/other', 'DEV-12'), null);
  // Guests cannot smuggle a non-key in.
  assert.equal(await readTicket(CANVAS, PAGE, 'DEV-12 OR 1=1'), null);
});

test('listing returns this page only, newest key first', async () => {
  await writeTicket(CANVAS, PAGE, { key: 'DEV-9', tool: 'spelling' });
  await writeTicket(CANVAS, PAGE, { key: 'DEV-12', tool: 'copy-diff', label: 'Brief' });
  await writeTicket(CANVAS, PAGE, { key: 'DEV-100', tool: 'links' });
  await writeTicket(CANVAS, 'https://shopify.example/other', { key: 'DEV-50', tool: 'links' });

  const tickets = await listTickets(CANVAS, PAGE);
  assert.deepEqual(tickets.map((ticket) => ticket.key), ['DEV-100', 'DEV-12', 'DEV-9']);
  assert.equal(tickets[1].label, 'Brief');
});

test('tracking parameters do not split the page map', async () => {
  await writeTicket(CANVAS, PAGE, { key: 'DEV-12', tool: 'copy-diff' });

  // utm_* is stripped by normalisation, so the same page with a campaign tag
  // still finds its tickets.
  const tickets = await listTickets(CANVAS, 'https://shopify.example/pricing?currency=USD');
  assert.deepEqual(tickets.map((ticket) => ticket.key), ['DEV-12']);

  // A different page is a different map: query strings that carry meaning stay.
  assert.deepEqual(await listTickets(CANVAS, 'https://shopify.example/pricing'), []);
});

test('storage keys never embed the canvas name or the URL', () => {
  assert.equal(epicStorageKey(CANVAS).includes('Fixture'), false);
  assert.equal(workStorageKey(CANVAS, PAGE, 'DEV-12').includes('shopify'), false);
  assert.equal(workStorageKey(CANVAS, PAGE, 'DEV-12').endsWith('DEV-12'), true);
});

test('a round is the epic, or the project when there is no epic', () => {
  assert.equal(roundIdFor({ mode: 'epic', epicKey: 'ET-1' }), 'epic:ET-1');
  assert.equal(roundIdFor({ mode: 'epic', epicKey: 'nonsense' }), null);
  assert.equal(roundIdFor({ mode: 'project', projectKey: 'et' }), 'project:ET');
  assert.equal(roundIdFor({ mode: 'project', projectKey: '' }), null);
});

test('the container round-trips with its project and assignee', async () => {
  assert.equal(await readContainer(CANVAS), null);

  assert.equal(await writeContainer(CANVAS, {
    mode: 'epic',
    epicKey: 'ET-1',
    projectKey: 'ET',
    assigneeId: 'acc-qa',
    assigneeName: 'Alex',
    url: 'https://example/browse/ET-1',
  }), true);

  const container = await readContainer(CANVAS);
  assert.equal(container.mode, 'epic');
  assert.equal(container.epicKey, 'ET-1');
  assert.equal(container.projectKey, 'ET');
  assert.equal(container.assigneeId, 'acc-qa');
  assert.equal(container.assigneeName, 'Alex');
  assert.equal(container.roundId, 'epic:ET-1');
});

test('re-binding the same epic keeps the round; a different epic starts a new one', async () => {
  await writeContainer(CANVAS, { mode: 'epic', epicKey: 'ET-1', projectKey: 'ET' });
  const first = await readContainer(CANVAS);
  assert.ok(first.startedAt);

  await new Promise((resolve) => { setTimeout(resolve, 2); });
  await writeContainer(CANVAS, { mode: 'epic', epicKey: 'ET-1', projectKey: 'ET', assigneeId: 'acc-qa' });
  const same = await readContainer(CANVAS);
  assert.equal(same.startedAt, first.startedAt);
  assert.equal(same.assigneeId, 'acc-qa');

  await writeContainer(CANVAS, { mode: 'epic', epicKey: 'ET-9', projectKey: 'ET' });
  const next = await readContainer(CANVAS);
  assert.equal(next.roundId, 'epic:ET-9');
  assert.notEqual(next.startedAt, first.startedAt);
});

test('a project container has no epic and still defines a round', async () => {
  await writeContainer(CANVAS, { mode: 'project', projectKey: 'et' });
  const container = await readContainer(CANVAS);
  assert.equal(container.mode, 'project');
  assert.equal(container.epicKey, null);
  assert.equal(container.roundId, 'project:ET');
});

test('a work item is one deterministic read, scoped by round and page', async () => {
  assert.equal(await readWorkItem(CANVAS, 'epic:ET-1', PAGE, 'spelling'), null);

  assert.equal(await writeWorkItem(CANVAS, 'epic:ET-1', PAGE, 'spelling', {
    key: 'ET-2',
    findings: [{ key: 'spelling:k1', message: '"Montefiore"' }],
    bodyHash: 'abc',
  }), true);

  const item = await readWorkItem(CANVAS, 'epic:ET-1', PAGE, 'spelling');
  assert.equal(item.key, 'ET-2');
  assert.equal(item.status, 'ready');
  assert.equal(item.findings.length, 1);
  assert.equal(item.findings[0].message, '"Montefiore"');

  // A new round does not inherit the association: that is the reset.
  assert.equal(await readWorkItem(CANVAS, 'epic:ET-9', PAGE, 'spelling'), null);
  // A different tool is a different work item.
  assert.equal(await readWorkItem(CANVAS, 'epic:ET-1', PAGE, 'grammar'), null);
  // A different page too.
  assert.equal(await readWorkItem(CANVAS, 'epic:ET-1', 'https://shopify.example/other', 'spelling'), null);
});

test('a work item label is part of the key, so comparisons do not collide', async () => {
  await writeWorkItem(CANVAS, 'epic:ET-1', PAGE, 'copy-diff', {
    key: 'ET-2',
    label: 'Hero',
    findings: [{ key: 'copy-diff:hero' }],
  });
  await writeWorkItem(CANVAS, 'epic:ET-1', PAGE, 'copy-diff', {
    key: 'ET-3',
    label: 'Pricing',
    findings: [{ key: 'copy-diff:pricing' }],
  });

  const hero = await readWorkItem(CANVAS, 'epic:ET-1', PAGE, 'copy-diff', 'Hero');
  const pricing = await readWorkItem(CANVAS, 'epic:ET-1', PAGE, 'copy-diff', 'Pricing');
  assert.equal(hero.key, 'ET-2');
  assert.equal(hero.label, 'Hero');
  assert.equal(pricing.key, 'ET-3');
  assert.equal(pricing.label, 'Pricing');
  assert.notEqual(
    workItemStorageKey(CANVAS, 'epic:ET-1', PAGE, 'copy-diff', 'Hero'),
    workItemStorageKey(CANVAS, 'epic:ET-1', PAGE, 'copy-diff', 'Pricing'),
  );
});

test('compact findings keep the comparison and diff sentences', () => {
  const findings = compactFindings([{
    key: 'copy-diff:hero',
    message: 'Differs from the reference',
    evidence: {
      actual: 'Old hero line',
      expected: 'New hero line',
      comparison: 'c1',
      segments: [
        { type: 'same', text: 'Old' },
        { type: 'removed', text: 'hero' },
        { type: 'added', text: 'new' },
        { type: 'same', text: 'line' },
      ],
    },
  }]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].evidence.actual, 'Old hero line');
  assert.equal(findings[0].evidence.expected, 'New hero line');
  assert.equal(findings[0].evidence.comparison, 'c1');
  assert.ok(findings[0].evidence.segments.some((segment) => segment.type === 'removed'));
});

test('a work item storage key refuses an id JiraTack did not issue', () => {
  assert.equal(workItemStorageKey(CANVAS, 'epic:ET-1', PAGE, 'Spelling!'), null);
  assert.equal(workItemStorageKey(CANVAS, '', PAGE, 'spelling'), null);
  assert.equal(workItemStorageKey(CANVAS, 'epic:ET-1', PAGE, 'spelling').includes('shopify'), false);
});

test('stored findings are capped so the record always fits', () => {
  const long = 'x'.repeat(1000);
  const findings = compactFindings([
    { key: 'k1', message: long, target: long, fix: long, evidence: { context: long, segments: [{ text: long }] } },
    { key: '', message: 'no key' },
    null,
  ]);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].key, 'k1');
  assert.ok(findings[0].message.length <= 300);
  assert.ok(JSON.stringify(findings[0].evidence).length <= 700);
  assert.equal(findings[0].evidence.context.slice(0, 1), 'x');
});

test('the page listing says which round filed each ticket', async () => {
  await writeTicket(CANVAS, PAGE, { key: 'ET-2', tool: 'spelling', roundId: 'epic:ET-1' });
  await writeTicket(CANVAS, PAGE, { key: 'ET-3', tool: 'spelling' });

  const tickets = await listTickets(CANVAS, PAGE);
  assert.equal(tickets.find((ticket) => ticket.key === 'ET-2').roundId, 'epic:ET-1');
  assert.equal(tickets.find((ticket) => ticket.key === 'ET-3').roundId, null);
});

// RA-8: a failed canvas work-list read used to be projected as an empty list,
// so the epic index was rewritten without any tickets. Strict mode throws.
test('RA-8: listCanvasTickets strict mode throws on a query failure', async () => {
  setKvsQueryFailure(['qaWork:']);

  await assert.rejects(
    () => listCanvasTickets(CANVAS, { strict: true }),
    /Injected KVS query failure\./,
  );
  assert.deepEqual(await listCanvasTickets(CANVAS), [], 'the non-strict listing still degrades');
});

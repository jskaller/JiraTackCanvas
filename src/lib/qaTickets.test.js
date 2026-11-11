import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  epicStorageKey,
  isTicketKey,
  keyNumber,
  listTickets,
  readEpic,
  readTicket,
  sortTickets,
  workStorageKey,
  writeEpic,
  writeTicket,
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

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  resetApi,
  onRequest,
  onPath,
  jsonResponse,
  apiCalls,
  unmatchedRequests,
} from '../../../scripts/test-support/stubs/forge-api.mjs';
import {
  resetKvs,
  seedKvs,
  readKvs,
  readKvsTtl,
  kvsKeys,
  kvsStats,
  setKvsFailure,
  setKvsGetFailure,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { epicPanelData } from './epic.js';
import { jiraIssue, pinMetadata, searchPage } from '../../../scripts/test-support/fixtures.mjs';

/**
 * M-14 regression: `epicPanelData` ran the up-to-2,000-issue
 * `labels = "jiratack"` totals scan (up to 20 Jira requests) on **every render**
 * of an epic panel. The scan is now cached per viewer in
 * `epicCanvasTotals:<accountId>` for ten minutes (D109), with the record's `at`
 * checked on read because Forge removes expired keys asynchronously (D108).
 *
 * The finding is (b): a second resolve for the same viewer must issue zero
 * totals scans. Everything else here is either the documented cache behaviour
 * (a, c–j) or the panel semantics that must not regress while the call site
 * moved from `countCanvasTotals()` to `loadCanvasTotals(context)`.
 *
 * The stub does not carry a viewer identity, so a per-viewer scan is proved by
 * a queue of answers (c) and by the cache keys themselves.
 */

const CONTEXT = { accountId: 'acc-viewer-1' };
const CACHE_KEY = `epicCanvasTotals:${CONTEXT.accountId}`;

const ALPHA = 'c-alpha';
const BETA = 'c-beta';
const GAMMA = 'c-gamma';
const ORPHAN = 'c-orphan';

const CART = 'https://shop.example/cart';
const CHECKOUT = 'https://shop.example/checkout';

const TOTALS_UNAVAILABLE = 'Canvas totals are unavailable right now; showing epic counts only.';
const TOTALS_TRUNCATED = 'Canvas totals may be incomplete: the ticket scan hit its cap.';

const isSearch = (call) => call.method === 'POST' && call.path.includes('/search/jql');
const isTotalsScan = (call) => isSearch(call)
  && call.body && call.body.jql === 'labels = "jiratack"';
const isCompanyQuery = (call) => isSearch(call)
  && call.body && String(call.body.jql).startsWith('"Epic Link" =');
const isTeamQuery = (call) => isSearch(call)
  && call.body && String(call.body.jql).startsWith('parent =');

function totalsScans() {
  return apiCalls().filter(isTotalsScan);
}

/** A search hit carrying a pin, as enhanced search returns it. */
function ticket(key, canvasId, url = CART) {
  return jiraIssue({
    key,
    metadata: pinMetadata({ canvas: `Canvas ${canvasId}`, canvasId, url }),
  });
}

/** Big enough for one totals page, with unique keys and URLs. */
function totalsIssues(counts, prefix = 'TOT') {
  const issues = [];
  for (const [canvasId, count] of Object.entries(counts)) {
    for (let i = 0; i < count; i += 1) {
      issues.push(ticket(`${prefix}-${canvasId}-${i}`, canvasId, `https://shop.example/${canvasId}/${i}`));
    }
  }
  return issues;
}

function stubServerInfo() {
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://stub.atlassian.net' }));
}

/**
 * Register the two epic searches. An array answers 200; `{ status }` answers
 * that status, which is how a failed query is simulated.
 */
function stubEpicQueries({ company = [], team = [] } = {}) {
  const answer = (value) => (Array.isArray(value)
    ? jsonResponse(200, searchPage(value))
    : jsonResponse(value.status, { errorMessages: ['injected failure'] }));
  onRequest(isCompanyQuery, () => answer(company));
  onRequest(isTeamQuery, () => answer(team));
}

function stubTotalsIssues(issues) {
  onRequest(isTotalsScan, () => jsonResponse(200, searchPage(issues)));
}

async function panel(context = CONTEXT) {
  const result = await epicPanelData(context, { epicKey: 'EPIC-1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(unmatchedRequests(), []);
  return result.data;
}

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('M-14(a): cold — one scan, counts per canvas, cached for ten minutes', async () => {
  seedKvs({
    [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' },
    [`canvas:${BETA}`]: { key: BETA, name: 'Beta Canvas' },
  });
  stubEpicQueries({
    company: [
      ticket('EPIC-1', ALPHA, CART),
      ticket('EPIC-2', ALPHA, CHECKOUT),
    ],
    team: [ticket('EPIC-3', BETA, CART)],
  });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5, [BETA]: 3 }));
  stubServerInfo();

  const data = await panel();

  assert.deepEqual(data.canvases.map((canvas) => canvas.canvasName), ['Alpha Canvas', 'Beta Canvas']);
  const [alpha, beta] = data.canvases;
  assert.deepEqual(
    { epic: alpha.epicTicketCount, total: alpha.totalTicketCount, urls: alpha.urlCount },
    { epic: 2, total: 5, urls: 2 },
  );
  assert.deepEqual(
    { epic: beta.epicTicketCount, total: beta.totalTicketCount, urls: beta.urlCount },
    { epic: 1, total: 3, urls: 1 },
  );
  assert.deepEqual(data.warnings, []);
  assert.equal(data.jiraBaseUrl, 'https://stub.atlassian.net');

  assert.equal(totalsScans().length, 1, 'a cold panel runs exactly one totals scan');
  const cached = readKvs(CACHE_KEY);
  assert.equal(typeof cached.at, 'number', 'the envelope records when it was written');
  assert.deepEqual(cached.totals, { [ALPHA]: 5, [BETA]: 3 });
  assert.equal(cached.truncated, false);
  assert.deepEqual(
    readKvsTtl(CACHE_KEY),
    { value: 10, unit: 'MINUTES' },
    'the stored record asks the platform for the documented ten-minute lifetime',
  );
});

test('M-14(b): warm — a second resolve issues zero totals scans', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  const cold = await panel();
  const mark = apiCalls().length;
  const setsAfterCold = kvsStats().sets;

  const warm = await panel();

  const delta = apiCalls().slice(mark);
  const warmTotals = delta.filter(isTotalsScan).length;
  assert.equal(warmTotals, 0, `expected 0 totals scans on the warm call, got ${warmTotals}`);
  assert.equal(delta.filter(isSearch).length, 2, 'the epic queries are deliberately not cached');
  assert.equal(delta.length, 3, 'a warm panel is two epic searches plus serverInfo');
  assert.deepEqual(warm.canvases, cold.canvases, 'the cached counts are the same counts');
  assert.equal(kvsStats().sets, setsAfterCold, 'a cache hit writes nothing');
});

test('M-14(c): totals are cached per viewer, not per installation', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubServerInfo();

  let scan = 0;
  onRequest(isTotalsScan, () => {
    scan += 1;
    // The second viewer's permissions yield a different answer.
    return jsonResponse(200, searchPage(totalsIssues({ [ALPHA]: scan === 1 ? 5 : 9 })));
  });

  const first = await panel({ accountId: 'acc-viewer-1' });
  const firstCache = readKvs('epicCanvasTotals:acc-viewer-1');
  assert.equal(first.canvases[0].totalTicketCount, 5);

  const second = await panel({ accountId: 'acc-viewer-2' });

  assert.equal(scan, 2, 'viewer 2 performs its own scan');
  assert.equal(second.canvases[0].totalTicketCount, 9, 'viewer 2 must not read viewer 1\'s counts');
  assert.deepEqual(
    kvsKeys().filter((key) => key.startsWith('epicCanvasTotals:')).sort(),
    ['epicCanvasTotals:acc-viewer-1', 'epicCanvasTotals:acc-viewer-2'],
    'each viewer has a distinct cache key',
  );
  assert.equal(readKvs('epicCanvasTotals:acc-viewer-2').totals[ALPHA], 9);
  assert.deepEqual(
    readKvs('epicCanvasTotals:acc-viewer-1'),
    firstCache,
    'viewer 2 must not overwrite viewer 1\'s entry',
  );
});

test('M-14(d): a record past ten minutes is rescanned though the key still exists', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  // Forge removes expired keys asynchronously, so the record is still readable
  // after its nominal expiry (D108). Only the `at` check can reject it.
  const staleAt = Date.now() - 11 * 60 * 1000;
  seedKvs({ [CACHE_KEY]: { at: staleAt, totals: { [ALPHA]: 999 }, truncated: false } });

  const data = await panel();

  assert.equal(data.canvases[0].totalTicketCount, 5, 'the stale cached count must not be served');
  assert.equal(totalsScans().length, 1, 'a stale record forces a scan');
  const refreshed = readKvs(CACHE_KEY);
  assert.ok(refreshed.at > staleAt, 'the record is refreshed, not left stale');
  assert.deepEqual(refreshed.totals, { [ALPHA]: 5 });
});

test('M-14(d2): a record exactly at the ten-minute boundary is stale', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  const staleAt = Date.now() - 10 * 60 * 1000;
  seedKvs({ [CACHE_KEY]: { at: staleAt, totals: { [ALPHA]: 999 }, truncated: false } });

  const data = await panel();

  assert.equal(data.canvases[0].totalTicketCount, 5, 'the boundary is expired, not fresh');
  assert.equal(totalsScans().length, 1);
});

test('M-14(e): a truncated scan is cached and the warm panel still warns', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubServerInfo();

  let pages = 0;
  onRequest(isTotalsScan, () => {
    pages += 1;
    return jsonResponse(200, {
      issues: Array.from({ length: 100 }, (_, i) => (
        ticket(`TOT-${pages}-${i}`, ALPHA, `https://shop.example/${pages}/${i}`)
      )),
      isLast: false,
      nextPageToken: `page-${pages + 1}`,
    });
  });

  const cold = await panel();
  assert.equal(pages, 20, 'the scan stops at the 2,000-issue cap');
  assert.equal(cold.canvases[0].totalTicketCount, 2000);
  assert.deepEqual(cold.warnings, [TOTALS_TRUNCATED]);
  assert.equal(readKvs(CACHE_KEY).truncated, true);

  const mark = apiCalls().length;
  const warm = await panel();

  assert.equal(apiCalls().slice(mark).filter(isTotalsScan).length, 0, 'the warm call must not rescan');
  assert.deepEqual(warm.warnings, [TOTALS_TRUNCATED], 'the cached truncated flag must survive');
  assert.equal(warm.canvases[0].totalTicketCount, 2000);
});

test('M-14(f): a failed scan warns, falls back, and is not cached', async () => {
  seedKvs({
    [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' },
    [`canvas:${BETA}`]: { key: BETA, name: 'Beta Canvas' },
  });
  stubEpicQueries({
    company: [ticket('EPIC-1', ALPHA, CART), ticket('EPIC-2', ALPHA, CHECKOUT)],
    team: [ticket('EPIC-3', BETA, CART)],
  });
  onRequest(isTotalsScan, () => jsonResponse(500, { errorMessages: ['totals down'] }));
  stubServerInfo();

  const first = await panel();

  assert.deepEqual(first.warnings, [TOTALS_UNAVAILABLE]);
  const [alpha, beta] = first.canvases;
  assert.equal(alpha.totalTicketCount, alpha.epicTicketCount, 'fallback is the epic count');
  assert.equal(beta.totalTicketCount, beta.epicTicketCount);
  assert.equal(readKvs(CACHE_KEY), undefined, 'a failed scan is not cached');
  assert.deepEqual(
    kvsKeys().filter((key) => key.startsWith('epicCanvasTotals:')),
    [],
  );

  await panel();
  assert.equal(totalsScans().length, 2, 'the next render retries the scan');
  assert.equal(readKvs(CACHE_KEY), undefined);
});

/**
 * Run one malformed-envelope case from a clean store and return what the panel
 * did. `seed` is the cache record; everything else is the happy-path fixture.
 */
async function panelWithCacheRecord(seed) {
  resetKvs();
  resetApi();
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();
  seedKvs({ [CACHE_KEY]: seed });

  const data = await panel();
  return { data, scans: totalsScans().length };
}

test('M-14(g): a cache record with no usable age is ignored', async () => {
  const cases = [
    { label: 'at missing', record: { totals: { [ALPHA]: 999 } } },
    { label: 'at is a string', record: { at: 'yesterday', totals: { [ALPHA]: 999 } } },
    // `typeof NaN === 'number'`, so these need the finiteness check, not a type check.
    { label: 'at is NaN', record: { at: NaN, totals: { [ALPHA]: 999 } } },
    { label: 'at is Infinity', record: { at: Infinity, totals: { [ALPHA]: 999 } } },
  ];

  for (const malformed of cases) {
    const { data, scans } = await panelWithCacheRecord(malformed.record);
    assert.equal(scans, 1, `${malformed.label}: must rescan`);
    assert.equal(data.canvases[0].totalTicketCount, 5, `${malformed.label}: must show live totals`);
  }
});

/**
 * A record that cannot be read whole is rejected rather than partially used:
 * dropping one unusable entry would show the epic count as that canvas's total
 * for the rest of the window, with no warning. So `null`, an array and a single
 * non-numeric value all force the scan.
 */
test('M-14(g2): a cache record with no usable totals is ignored', async () => {
  const cases = [
    { label: 'totals is null', record: { at: Date.now(), totals: null } },
    { label: 'totals is an array', record: { at: Date.now(), totals: [999] } },
    { label: 'totals has a non-number', record: { at: Date.now(), totals: { [ALPHA]: 'lots', [BETA]: 2 } } },
    { label: 'totals has a negative count', record: { at: Date.now(), totals: { [ALPHA]: -1 } } },
  ];

  for (const malformed of cases) {
    const { data, scans } = await panelWithCacheRecord(malformed.record);
    assert.equal(scans, 1, `${malformed.label}: must rescan`);
    assert.equal(data.canvases[0].totalTicketCount, 5, `${malformed.label}: must show live totals`);
  }
});

/**
 * The other half of (g2): rejecting a malformed record must not reject a
 * legitimate one. Each record below is a cache hit (zero scans); W1's floor then
 * decides the displayed total. An empty map cannot supply the key, a zero count
 * is below the epic and is floored, a count above the epic is left alone, and a
 * large map is just an install with many canvases.
 */
test('M-14(g3): a well-formed record is still served from cache', async () => {
  const large = {};
  for (let i = 0; i < 300; i += 1) large[`c-canvas-${i}`] = i;
  large[ALPHA] = 4321;

  const cases = [
    { label: 'empty totals map', record: { at: Date.now(), totals: {}, truncated: false }, expected: 1 },
    { label: 'zero count', record: { at: Date.now(), totals: { [ALPHA]: 0 }, truncated: false }, expected: 1 },
    { label: 'count above the epic', record: { at: Date.now(), totals: { [ALPHA]: 7 }, truncated: false }, expected: 7 },
    { label: 'large valid map', record: { at: Date.now(), totals: large, truncated: false }, expected: 4321 },
  ];

  for (const valid of cases) {
    const { data, scans } = await panelWithCacheRecord(valid.record);
    assert.equal(scans, 0, `${valid.label}: a valid record must not rescan`);
    assert.equal(
      data.canvases[0].totalTicketCount,
      valid.expected,
      `${valid.label}: the cached count is used, with W1's floor applied`,
    );
  }
});

/**
 * W1: a canvas always holds at least its epic's tickets, so a total read from
 * the ten-minute cache may lag but must never be below the live epic count.
 * The auditor's reproduction is the warm half here: five tickets filed inside
 * the window gave `epicTicketCount 6, totalTicketCount 5`, which the panel
 * printed as "6 of 5". The second stub deliberately answers a *different*
 * total (99) so the assertion can only pass by reading the cache.
 */
test('M-14(W1): a warm total is floored at the live epic count', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });

  // Cold resolve: one ticket in the epic, five on the canvas.
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();
  const cold = await panel();
  assert.equal(cold.canvases[0].epicTicketCount, 1);
  assert.equal(cold.canvases[0].totalTicketCount, 5);
  assert.equal(totalsScans().length, 1);

  // Five tickets are filed; the epic now holds six, the cache still says five.
  resetApi();
  stubEpicQueries({
    company: Array.from({ length: 6 }, (_, i) => ticket(`EPIC-${i + 1}`, ALPHA, `${CART}?p=${i}`)),
  });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 99 }));
  stubServerInfo();

  const warm = await panel();

  assert.equal(totalsScans().length, 0, 'the floor must come from the cached total, not a rescan');
  assert.equal(warm.canvases[0].epicTicketCount, 6);
  assert.equal(warm.canvases[0].totalTicketCount, 6, 'the panel must never print "6 of 5"');
  assert.deepEqual(warm.warnings, []);
});

test('M-14(h): a context with no identity still works and writes no cache', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  const data = await panel({});

  assert.equal(data.canvases[0].totalTicketCount, 5);
  assert.equal(totalsScans().length, 1);
  assert.deepEqual(kvsKeys().filter((key) => key.startsWith('epicCanvasTotals:')), []);
  assert.equal(kvsStats().sets, 0, 'no identity means nothing may be cached');
  assert.equal(readKvs(CACHE_KEY), undefined);
});

test('M-14(h2): context.userId is the fallback key when accountId is absent', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  await panel({ userId: 'user-fallback' });

  assert.equal(readKvs('epicCanvasTotals:user-fallback').totals[ALPHA], 5);
});

test('M-14(h3): accountId wins over userId when both are present', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  await panel({ accountId: 'acc-primary', userId: 'user-secondary' });

  assert.equal(readKvs('epicCanvasTotals:acc-primary').totals[ALPHA], 5);
  assert.equal(
    readKvs('epicCanvasTotals:user-secondary'),
    undefined,
    'the losing identity must not get an entry',
  );
  assert.deepEqual(
    kvsKeys().filter((key) => key.startsWith('epicCanvasTotals:')),
    ['epicCanvasTotals:acc-primary'],
  );
});

test('M-14(i): a cache write failure still answers with live counts', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();
  setKvsFailure(['epicCanvasTotals:']);

  const data = await panel();

  assert.equal(data.canvases[0].totalTicketCount, 5);
  assert.deepEqual(data.warnings, [], 'a cache write failure is not a panel warning');
  assert.equal(totalsScans().length, 1);
  assert.equal(readKvs(CACHE_KEY), undefined, 'the write failed, so nothing is stored');
});

test('M-14(j): a cache read failure falls back to the live scan', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();
  setKvsGetFailure(['epicCanvasTotals:']);

  const data = await panel();

  assert.equal(data.canvases[0].totalTicketCount, 5);
  assert.equal(totalsScans().length, 1, 'a failed read must not skip the scan');
  assert.equal(readKvs(CACHE_KEY).totals[ALPHA], 5, 'the successful scan is still cached');
});

test('M-14(j2): a warm cache read failure rescans instead of failing the panel', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();
  // The entry is usable on paper; only the store read is broken.
  seedKvs({ [CACHE_KEY]: { at: Date.now(), totals: { [ALPHA]: 999 }, truncated: false } });
  setKvsGetFailure(['epicCanvasTotals:']);

  const data = await panel();

  assert.equal(data.canvases[0].totalTicketCount, 5, 'an unreadable entry must not be trusted');
  assert.equal(totalsScans().length, 1, 'the failed read falls through to the live scan');
  assert.equal(
    readKvs(CACHE_KEY).totals[ALPHA],
    5,
    'the successful scan is written (only the read was failing)',
  );
});

test('M-14(i2): a warm cache write failure still answers with live counts', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();
  const staleAt = Date.now() - 11 * 60 * 1000;
  seedKvs({ [CACHE_KEY]: { at: staleAt, totals: { [ALPHA]: 999 }, truncated: false } });
  setKvsFailure(['epicCanvasTotals:']);

  const data = await panel();

  assert.equal(data.canvases[0].totalTicketCount, 5, 'the live scan is used');
  assert.deepEqual(data.warnings, [], 'a failed refresh is not a panel warning');
  assert.equal(totalsScans().length, 1, 'the stale entry forces a scan');
  const stillStored = readKvs(CACHE_KEY);
  assert.equal(stillStored.at, staleAt, 'the failed write leaves the old record untouched');
  assert.deepEqual(stillStored.totals, { [ALPHA]: 999 });
});

test('M-14: a missing epicKey is BAD_REQUEST and issues no request', async () => {
  const missing = await epicPanelData(CONTEXT, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'BAD_REQUEST');

  const blank = await epicPanelData(CONTEXT, { epicKey: '' });
  assert.equal(blank.ok, false);
  assert.equal(blank.error.code, 'BAD_REQUEST');

  assert.deepEqual(apiCalls(), []);
});

test('M-14: both epic queries failing is INTERNAL and skips the totals scan', async () => {
  stubEpicQueries({ company: { status: 500 }, team: { status: 500 } });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  const result = await epicPanelData(CONTEXT, { epicKey: 'EPIC-1' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INTERNAL');
  // D98: generic copy + correlation id; the raw text stays in the log.
  assert.match(result.error.message, /Something went wrong/);
  assert.match(result.error.message, /ref [0-9a-f]{16}/);
  assert.equal(typeof result.error.details.correlationId, 'string');
  assert.equal(totalsScans().length, 0, 'a failing panel does not pay for the scan');
  assert.equal(readKvs(CACHE_KEY), undefined);
});

test('M-14: one failing epic query produces a warning and still resolves', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: { status: 500 }, team: [ticket('EPIC-1', ALPHA, CART)] });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  const data = await panel();

  assert.deepEqual(data.warnings, [
    'Company-managed query failed.',
  ]);
  assert.equal(data.canvases.length, 1);
  assert.equal(data.canvases[0].epicTicketCount, 1);
  assert.equal(totalsScans().length, 1);
});

test('RD-3: a team-managed query failure warns with fixed copy and still resolves', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({ company: [ticket('EPIC-1', ALPHA, CART)], team: { status: 500 } });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  const data = await panel();

  assert.deepEqual(data.warnings, ['Team-managed query failed.']);
  assert.equal(data.canvases.length, 1);
  assert.equal(data.canvases[0].epicTicketCount, 1);
  assert.equal(totalsScans().length, 1);
});

test('M-14: company- and team-managed results dedupe by issue key', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({
    company: [ticket('EPIC-1', ALPHA, CART)],
    team: [ticket('EPIC-1', ALPHA, CART)],
  });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  const data = await panel();

  assert.equal(data.canvases.length, 1);
  assert.equal(data.canvases[0].epicTicketCount, 1, 'the same ticket in both queries counts once');
});

test('M-14: urlCount counts distinct normalised URLs', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({
    company: [
      ticket('EPIC-1', ALPHA, `${CART}?utm_source=nav`),
      ticket('EPIC-2', ALPHA, CART),
      ticket('EPIC-3', ALPHA, CHECKOUT),
    ],
  });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 5 }));
  stubServerInfo();

  const data = await panel();

  assert.equal(data.canvases[0].epicTicketCount, 3);
  assert.equal(data.canvases[0].urlCount, 2, 'the tracking parameter must not create a second page');
});

test('M-14: a canvas with no record is labelled by its key', async () => {
  stubEpicQueries({ company: [ticket('EPIC-1', ORPHAN, CART)] });
  stubTotalsIssues(totalsIssues({ [ORPHAN]: 4 }));
  stubServerInfo();

  const data = await panel();

  assert.equal(data.canvases.length, 1);
  assert.equal(data.canvases[0].canvasKey, ORPHAN);
  assert.equal(data.canvases[0].canvasName, ORPHAN, 'a deleted record falls back to the key it still has');
  assert.equal(data.canvases[0].totalTicketCount, 4);
});

test('M-14: canvases are sorted by displayed name', async () => {
  seedKvs({
    [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Bravo Canvas' },
    [`canvas:${BETA}`]: { key: BETA, name: 'Alpha Canvas' },
    [`canvas:${GAMMA}`]: { key: GAMMA, name: 'Charlie Canvas' },
  });
  stubEpicQueries({
    company: [
      ticket('EPIC-1', GAMMA, CART),
      ticket('EPIC-2', ALPHA, CART),
      ticket('EPIC-3', BETA, CART),
    ],
  });
  stubTotalsIssues(totalsIssues({ [ALPHA]: 1, [BETA]: 1, [GAMMA]: 1 }));
  stubServerInfo();

  const data = await panel();

  assert.deepEqual(
    data.canvases.map((canvas) => canvas.canvasName),
    ['Alpha Canvas', 'Bravo Canvas', 'Charlie Canvas'],
  );
});

test('M-14: a canvas absent from the totals scan falls back to the epic count', async () => {
  seedKvs({ [`canvas:${ALPHA}`]: { key: ALPHA, name: 'Alpha Canvas' } });
  stubEpicQueries({
    company: [ticket('EPIC-1', ALPHA, CART), ticket('EPIC-2', ALPHA, CHECKOUT)],
  });
  stubTotalsIssues(totalsIssues({ [BETA]: 9 }));
  stubServerInfo();

  const data = await panel();

  assert.equal(data.canvases[0].canvasKey, ALPHA);
  assert.equal(
    data.canvases[0].totalTicketCount,
    2,
    'a missing canvas in the scan falls back to the epic count, not another canvas\'s count',
  );
});

test('S3-06: epic queries paginate and warn when the 2,000-ticket cap is hit', async () => {
  stubTotalsIssues([]);
  stubServerInfo();
  onRequest(isTeamQuery, () => jsonResponse(200, searchPage([])));
  let page = 0;
  onRequest(isCompanyQuery, () => {
    page += 1;
    return jsonResponse(200, {
      issues: Array.from({ length: 100 }, (_, index) => ({
        key: `EPIC-${page}-${index}`,
        fields: {},
        properties: {},
      })),
      isLast: false,
      nextPageToken: `page-${page + 1}`,
    });
  });

  const data = await panel();

  assert.equal(page, 20, 'the epic query pages up to the shared 2,000-ticket cap');
  assert.ok(data.warnings.includes('Epic tickets may be incomplete: the ticket scan hit its cap.'));
});

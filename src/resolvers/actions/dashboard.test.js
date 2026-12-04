import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvsStats, readKvs, resetKvs, seedKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { addCanvasFolder } from '../../lib/canvasFolders.js';
import { ensureCanvasRecord, readCanvasRecord, setCanvasThumbnail } from '../../lib/canvasRegistry.js';
import { dashboardAggregate } from './dashboard.js';
import { assignCanvasFolder } from './admin.js';
import {
  ADMIN_CONTEXT,
  THUMBNAIL,
  jiraIssue,
  pinMetadata,
  searchPage,
} from '../../../scripts/test-support/fixtures.mjs';

beforeEach(() => {
  resetKvs();
  resetApi();
  onPath('/rest/api/3/serverInfo', () => jsonResponse(200, { baseUrl: 'https://stub.atlassian.net' }));
});

function stubSearch(issues) {
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, searchPage(issues)), { method: 'POST' });
}

function stubProjects(keys) {
  onPath('/rest/api/3/project/search', () => jsonResponse(200, {
    values: keys.map((key) => ({ key })),
  }));
}

/**
 * A ticket written before `pin.canvasId` existed must group with the tickets
 * that have one. When it did not, the launcher listed the same canvas twice —
 * once keyed and once with no key.
 */
test('a legacy ticket joins the keyed canvas instead of forming a second one', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Shopify + Example.com' });
  stubSearch([
    jiraIssue({
      key: 'TEST-1',
      metadata: pinMetadata({
        canvas: 'Shopify + Example.com',
        url: 'https://shopify.example/',
      }),
      updated: '2026-11-01T10:00:00.000+0000',
    }),
    jiraIssue({
      key: 'TEST-2',
      metadata: pinMetadata({
        canvas: 'Shopify + Example.com',
        canvasId: record.key,
        url: 'https://shopify.example/cart',
      }),
      updated: '2026-11-02T10:00:00.000+0000',
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  const canvas = result.data.canvases[0];
  assert.equal(canvas.canvasKey, record.key);
  assert.equal(canvas.canvasName, 'Shopify + Example.com');
  assert.equal(canvas.ticketCount, 2);
  assert.equal(canvas.urlCount, 2);
});

test('a keyed canvas carries its seed ticket linkage from KVS', async () => {
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  const canvas = result.data.canvases[0];
  assert.equal(canvas.seedKey, 'KAN-118');
  assert.equal(canvas.seedProject, 'KAN');
  assert.deepEqual(result.data.ticketProjects, ['KAN']);
});

test('the master ticket link comes from the KVS guard, not Jira', async () => {
  seedKvs({
    installationConfig: { canvasTicketProject: 'KAN', projects: {} },
    'canvasMasterTicket:KAN': { key: 'KAN-120', updatedAt: 0 },
  });
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.masterTicket, { key: 'KAN-120', project: 'KAN' });
  assert.equal(result.data.ticketProject, 'KAN');
  assert.ok(!apiCalls().some((c) => c.path.includes('/issue/KAN-120')), 'no Jira lookup for the master');
});

test('no configured project means no master link', async () => {
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.equal(result.data.masterTicket, null);
  assert.equal(result.data.ticketProject, null);
});

test('the create panel is offered the ticket project first, then enabled projects', async () => {
  seedKvs({
    installationConfig: {
      projects: { DEV: { enabled: true }, OLD: { enabled: false }, ET: {} },
      canvasTicketProject: 'KAN',
    },
  });
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.createProjects, ['KAN', 'DEV', 'ET']);
});

test('lowercase config values surface as one uppercased project', async () => {
  seedKvs({
    installationConfig: {
      projects: { kan: { enabled: true } },
      canvasTicketProject: 'kan',
    },
  });
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.equal(result.data.ticketProject, 'KAN');
  assert.deepEqual(result.data.createProjects, ['KAN']);
});

test('no configured projects means no create options', async () => {
  seedKvs({ installationConfig: { projects: {} } });
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.createProjects, []);
});

test('the create panel merges the live Jira project list with the ticket project first', async () => {
  seedKvs({
    installationConfig: {
      projects: {},
      canvasTicketProject: 'KAN',
    },
  });
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);
  stubProjects(['DEV', 'KAN', 'OPS']);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.createProjects, ['KAN', 'DEV', 'OPS']);
});

test('projects disabled in settings are excluded from the live list', async () => {
  seedKvs({
    installationConfig: {
      projects: { OLD: { enabled: false } },
      canvasTicketProject: 'KAN',
    },
  });
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);
  stubProjects(['DEV', 'OLD']);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.createProjects, ['KAN', 'DEV']);
});

test('the label comes from the record after a rename, not from the tickets', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Old name' });
  stubSearch([
    jiraIssue({
      key: 'TEST-3',
      metadata: pinMetadata({ canvas: 'Old name', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.data.canvases[0].canvasName, 'Old name');
  assert.equal(result.data.canvases[0].canvasKey, record.key);
});

test('the card preview comes from the canvas record, so clearing shows at once', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cancer Pages' });
  stubSearch([
    jiraIssue({
      key: 'TEST-4',
      metadata: pinMetadata({ canvas: 'Cancer Pages', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const withoutPreview = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(withoutPreview.data.canvases[0].thumbnail, null);

  await setCanvasThumbnail(record.key, THUMBNAIL);
  const withPreview = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(withPreview.data.canvases[0].thumbnail, THUMBNAIL);
});

test('deleted canvases are filtered out of the aggregate', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Gone' });
  seedKvs({ installationConfig: { projects: {}, deletedCanvases: ['Gone'] } });
  stubSearch([
    jiraIssue({
      key: 'TEST-5',
      metadata: pinMetadata({ canvas: 'Gone', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.deepEqual(result.data.canvases, []);
});

test('the aggregate carries folders that hold no canvas', async () => {
  await addCanvasFolder('Empty folder');
  stubSearch([]);
  const result = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.folders, ['Empty folder']);
});

test('the seed ticket is not a review ticket, and the target page shows at zero', async () => {
  const { record } = await ensureCanvasRecord({
    name: 'Fresh',
    seedKey: 'TEST-30',
    targetUrl: 'https://example.com/',
  });
  stubSearch([
    jiraIssue({
      key: 'TEST-30',
      metadata: pinMetadata({ canvas: 'Fresh', canvasId: record.key, url: 'https://example.com/' }),
      statusCategory: 'done',
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});
  const canvas = result.data.canvases[0];
  assert.equal(canvas.ticketCount, 0);
  assert.equal(canvas.openCount, 0);
  assert.deepEqual(canvas.urls, [{ url: 'https://example.com/', ticketCount: 0 }]);
});

test('a folder move patches the warm summary instead of rescanning', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Move me' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Move me', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const first = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(first.data.canvases[0].folder, null);
  const searchesBefore = apiCalls().filter((call) => call.path.includes('/search/jql')).length;

  const moved = await assignCanvasFolder(ADMIN_CONTEXT, { canvasKey: record.key, folder: 'Design' });
  assert.equal(moved.ok, true);

  const second = await dashboardAggregate(ADMIN_CONTEXT, {});
  const searchesAfter = apiCalls().filter((call) => call.path.includes('/search/jql')).length;

  assert.equal(second.data.canvases[0].folder, 'Design');
  assert.ok(second.data.folders.includes('Design'));
  // The whole point: a move updates the cached summary instead of paying for
  // another Jira search.
  assert.equal(searchesAfter, searchesBefore);
});

test('open counts ignore Done tickets', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Mixed' });
  stubSearch([
    jiraIssue({
      key: 'TEST-6',
      metadata: pinMetadata({ canvas: 'Mixed', canvasId: record.key, url: 'https://example.com/a' }),
      statusCategory: 'done',
      statusName: 'Done',
    }),
    jiraIssue({
      key: 'TEST-7',
      metadata: pinMetadata({ canvas: 'Mixed', canvasId: record.key, url: 'https://example.com/b' }),
      statusCategory: 'indeterminate',
      statusName: 'In Progress',
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});
  const canvas = result.data.canvases[0];

  assert.equal(canvas.ticketCount, 2);
  assert.equal(canvas.openCount, 1);
});

test('a pre-5.72 preview key is adopted onto the record and then removed', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Legacy preview' });
  seedKvs({ [`canvasThumb:${record.key}`]: { v: 2, dataUrl: THUMBNAIL } });
  stubSearch([
    jiraIssue({
      key: 'TEST-8',
      metadata: pinMetadata({ canvas: 'Legacy preview', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.data.canvases[0].thumbnail, THUMBNAIL);
  assert.equal(readKvs(`canvasThumb:${record.key}`), undefined);
  assert.equal((await readCanvasRecord(record.key)).thumbnail, THUMBNAIL);
});

test('a stale canvas key on a ticket does not split the canvas', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Shopify + Example.com' });
  stubSearch([
    jiraIssue({
      key: 'TEST-11',
      metadata: pinMetadata({
        canvas: 'Shopify + Example.com',
        canvasId: 'c-00000000',
        url: 'https://shopify.example/',
      }),
    }),
    jiraIssue({
      key: 'TEST-12',
      metadata: pinMetadata({
        canvas: 'Shopify + Example.com',
        canvasId: record.key,
        url: 'https://shopify.example/',
      }),
    }),
  ]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.data.canvases.length, 1);
  assert.equal(result.data.canvases[0].canvasKey, record.key);
  assert.equal(result.data.canvases[0].ticketCount, 2);
});

/**
 * Previews are the only reason the dashboard used to read every record on every
 * view. They are cached under a stamp, so a warm read costs no scan — and a
 * preview written later still appears, because the stamp changes.
 */
test('a warm dashboard read does not rescan the records, and a new preview still appears', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cached canvas' });
  stubSearch([
    jiraIssue({
      key: 'TEST-40',
      metadata: pinMetadata({
        canvas: 'Cached canvas',
        canvasId: record.key,
        url: 'https://example.com/',
      }),
    }),
  ]);

  const first = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(first.data.canvases[0].thumbnail, null);
  assert.ok(readKvs('canvasPreviewCache'), 'the preview map should be cached');

  const afterFirst = kvsStats();
  const second = await dashboardAggregate(ADMIN_CONTEXT, {});
  const afterSecond = kvsStats();

  assert.equal(second.data.canvases[0].thumbnail, null);
  assert.equal(
    (afterSecond.queries['canvas:'] || 0) - (afterFirst.queries['canvas:'] || 0),
    0,
    'a warm read must not scan the records',
  );

  await setCanvasThumbnail(record.key, THUMBNAIL);
  const third = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(third.data.canvases[0].thumbnail, THUMBNAIL);
});

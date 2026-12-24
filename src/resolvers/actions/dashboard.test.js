import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  kvs,
  kvsKeys,
  kvsStats,
  readKvs,
  resetKvs,
  seedKvs,
  setKvsQueryFailure,
} from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { addCanvasFolder } from '../../lib/canvasFolders.js';
import { mutateInstallationConfig, resetConfigCache } from '../../lib/config.js';
import { ensureCanvasRecord, readCanvasRecord, setCanvasThumbnail } from '../../lib/canvasRegistry.js';
import { canvasTickets, dashboardAggregate, emptyCanvasSummary } from './dashboard.js';
import { assignCanvasFolder } from './admin.js';
import {
  ADMIN_CONTEXT,
  THUMBNAIL,
  USER_CONTEXT,
  jiraIssue,
  pinMetadata,
  searchPage,
} from '../../../scripts/test-support/fixtures.mjs';

beforeEach(() => {
  resetKvs();
  resetApi();
  resetConfigCache();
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
test('a ticket without a canvas key is not counted', async () => {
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
  assert.equal(canvas.ticketCount, 1);
  assert.equal(canvas.urlCount, 1);
});

test('qaAvailable follows the site switch plus the explicit allowlist, and cache invalidation follows changes', async () => {
  stubSearch([]);
  await mutateInstallationConfig((config) => ({
    ...config,
    qaPackEnabled: true,
    qaAllowedUsers: [{ accountId: 'acc-user', displayName: 'QA user' }],
  }));

  const allowed = await dashboardAggregate(USER_CONTEXT, {});
  assert.equal(allowed.ok, true);
  assert.equal(allowed.data.qaAvailable, true);

  const unlisted = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(unlisted.ok, true);
  assert.equal(unlisted.data.qaAvailable, false);

  await mutateInstallationConfig((config) => ({ ...config, qaAllowedUsers: [] }));
  const revoked = await dashboardAggregate(USER_CONTEXT, {});
  assert.equal(revoked.ok, true);
  assert.equal(revoked.data.qaAvailable, false);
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

// RD-6: the create-project cache carries its own `at`; expiry is asynchronous
// (D108), so the age must be checked on read.
test('RD-6: a createProjects cache entry older than the TTL is refetched', async () => {
  seedKvs({ installationConfig: { projects: {} } });
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);
  stubProjects(['LIVE']);

  const warm = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(warm.ok, true, JSON.stringify(warm));
  const cacheKey = kvsKeys().find((key) => key.startsWith('dashboardCreateProjects:'));
  assert.ok(cacheKey, 'the create-project list was cached');

  seedKvs({ [cacheKey]: { at: Date.now() - 2 * 60 * 60 * 1000, projects: ['STALE'] } });
  const searchesBefore = apiCalls().filter((call) => call.path.includes('/rest/api/3/project/search?action=create')).length;

  const result = await dashboardAggregate(ADMIN_CONTEXT, { refresh: true });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.createProjects, ['LIVE'], 'the stale cached projects are not served');
  const searchesAfter = apiCalls().filter((call) => call.path.includes('/rest/api/3/project/search?action=create')).length;
  assert.equal(searchesAfter, searchesBefore + 1, 'the stale cache forced a live fetch');
});

test('RD-6: a fresh createProjects cache entry is served without a fetch', async () => {
  seedKvs({ installationConfig: { projects: {} } });
  await ensureCanvasRecord({ name: 'Seeded canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-9',
      metadata: pinMetadata({ canvas: 'Seeded canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);
  stubProjects(['LIVE']);

  const warm = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(warm.ok, true, JSON.stringify(warm));
  const cacheKey = kvsKeys().find((key) => key.startsWith('dashboardCreateProjects:'));
  assert.ok(cacheKey, 'the create-project list was cached');

  seedKvs({ [cacheKey]: { at: Date.now(), projects: ['CACHED'] } });
  const searchesBefore = apiCalls().filter((call) => call.path.includes('/rest/api/3/project/search?action=create')).length;

  const result = await dashboardAggregate(ADMIN_CONTEXT, { refresh: true });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data.createProjects, ['CACHED']);
  const searchesAfter = apiCalls().filter((call) => call.path.includes('/rest/api/3/project/search?action=create')).length;
  assert.equal(searchesAfter, searchesBefore, 'a fresh cache made no live fetch');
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
  seedKvs({ installationConfig: { projects: {}, deletedCanvasKeys: [record.key] } });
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

test('a ticket pointing at an unknown canvas key is ignored', async () => {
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
  assert.equal(result.data.canvases[0].ticketCount, 1);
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

test('an admin sees a new canvas before its seed ticket is indexed', async () => {
  const { record } = await ensureCanvasRecord({
    name: 'Brand new canvas',
    seedKey: 'KAN-149',
    targetUrl: 'https://example.com/new',
  });
  stubSearch([]);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, true);
  assert.equal(result.data.canvases.length, 1);
  const canvas = result.data.canvases[0];
  assert.equal(canvas.canvasKey, record.key);
  assert.equal(canvas.canvasName, 'Brand new canvas');
  assert.equal(canvas.ticketCount, 0);
  assert.equal(canvas.openCount, 0);
  assert.equal(canvas.targetUrl, 'https://example.com/new');
  assert.deepEqual(canvas.urls, [{ url: 'https://example.com/new', ticketCount: 0 }]);
  assert.deepEqual(result.data.ticketProjects, ['KAN']);
});

test('a non-admin does not see a canvas with no visible tickets', async () => {
  await ensureCanvasRecord({ name: 'Hidden until indexed', seedKey: 'KAN-150' });
  stubSearch([]);

  const result = await dashboardAggregate(
    { accountId: 'acc-user', userAccess: { hasAccess: true, isAdmin: false } },
    {},
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.canvases, []);
});

test('the canvas ticket list excludes its own seed ticket', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Seed canvas', seedKey: 'KAN-150' });
  stubSearch([
    jiraIssue({
      key: 'KAN-150',
      summary: 'Canvas created',
      metadata: pinMetadata({
        canvas: 'Seed canvas',
        canvasId: 'KAN-150',
        url: 'https://example.com/',
      }),
      statusCategory: 'done',
      statusName: 'Done',
    }),
    jiraIssue({
      key: 'KAN-151',
      summary: '[JiraTack] first pin',
      metadata: pinMetadata({
        canvas: 'Seed canvas',
        canvasId: 'KAN-150',
        url: 'https://example.com/',
      }),
    }),
  ]);

  const result = await canvasTickets(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true);
  assert.deepEqual(result.data.tickets.map((ticket) => ticket.key), ['KAN-151']);
});

test('a stale summary is served immediately and refreshed on request', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cache canvas' });
  stubSearch([
    jiraIssue({
      key: 'TEST-70',
      metadata: pinMetadata({ canvas: 'Cache canvas', canvasId: record.key, url: 'https://example.com/' }),
    }),
  ]);

  const first = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(first.ok, true);
  assert.equal(first.data.stale, false);
  assert.ok(first.data.cachedAt);

  const cacheKey = `canvasSummary:${ADMIN_CONTEXT.accountId}`;
  const cached = readKvs(cacheKey);
  seedKvs({ [cacheKey]: { ...cached, at: Date.now() - 11 * 60 * 1000 } });

  const searchesBefore = apiCalls().filter((call) => call.path.includes('/search/jql')).length;
  const stale = await dashboardAggregate(ADMIN_CONTEXT, { allowStale: true });
  const searchesAfter = apiCalls().filter((call) => call.path.includes('/search/jql')).length;

  assert.equal(stale.ok, true);
  assert.equal(stale.data.stale, true);
  assert.equal(searchesAfter, searchesBefore, 'a stale read paints without rescanning');
  assert.equal(stale.data.canvases.length, 1);

  const refreshed = await dashboardAggregate(ADMIN_CONTEXT, { refresh: true });
  assert.equal(refreshed.data.stale, false);
  assert.ok(apiCalls().filter((call) => call.path.includes('/search/jql')).length > searchesAfter);
});

test('a zero-count summary keeps the target page for a new canvas', async () => {
  const { record } = await ensureCanvasRecord({
    name: 'New canvas',
    seedKey: 'KAN-149',
    targetUrl: 'https://example.com/new',
  });

  const entry = emptyCanvasSummary(record);

  assert.equal(entry.canvasKey, 'KAN-149');
  assert.equal(entry.ticketCount, 0);
  assert.equal(entry.openCount, 0);
  assert.equal(entry.urlCount, 1);
  assert.deepEqual(entry.urls, [{ url: 'https://example.com/new', ticketCount: 0 }]);
  assert.equal(entry.seedKey, 'KAN-149');
});

test('S3-05: dashboardAggregate refuses an unlicensed caller before any read or write', async () => {
  const result = await dashboardAggregate({
    accountId: 'acc-no-seat',
    userAccess: { hasAccess: false, isAdmin: false },
  }, {});

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'LICENSE_INACTIVE');
  assert.deepEqual(apiCalls(), []);
});

test('S3-06: dashboardAggregate reports truncated when its 2,000-ticket scan hits the cap', async () => {
  let page = 0;
  onPath('/rest/api/3/search/jql', () => {
    page += 1;
    return jsonResponse(200, {
      issues: Array.from({ length: 100 }, (_, index) => jiraIssue({
        key: `TEST-${page}-${index}`,
        metadata: null,
      })),
      isLast: false,
      nextPageToken: `p-${page + 1}`,
    });
  }, { method: 'POST' });

  const result = await dashboardAggregate(ADMIN_CONTEXT, { refresh: true });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.truncated, true);
});

test('S3-06: canvasTickets marks truncated when the site scan stops at its cap', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Cap canvas' });
  let page = 0;
  onPath('/rest/api/3/search/jql', () => {
    page += 1;
    return jsonResponse(200, {
      issues: Array.from({ length: 100 }, (_, index) => jiraIssue({
        key: `TEST-${page}-${index}`,
        metadata: null,
      })),
      isLast: false,
      nextPageToken: `p-${page + 1}`,
    });
  }, { method: 'POST' });

  const result = await canvasTickets(ADMIN_CONTEXT, { canvasKey: record.key });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.truncated, true);
});

/**
 * H-5: a swallowed KVS query failure made the aggregate paint "no canvases"
 * and cache an empty summary that stayed warm for ten minutes. Fail closed.
 */
test('a failed registry read fails the aggregate instead of caching an empty summary', async () => {
  await ensureCanvasRecord({ name: 'Registry canvas', seedKey: 'KAN-118' });
  stubSearch([
    jiraIssue({
      key: 'TEST-80',
      metadata: pinMetadata({ canvas: 'Registry canvas', canvasId: 'KAN-118', url: 'https://example.com/' }),
    }),
  ]);
  setKvsQueryFailure(['canvas:']);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'REGISTRY_UNAVAILABLE');
  assert.match(result.error.message, /registry is unavailable/i);
  assert.equal(result.data, undefined, 'no empty summary is painted');
  assert.equal(readKvs(`canvasSummary:${ADMIN_CONTEXT.accountId}`), undefined, 'no summary cache written');
  assert.ok(
    !apiCalls().some((call) => call.path.includes('/rest/api/3/search/jql')),
    'no Jira ticket scan on a failed registry read',
  );
});

test('a failed registry read on the preview rebuild path fails closed too', async () => {
  const { record } = await ensureCanvasRecord({ name: 'Preview cache canvas' });
  stubSearch([
    jiraIssue({
      key: 'TEST-81',
      metadata: pinMetadata({
        canvas: 'Preview cache canvas',
        canvasId: record.key,
        url: 'https://example.com/',
      }),
    }),
  ]);

  const first = await dashboardAggregate(ADMIN_CONTEXT, {});
  assert.equal(first.ok, true);
  assert.ok(readKvs(`canvasSummary:${ADMIN_CONTEXT.accountId}`), 'a warm summary exists');
  assert.ok(readKvs('canvasPreviewCache'), 'a preview cache exists');

  // A preview write patches the cached map instead of invalidating it, so the
  // only way to reach the rebuilding path is for no map to exist at all.
  await setCanvasThumbnail(record.key, THUMBNAIL);
  await kvs.delete('canvasPreviewCache');
  const searchesBefore = apiCalls().filter((call) => call.path.includes('/search/jql')).length;
  setKvsQueryFailure(['canvas:']);

  const result = await dashboardAggregate(ADMIN_CONTEXT, {});

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'REGISTRY_UNAVAILABLE');
  assert.match(result.error.message, /registry is unavailable/i);
  assert.equal(result.data, undefined);
  assert.equal(
    apiCalls().filter((call) => call.path.includes('/search/jql')).length,
    searchesBefore,
    'no Jira rescan on the cached-summary path',
  );
});

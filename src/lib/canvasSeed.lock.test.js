import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';

import {
  kvs,
  resetKvs,
  seedKvs,
} from '../../scripts/test-support/stubs/forge-kvs.mjs';
import {
  apiCalls,
  jsonResponse,
  onPath,
  resetApi,
} from '../../scripts/test-support/stubs/forge-api.mjs';
import { createSeedTicket } from './canvas.js';
import { ensureCanvasRecord } from './canvasRegistry.js';

/**
 * RA-10: canvas creation takes the same `canvasName:<sha1>` label lock rename
 * uses and re-checks the label under it. The pre-check outside the lock is only
 * a fast path: a same-name record that appears before the lock is taken must
 * still be refused without creating a ticket.
 */

function stubJira() {
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { id: '10001', key: 'TEST-5' }), { method: 'POST' });
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, { issues: [], isLast: true }), { method: 'POST' });
  onPath('/properties/', () => jsonResponse(200, {}), { method: 'PUT' });
}

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('RA-10: the label re-check under the lock refuses a racing same-name record', async () => {
  seedKvs({
    installationConfig: {
      canvasTicketProject: 'TEST',
      projects: {},
      configVersion: 'v',
      updatedAt: 0,
      schemaVersion: 1,
    },
  });
  // The racing canvas record exists; the first (fast-path) query is hidden so
  // the pre-check passes, then the re-check inside the label lock sees it.
  await ensureCanvasRecord({ name: 'Race canvas', seedKey: 'TEST-1' });
  stubJira();

  const originalQuery = kvs.query;
  let queries = 0;
  kvs.query = (...args) => {
    const query = originalQuery.apply(kvs, args);
    const originalGetMany = query.getMany.bind(query);
    query.getMany = async () => {
      queries += 1;
      if (queries === 1) return { results: [], nextCursor: null };
      return originalGetMany();
    };
    return query;
  };

  try {
    const result = await createSeedTicket({
      requester: api.asApp(),
      reporterAccountId: 'acc-1',
      canvasName: 'Race canvas',
      targetUrl: 'https://example.com/',
      permittedProjects: ['TEST'],
    });

    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'NAME_TAKEN');
    assert.ok(queries >= 2, `the label was re-checked under the lock (${queries} queries)`);
    const seeds = apiCalls().filter((call) => call.method === 'POST'
      && call.path.startsWith('/rest/api/3/issue')
      && call.body && call.body.fields && call.body.fields.summary === 'Canvas created');
    assert.deepEqual(seeds, [], 'no second seed ticket was created');
  } finally {
    kvs.query = originalQuery;
  }
});

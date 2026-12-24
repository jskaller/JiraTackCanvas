import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../scripts/test-support/stubs/forge-api.mjs';
import { ensureMasterTicket, MASTER_SUMMARY, isSeedTicketKey, projectOfSeedKey, readMasterTicketKey } from './canvasTickets.js';

const JQL = '/rest/api/3/search/jql';

function stubGuard(key) {
  if (key) seedKvs({ 'canvasMasterTicket:TEST': { key, updatedAt: 0 } });
}

function searchResult(keys) {
  return {
    issues: keys.map((k) => ({ key: k })),
    isLast: true,
  };
}

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('a live guard skips search and create', async () => {
  stubGuard('TEST-10');
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue/TEST-10?fields=', (request) => jsonResponse(200,
    request.path.includes('description')
      ? {
          key: 'TEST-10',
          fields: {
            description: {
              type: 'doc', version: 1, content: [{
                type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', type: 'file', collection: '' } }],
              }],
            },
            attachment: [{ id: '20001', filename: 'jiratack-pin.png' }],
          },
        }
      : { key: 'TEST-10', fields: { project: { key: 'TEST' }, labels: ['jiratack-canvas-index'] } }),
  { method: 'GET' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { key: 'TEST-10', created: false });
  assert.ok(!apiCalls().some((c) => c.path.includes(JQL)), 'no search ran');
  assert.ok(!apiCalls().some((c) => c.method === 'POST' && c.path === '/rest/api/3/issue'), 'nothing created');
});

test('S4-01: a stale master lock lease is taken over instead of wedging', async () => {
  stubGuard('TEST-10');
  seedKvs({ 'jiratackLock:master:TEST': { token: 'dead-holder', expiresAt: Date.now() - 5000 } });
  onPath('/rest/api/3/issue/TEST-10?fields=', (request) => jsonResponse(200,
    request.path.includes('description')
      ? {
          key: 'TEST-10',
          fields: {
            description: {
              type: 'doc', version: 1, content: [{
                type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', type: 'file', collection: '' } }],
              }],
            },
            attachment: [{ id: '20001', filename: 'jiratack-pin.png' }],
          },
        }
      : { key: 'TEST-10', fields: { project: { key: 'TEST' }, labels: ['jiratack-canvas-index'] } }),
  { method: 'GET' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data, { key: 'TEST-10', created: false });
});

test('a guard moved out of the project is not branded or returned', async () => {
  stubGuard('OTHER-1');
  onPath('/rest/api/3/issue/OTHER-1?fields=', () => jsonResponse(200, {
    key: 'OTHER-1', fields: { project: { key: 'OTHER' }, labels: [] },
  }), { method: 'GET' });
  onPath(JQL, () => jsonResponse(200, searchResult(['TEST-11'])), { method: 'POST' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue/TEST-11?fields=description', () => jsonResponse(200, {
    key: 'TEST-11',
    fields: {
      description: {
        type: 'doc', version: 1, content: [{
          type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', type: 'file', collection: '' } }],
        }],
      },
      attachment: [{ id: '20001', filename: 'jiratack-pin.png' }],
    },
  }), { method: 'GET' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.equal(result.data.key, 'TEST-11');
  assert.ok(!apiCalls().some((c) => c.path.startsWith('/rest/api/3/issue/OTHER-1') && c.method !== 'GET'));
});

test('a same-project guard without the index label is not branded or returned', async () => {
  stubGuard('TEST-10');
  onPath('/rest/api/3/issue/TEST-10?fields=', () => jsonResponse(200, {
    key: 'TEST-10', fields: { project: { key: 'TEST' }, labels: ['jiratack'] },
  }), { method: 'GET' });
  onPath(JQL, () => jsonResponse(200, searchResult(['TEST-11'])), { method: 'POST' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue/TEST-11?fields=description', () => jsonResponse(200, {
    key: 'TEST-11',
    fields: {
      description: {
        type: 'doc', version: 1, content: [{
          type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', type: 'file', collection: '' } }],
        }],
      },
      attachment: [{ id: '20001', filename: 'jiratack-pin.png' }],
    },
  }), { method: 'GET' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.equal(result.data.key, 'TEST-11');
  assert.ok(!apiCalls().some((c) => c.path.startsWith('/rest/api/3/issue/TEST-10') && c.method !== 'GET'));
});

test('a stale guard falls back to search and repairs the guard', async () => {
  stubGuard('TEST-9');
  onPath('/rest/api/3/issue/TEST-9?fields=', () => jsonResponse(404, {}), { method: 'GET' });
  onPath(JQL, () => jsonResponse(200, searchResult(['TEST-11'])), { method: 'POST' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.equal(result.data.key, 'TEST-11');
  assert.equal(result.data.created, false);
});

test('no ticket anywhere creates one with the index label', async () => {
  onPath(JQL, () => jsonResponse(200, searchResult([])), { method: 'POST' });
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '10001', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { id: '10002', key: 'TEST-12' }), { method: 'POST' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { key: 'TEST-12', created: true });
  const create = apiCalls().find((c) => c.method === 'POST' && c.path === '/rest/api/3/issue');
  assert.ok(create, 'a ticket was created');
  assert.equal(create.body.fields.summary, MASTER_SUMMARY);
  assert.deepEqual(create.body.fields.labels, ['jiratack-canvas-index']);
  assert.equal(create.body.fields.project.key, 'TEST');
});

test('a 429 while searching fails retryable', async () => {
  onPath(JQL, () => jsonResponse(429, {}, { 'Retry-After': '30' }), { method: 'POST' });

  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.deepEqual(result.error.details, { retryAfterSec: 30 });
});

test('a missing project key is rejected without Jira calls', async () => {
  const result = await ensureMasterTicket('');

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BAD_REQUEST');
  assert.deepEqual(apiCalls(), []);
});

test('a first capture attaches to the seed and centers it inline', async () => {
  onPath('/rest/api/3/issue/KEY-1?fields=description', () => jsonResponse(200, {
    key: 'KEY-1',
    fields: {
      description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Seed' }] }] },
      attachment: [],
    },
  }));
  onPath('/rest/api/3/issue/KEY-1/attachments', () => jsonResponse(201, [{ id: '10000' }]), { method: 'POST' });
  onPath('/rest/api/3/attachment/content/10000', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/11111111-2222-4333-8444-555555555555/binary?token=x',
  }));
  let putBody = null;
  onPath('/rest/api/3/issue/KEY-1', (request) => {
    putBody = request.body;
    return jsonResponse(204, '');
  }, { method: 'PUT' });

  const { ensureSeedThumbnail, SEED_THUMBNAIL_FILENAME } = await import('./canvasTickets.js');
  assert.equal(SEED_THUMBNAIL_FILENAME, 'jiratack-canvas-preview.png');
  const result = await ensureSeedThumbnail('KEY-1', 'data:image/png;base64,AAAA');

  assert.equal(result.ok, true);
  assert.equal(result.attached, true);
  assert.equal(result.described, true);
  const media = (putBody.fields.description.content || []).find((n) => n.type === 'mediaSingle');
  assert.ok(media, 'description gains a centered image');
  assert.equal(media.attrs.layout, 'center');
  assert.equal(media.content[0].attrs.id, '11111111-2222-4333-8444-555555555555');
});

test('an existing attachment with an inline ref does nothing', async () => {
  const { ensureSeedThumbnail } = await import('./canvasTickets.js');
  const inline = {
    type: 'mediaSingle',
    attrs: { layout: 'center' },
    content: [{ type: 'media', attrs: { id: '11111111-2222-4333-8444-555555555555', type: 'file', collection: '' } }],
  };
  onPath('/rest/api/3/attachment/content/10000', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/11111111-2222-4333-8444-555555555555/binary?token=x',
  }));
  onPath('/rest/api/3/issue/KEY-1?fields=description', () => jsonResponse(200, {
    key: 'KEY-1',
    fields: {
      description: { type: 'doc', version: 1, content: [inline] },
      attachment: [{ id: '10000', filename: 'jiratack-canvas-preview.png' }],
    },
  }));

  const result = await ensureSeedThumbnail('KEY-1', 'data:image/png;base64,AAAA');

  assert.deepEqual(result, { ok: true, attached: false, described: false, already: true });
});

test('a media id resolved from the response URL is referenced inline', async () => {
  const { ensureSeedThumbnail } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/KEY-1?fields=description', () => jsonResponse(200, {
    key: 'KEY-1',
    fields: {
      description: { type: 'doc', version: 1, content: [] },
      attachment: [{ id: '10000', filename: 'jiratack-canvas-preview.png' }],
    },
  }));
  onPath('/rest/api/3/attachment/content/10000', (request) => {
    assert.equal(request.options && request.options.redirect, 'manual');
    return jsonResponse(200, {}, {}, 'https://api.media.atlassian.com/file/22222222-2222-4333-8444-666666666666/binary?token=x');
  });
  let putBody = null;
  onPath('/rest/api/3/issue/KEY-1', (request) => {
    putBody = request.body;
    return jsonResponse(204, '');
  }, { method: 'PUT' });

  const result = await ensureSeedThumbnail('KEY-1', 'data:image/png;base64,AAAA');

  assert.equal(result.ok, true);
  assert.equal(result.described, true);
  assert.equal(putBody.fields.description.content[0].content[0].attrs.id, '22222222-2222-4333-8444-666666666666');
});

test('an unresolvable media id fails closed without a description write', async () => {
  const { ensureSeedThumbnail } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/KEY-1?fields=description', () => jsonResponse(200, {
    key: 'KEY-1',
    fields: {
      description: { type: 'doc', version: 1, content: [] },
      attachment: [{ id: '10000', filename: 'jiratack-canvas-preview.png' }],
    },
  }));
  onPath('/rest/api/3/attachment/content/10000', () => jsonResponse(404, {}));

  const result = await ensureSeedThumbnail('KEY-1', 'data:image/png;base64,AAAA');

  assert.equal(result.ok, false);
  assert.ok(!apiCalls().some((c) => c.method === 'PUT'));
});

test('a non-centered inline reference is repaired without another upload', async () => {
  const { ensureMasterBranding } = await import('./canvasTickets.js');
  onPath('/rest/api/3/attachment/content/10000', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/11111111-2222-4333-8444-555555555555/binary?token=x',
  }));
  onPath('/rest/api/3/issue/KEY-1?fields=description', () => jsonResponse(200, {
    key: 'KEY-1',
    fields: {
      description: {
        type: 'doc', version: 1, content: [{
          type: 'mediaSingle', attrs: { layout: 'align-start' }, content: [{ type: 'media', attrs: { id: '11111111-2222-4333-8444-555555555555', type: 'file', collection: '' } }],
        }],
      },
      attachment: [{ id: '10000', filename: 'jiratack-pin.png' }],
    },
  }), { method: 'GET' });
  let putBody = null;
  onPath('/rest/api/3/issue/KEY-1', (request) => {
    putBody = request.body;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const result = await ensureMasterBranding('KEY-1');

  assert.equal(result.ok, true);
  assert.equal(result.described, true);
  assert.equal(putBody.fields.description.content.length, 1);
  assert.equal(putBody.fields.description.content[0].attrs.layout, 'center');
  assert.equal(putBody.fields.description.content[0].content[0].attrs.id, '11111111-2222-4333-8444-555555555555');
  assert.ok(!apiCalls().some((c) => c.method === 'POST' && c.path.includes('/attachments')));
});

test('a 429 resolving the media id fails retryable', async () => {
  const { ensureSeedThumbnail } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/KEY-1?fields=description', () => jsonResponse(200, {
    key: 'KEY-1',
    fields: {
      description: { type: 'doc', version: 1, content: [] },
      attachment: [{ id: '10000', filename: 'jiratack-canvas-preview.png' }],
    },
  }));
  onPath('/rest/api/3/attachment/content/10000', () => jsonResponse(429, {}, { 'retry-after': '45' }));

  const result = await ensureSeedThumbnail('KEY-1', 'data:image/png;base64,AAAA');

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.deepEqual(result.error.details, { retryAfterSec: 45 });
  assert.ok(!apiCalls().some((c) => c.method === 'PUT'), 'no doomed description write');
});

test('a missing seed ticket fails open without writes', async () => {
  const { ensureSeedThumbnail } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/MISSING', () => jsonResponse(404, {}), { method: 'GET' });

  const result = await ensureSeedThumbnail('MISSING', 'data:image/png;base64,AAAA');

  assert.equal(result.ok, false);
});

test('an attachment without an inline ref is repaired without re-uploading', async () => {
  const { ensureSeedThumbnail } = await import('./canvasTickets.js');
  const { apiCalls } = await import('../../scripts/test-support/stubs/forge-api.mjs');
  onPath('/rest/api/3/attachment/content/10000', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/11111111-2222-4333-8444-555555555555/binary?token=x',
  }));
  onPath('/rest/api/3/issue/KEY-1?fields=description', () => jsonResponse(200, {
    key: 'KEY-1',
    fields: {
      description: { type: 'doc', version: 1, content: [] },
      attachment: [{ id: '10000', filename: 'jiratack-canvas-preview.png' }],
    },
  }));
  let putBody = null;
  onPath('/rest/api/3/issue/KEY-1', (request) => {
    putBody = request.body;
    return jsonResponse(204, '');
  }, { method: 'PUT' });

  const result = await ensureSeedThumbnail('KEY-1', 'data:image/png;base64,AAAA');

  assert.equal(result.ok, true);
  assert.equal(result.attached, false);
  assert.equal(result.described, true);
  assert.ok(!apiCalls().some((c) => c.method === 'POST' && c.path.includes('/attachments')), 'no re-upload');
  assert.equal(putBody.fields.description.content[0].content[0].attrs.id, '11111111-2222-4333-8444-555555555555');
});

test('archiving adds the marker label without touching the rest', async () => {
  const { setSeedTicketArchived } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/TEST-9?fields=labels', () => jsonResponse(200, {
    fields: { labels: ['jiratack'] },
  }), { method: 'GET' });
  let putBody = null;
  onPath('/rest/api/3/issue/TEST-9', (request) => {
    putBody = request.body;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const result = await setSeedTicketArchived('TEST-9', true);

  assert.equal(result.ok, true);
  assert.deepEqual(putBody.fields.labels, ['jiratack', 'jiratack-archived']);
});

test('unarchiving removes only the marker', async () => {
  const { setSeedTicketArchived } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/TEST-9?fields=labels', () => jsonResponse(200, {
    fields: { labels: ['jiratack', 'jiratack-archived', 'keep-me'] },
  }), { method: 'GET' });
  let putBody = null;
  onPath('/rest/api/3/issue/TEST-9', (request) => {
    putBody = request.body;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const result = await setSeedTicketArchived('TEST-9', false);

  assert.equal(result.ok, true);
  assert.deepEqual(putBody.fields.labels, ['jiratack', 'keep-me']);
});

test('a deleted seed ticket is gone for good', async () => {
  const { deleteSeedTicket } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/TEST-9', () => jsonResponse(204, ''), { method: 'DELETE' });

  const result = await deleteSeedTicket('TEST-9');

  assert.deepEqual(result, { ok: true, deleted: true, marked: false });
});

test('a refused delete leaves a marker instead of failing', async () => {
  const { deleteSeedTicket } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/TEST-9', () => jsonResponse(403, {}), { method: 'DELETE' });
  onPath('/rest/api/3/issue/TEST-9?fields=labels', () => jsonResponse(200, {
    fields: { labels: ['jiratack'] },
  }), { method: 'GET' });
  let putBody = null;
  onPath('/rest/api/3/issue/TEST-9', (request) => {
    putBody = request.body;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const result = await deleteSeedTicket('TEST-9');

  assert.deepEqual(result, { ok: true, deleted: false, marked: true });
  assert.deepEqual(putBody.fields.labels, ['jiratack', 'jiratack-deleted']);
});

test('a 429 on delete is retryable, not silent', async () => {
  const { deleteSeedTicket } = await import('./canvasTickets.js');
  onPath('/rest/api/3/issue/TEST-9', () => jsonResponse(429, {}, { 'Retry-After': '20' }), { method: 'DELETE' });

  const result = await deleteSeedTicket('TEST-9');

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
});

test('seed ticket keys are recognised and split into projects', async () => {
  assert.equal(isSeedTicketKey('KAN-118'), true);
  assert.equal(isSeedTicketKey('c-1a2b3c'), false);
  assert.equal(isSeedTicketKey('KAN118'), false);
  assert.equal(isSeedTicketKey(''), false);
  assert.equal(isSeedTicketKey(null), false);
  assert.equal(projectOfSeedKey('KAN-118'), 'KAN');
  assert.equal(projectOfSeedKey('MY_PROJ-7'), 'MY_PROJ');
  assert.equal(projectOfSeedKey('c-1a2b3c'), null);
  assert.equal(projectOfSeedKey(null), null);
});

test('a master guard with a non-ticket key is not treated as a master', async () => {
  seedKvs({ 'canvasMasterTicket:TEST': { key: 'c-1a2b3c', updatedAt: 0 } });

  assert.equal(await readMasterTicketKey('TEST'), null);
});

test('a missing master guard reads as no master', async () => {
  assert.equal(await readMasterTicketKey('TEST'), null);
  assert.equal(await readMasterTicketKey(''), null);
  assert.equal(await readMasterTicketKey(null), null);
});

test('a new master ticket is branded with the pin', async () => {
  onPath(JQL, () => jsonResponse(200, searchResult([])), { method: 'POST' });
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue/TEST-1/attachments', () => jsonResponse(201, [{ id: '20001' }]), { method: 'POST' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { id: '10001', key: 'TEST-1' }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1?fields=description', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { description: { type: 'doc', version: 1, content: [] }, attachment: [] },
  }), { method: 'GET' });
  let putBody = null;
  onPath('/rest/api/3/issue/TEST-1', (request) => {
    putBody = request.body;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const { ensureMasterTicket } = await import('./canvasTickets.js');
  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.equal(result.data.key, 'TEST-1');
  const media = (putBody.fields.description.content || []).find((n) => n.type === 'mediaSingle');
  assert.ok(media, 'brand image referenced inline');
  assert.equal(media.attrs.layout, 'center');
  assert.equal(media.content[0].attrs.id, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
});

test('an unbranded master is branded on next ensure', async () => {
  onPath(JQL, () => jsonResponse(200, searchResult(['TEST-1'])), { method: 'POST' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue/TEST-1?fields=description', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { description: { type: 'doc', version: 1, content: [] }, attachment: [] },
  }), { method: 'GET' });
  onPath('/rest/api/3/issue/TEST-1/attachments', () => jsonResponse(201, [{ id: '20001' }]), { method: 'POST' });
  let puts = 0;
  onPath('/rest/api/3/issue/TEST-1', () => {
    puts += 1;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const { ensureMasterTicket } = await import('./canvasTickets.js');
  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.equal(result.data.created, false);
  assert.equal(puts, 1);
});

test('concurrent first ensures create and brand one master', async () => {
  let creates = 0;
  let uploads = 0;
  let branded = false;
  onPath(JQL, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return jsonResponse(200, searchResult([]));
  }, { method: 'POST' });
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue/TEST-1/attachments', () => {
    uploads += 1;
    return jsonResponse(201, [{ id: '20001' }]);
  }, { method: 'POST' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue', () => {
    creates += 1;
    return jsonResponse(201, { id: '10001', key: 'TEST-1' });
  }, { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1?fields=key', () => jsonResponse(200, {
    key: 'TEST-1', fields: { project: { key: 'TEST' }, labels: ['jiratack-canvas-index'] },
  }), { method: 'GET' });
  onPath('/rest/api/3/issue/TEST-1?fields=description', async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return jsonResponse(200, {
      key: 'TEST-1',
      fields: {
        description: {
          type: 'doc', version: 1, content: branded ? [{
            type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', type: 'file', collection: '' } }],
          }] : [],
        },
        attachment: branded ? [{ id: '20001', filename: 'jiratack-pin.png' }] : [],
      },
    });
  }, { method: 'GET' });
  onPath('/rest/api/3/issue/TEST-1', () => {
    branded = true;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const { ensureMasterTicket } = await import('./canvasTickets.js');
  const results = await Promise.all([ensureMasterTicket('TEST'), ensureMasterTicket('TEST')]);

  assert.ok(results.every((result) => result.ok && result.data.key === 'TEST-1'));
  assert.equal(creates, 1);
  assert.equal(uploads, 1);
});

test('concurrent branding uploads and writes once', async () => {
  let uploads = 0;
  let puts = 0;
  let branded = false;
  onPath('/rest/api/3/issue/TEST-1?fields=description', async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return jsonResponse(200, {
      key: 'TEST-1',
      fields: {
        description: {
          type: 'doc', version: 1, content: branded ? [{
            type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', type: 'file', collection: '' } }],
          }] : [],
        },
        attachment: branded ? [{ id: '20001', filename: 'jiratack-pin.png' }] : [],
      },
    });
  }, { method: 'GET' });
  onPath('/rest/api/3/issue/TEST-1/attachments', () => {
    uploads += 1;
    return jsonResponse(201, [{ id: '20001' }]);
  }, { method: 'POST' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue/TEST-1', () => {
    puts += 1;
    branded = true;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const { ensureMasterBranding } = await import('./canvasTickets.js');
  const results = await Promise.all([ensureMasterBranding('TEST-1'), ensureMasterBranding('TEST-1')]);

  assert.ok(results.every((result) => result.ok));
  assert.equal(uploads, 1);
  assert.equal(puts, 1);
});

test('a new master ticket is transitioned to Done', async () => {
  // Registered first: the generic issue-POST stub below would swallow this path.
  onPath('/rest/api/3/issue/TEST-1/transitions', () => jsonResponse(200, {
    transitions: [{ id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }],
  }), { method: 'GET' });
  let transitionBody = null;
  onPath('/rest/api/3/issue/TEST-1/transitions', (request) => {
    transitionBody = request.body;
    return jsonResponse(204, '');
  }, { method: 'POST' });
  onPath(JQL, () => jsonResponse(200, searchResult([])), { method: 'POST' });
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue/TEST-1/attachments', () => jsonResponse(201, [{ id: '20001' }]), { method: 'POST' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { id: '10001', key: 'TEST-1' }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1?fields=description', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { description: { type: 'doc', version: 1, content: [] }, attachment: [] },
  }), { method: 'GET' });
  let puts = 0;
  onPath('/rest/api/3/issue/TEST-1', () => {
    puts += 1;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const { ensureMasterTicket } = await import('./canvasTickets.js');
  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.deepEqual(transitionBody, { transition: { id: '31' } });
  assert.equal(puts, 1);
});

test('a master create without a Done transition still succeeds', async () => {
  onPath(JQL, () => jsonResponse(200, searchResult([])), { method: 'POST' });
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { id: '10001', key: 'TEST-1' }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1/transitions', () => jsonResponse(200, { transitions: [] }), { method: 'GET' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue/TEST-1?fields=description', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: { description: { type: 'doc', version: 1, content: [] }, attachment: [] },
  }), { method: 'GET' });
  onPath('/rest/api/3/issue/TEST-1/attachments', () => jsonResponse(201, [{ id: '20001' }]), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1', () => jsonResponse(200, {}), { method: 'PUT' });

  const { ensureMasterTicket } = await import('./canvasTickets.js');
  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.ok(!apiCalls().some((entry) => entry.method === 'POST' && entry.path.endsWith('/transitions')));
});

test('a Done category wins over a misleading Done name', async () => {
  const { markIssueDone } = await import('./canvasTickets.js');
  const { default: api } = await import('@forge/api');
  onPath('/rest/api/3/issue/TEST-9/transitions', () => jsonResponse(200, {
    transitions: [
      { id: '11', name: 'Done', to: { name: 'Done', statusCategory: { key: 'indeterminate' } } },
      { id: '31', name: 'Resolve', to: { name: 'Resolved', statusCategory: { key: 'done' } } },
    ],
  }), { method: 'GET' });
  let transitionBody = null;
  onPath('/rest/api/3/issue/TEST-9/transitions', (request) => {
    transitionBody = request.body;
    return jsonResponse(204, '');
  }, { method: 'POST' });

  const result = await markIssueDone(api.asApp(), 'TEST-9', 'probe');

  assert.deepEqual(result, { ok: true, transitioned: true });
  assert.deepEqual(transitionBody, { transition: { id: '31' } });
});

test('a Done name counts when the endpoint omits categories', async () => {
  const { markIssueDone } = await import('./canvasTickets.js');
  const { default: api } = await import('@forge/api');
  onPath('/rest/api/3/issue/TEST-9/transitions', () => jsonResponse(200, {
    transitions: [{ id: '31', name: 'Done', to: { name: 'Done' } }],
  }), { method: 'GET' });
  let transitionBody = null;
  onPath('/rest/api/3/issue/TEST-9/transitions', (request) => {
    transitionBody = request.body;
    return jsonResponse(204, '');
  }, { method: 'POST' });

  const result = await markIssueDone(api.asApp(), 'TEST-9', 'probe');

  assert.deepEqual(result, { ok: true, transitioned: true });
  assert.deepEqual(transitionBody, { transition: { id: '31' } });
});

test('a rate-limited Done lookup stays ok and says rate-limited', async () => {
  const { markIssueDone } = await import('./canvasTickets.js');
  const { default: api } = await import('@forge/api');
  onPath('/rest/api/3/issue/TEST-9/transitions', () => jsonResponse(429, {}, { 'retry-after': '45' }), { method: 'GET' });

  const result = await markIssueDone(api.asApp(), 'TEST-9', 'probe');

  assert.deepEqual(result, { ok: true, transitioned: false, rateLimited: true });
  assert.ok(!apiCalls().some((entry) => entry.method === 'POST'));
});

test('a refused Done transition still succeeds overall', async () => {
  const { markIssueDone } = await import('./canvasTickets.js');
  const { default: api } = await import('@forge/api');
  onPath('/rest/api/3/issue/TEST-9/transitions', () => jsonResponse(200, {
    transitions: [{ id: '31', to: { name: 'Done', statusCategory: { key: 'done' } } }],
  }), { method: 'GET' });
  onPath('/rest/api/3/issue/TEST-9/transitions', () => jsonResponse(403, {}), { method: 'POST' });

  const result = await markIssueDone(api.asApp(), 'TEST-9', 'probe');

  assert.deepEqual(result, { ok: true, transitioned: false });
});

test('a Done transition is skipped while branding is still pending', async () => {
  onPath(JQL, () => jsonResponse(200, searchResult([])), { method: 'POST' });
  onPath('/createmeta/TEST/issuetypes', () => jsonResponse(200, {
    issueTypes: [{ id: '1', name: 'Task' }],
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { id: '10001', key: 'TEST-1' }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1?fields=description', () => jsonResponse(403, {}), { method: 'GET' });

  const { ensureMasterTicket } = await import('./canvasTickets.js');
  const result = await ensureMasterTicket('TEST');

  assert.equal(result.ok, true);
  assert.equal(result.data.created, true);
  assert.ok(!apiCalls().some((entry) => entry.path.includes('/transitions')), 'no Done attempt while unbranded');
});

test('the shared picker prefers Task and avoids Epics', async () => {
  const { pickTaskIssueType } = await import('./canvasTickets.js');
  const epic = { id: '1', name: 'Epic' };
  const subtask = { id: '2', name: 'Subtask', subtask: true };
  const task = { id: '3', name: 'Task' };
  const story = { id: '4', name: 'Story' };

  assert.equal(pickTaskIssueType([epic, subtask, task, story]), task);
  assert.equal(pickTaskIssueType([epic, subtask, story]), story);
  assert.equal(pickTaskIssueType([epic, subtask]), epic);
  assert.equal(pickTaskIssueType([]), null);
  assert.equal(pickTaskIssueType(null), null);
});

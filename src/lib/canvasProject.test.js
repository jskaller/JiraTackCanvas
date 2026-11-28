import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../scripts/test-support/stubs/forge-api.mjs';
import {
  normaliseProjectKey,
  checkProjectWritable,
  resolveCanvasTicketProject,
  prepareCanvasTicketProject,
} from './canvasProject.js';

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('keys are uppercased, trimmed, and shape-checked', () => {
  assert.equal(normaliseProjectKey('  test  '), 'TEST');
  assert.equal(normaliseProjectKey('my_proj'), 'MY_PROJ');
  assert.equal(normaliseProjectKey(''), null);
  assert.equal(normaliseProjectKey(null), null);
  assert.equal(normaliseProjectKey('has space'), null);
  assert.equal(normaliseProjectKey('1ABC'), null);
  assert.equal(normaliseProjectKey('TOOLONGPROJECTKEY'), null);
});

test('a visible project with create metadata is writable', async () => {
  onPath('/createmeta/TEST/', () => jsonResponse(200, { issueTypes: [{ id: '1' }] }));

  assert.deepEqual(await checkProjectWritable('test'), { ok: true });
  assert.deepEqual(apiCalls().map((call) => call.path), ['/rest/api/3/issue/createmeta/TEST/issuetypes']);
});

test('a 404 reads as missing-or-hidden, never as usable', async () => {
  onPath('/createmeta/NOPE/', () => jsonResponse(404, { errorMessages: ['Not found'] }));

  const result = await checkProjectWritable('NOPE');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not-found-or-hidden');
});

test('visible but not creatable is refused with the create reason', async () => {
  onPath('/createmeta/LOCKED/', () => jsonResponse(403, {}));

  const result = await checkProjectWritable('LOCKED');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-create');
});

test('a dead Jira reads as unreachable, never as usable', async () => {
  onPath('/createmeta/TEST/', () => jsonResponse(500, {}));

  const result = await checkProjectWritable('TEST');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unreachable');
  assert.equal(result.status, 500);
});

test('an unreachable project check includes the HTTP status', async () => {
  onPath('/createmeta/TEST/', () => jsonResponse(503, {}));

  const result = await resolveCanvasTicketProject('TEST');

  assert.equal(result.ok, false);
  assert.match(result.message, /HTTP 503/);
});

test('empty clears without a Jira call', async () => {
  const result = await resolveCanvasTicketProject('   ');
  assert.deepEqual(result, { ok: true, key: '' });
});

test('a bad key fails without touching Jira', async () => {
  const result = await resolveCanvasTicketProject('not a key!');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'VALIDATION_ERROR');
});

test('a blocked project fails with the specific reason', async () => {
  onPath('/createmeta/NOPE/', () => jsonResponse(404, {}));

  const result = await resolveCanvasTicketProject('NOPE');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'VALIDATION_ERROR');
  assert.match(result.message, /Browse/);
});

test('first-time setup ensures and brands the master before returning', async () => {
  let branded = false;
  let uploads = 0;
  onPath('/createmeta/TEST/', () => jsonResponse(200, { issueTypes: [{ id: '1', name: 'Task' }] }));
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, { issues: [] }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1/attachments', () => {
    uploads += 1;
    return jsonResponse(201, [{ id: '20001' }]);
  }, { method: 'POST' });
  onPath('/rest/api/3/attachment/content/20001', () => jsonResponse(303, '', {
    location: 'https://api.media.atlassian.com/file/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/binary?token=x',
  }));
  onPath('/rest/api/3/issue', () => jsonResponse(201, { key: 'TEST-1' }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1?fields=description', () => jsonResponse(200, {
    key: 'TEST-1',
    fields: {
      description: {
        type: 'doc', version: 1, content: branded ? [{
          type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', type: 'file', collection: '' } }],
        }] : [],
      },
      attachment: branded ? [{ id: '20001', filename: 'jiratack-pin.png' }] : [],
    },
  }), { method: 'GET' });
  onPath('/rest/api/3/issue/TEST-1', () => {
    branded = true;
    return jsonResponse(200, {});
  }, { method: 'PUT' });

  const result = await prepareCanvasTicketProject('TEST');

  assert.deepEqual(result, { ok: true, key: 'TEST', masterKey: 'TEST-1' });
  assert.equal(uploads, 1);
});

test('first-time setup surfaces a master creation failure', async () => {
  onPath('/createmeta/TEST/', () => jsonResponse(200, { issueTypes: [{ id: '1', name: 'Task' }] }));
  onPath('/rest/api/3/search/jql', () => jsonResponse(500, {}), { method: 'POST' });

  const result = await prepareCanvasTicketProject('TEST');

  assert.equal(result.ok, false);
  assert.equal(result.code, 'INTERNAL');
  assert.match(result.message, /HTTP 500/);
});

test('first-time setup surfaces a branding failure', async () => {
  onPath('/createmeta/TEST/', () => jsonResponse(200, { issueTypes: [{ id: '1', name: 'Task' }] }));
  onPath('/rest/api/3/search/jql', () => jsonResponse(200, { issues: [] }), { method: 'POST' });
  onPath('/rest/api/3/issue', () => jsonResponse(201, { key: 'TEST-1' }), { method: 'POST' });
  onPath('/rest/api/3/issue/TEST-1?fields=description', () => jsonResponse(403, {}), { method: 'GET' });

  const result = await prepareCanvasTicketProject('TEST');

  assert.equal(result.ok, false);
  assert.match(result.message, /pin branding could not be saved/);
});

test('clearing the project needs no Jira call', async () => {
  const result = await prepareCanvasTicketProject('');

  assert.deepEqual(result, { ok: true, key: '' });
  assert.deepEqual(apiCalls(), []);
});

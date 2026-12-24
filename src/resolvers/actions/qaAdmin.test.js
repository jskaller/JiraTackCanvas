import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { handler } from '../index.js';
import { resetConfigCache } from '../../lib/config.js';
import { resetKvs, readKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, onPath, jsonResponse, apiCalls } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ADMIN_CONTEXT, USER_CONTEXT } from '../../../scripts/test-support/fixtures.mjs';

function call(functionKey, context, payload = {}) {
  return handler({ call: { functionKey, payload }, context }, {});
}

beforeEach(() => {
  resetKvs();
  resetApi();
  resetConfigCache();
});

test('setInstallationConfig stores only a sanitised QA allowlist', async () => {
  const result = await call('setInstallationConfig', ADMIN_CONTEXT, {
    qaAllowedUsers: [
      { accountId: ' acc-1 ', displayName: 'Ada Lovelace' },
      { accountId: 'acc-1', displayName: 'Duplicate' },
      { accountId: 'bad id', displayName: 'Ignored' },
      { accountId: 'acc-2' },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.qaAllowedUsers, [
    { accountId: 'acc-1', displayName: 'Ada Lovelace' },
    { accountId: 'acc-2', displayName: '' },
  ]);
  assert.deepEqual(readKvs('installationConfig').qaAllowedUsers, result.data.qaAllowedUsers);
});

test('searchQaUsers is admin-only and returns id plus display label', async () => {
  onPath('/rest/api/3/user/search', () => jsonResponse(200, [
    { accountId: 'acc-1', displayName: ' Ada Lovelace ', emailAddress: 'ada@example.com' },
    { accountId: 'acc-1', displayName: 'Duplicate' },
    { accountId: 'acc-2', displayName: 'Grace Hopper' },
    { displayName: 'No id' },
  ]));

  const denied = await call('searchQaUsers', USER_CONTEXT, { query: 'ada' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'INSUFFICIENT_SCOPE');
  assert.deepEqual(apiCalls(), []);

  const result = await call('searchQaUsers', ADMIN_CONTEXT, { query: 'ada' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.users, [
    { accountId: 'acc-1', displayName: 'Ada Lovelace' },
    { accountId: 'acc-2', displayName: 'Grace Hopper' },
  ]);
  assert.ok(apiCalls().some((entry) => entry.path.includes('/rest/api/3/user/search')));

  const empty = await call('searchQaUsers', ADMIN_CONTEXT, { query: '   ' });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.data.users, []);
});

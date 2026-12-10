import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { handler } from '../index.js';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { ADMIN_CONTEXT, USER_CONTEXT } from '../../../scripts/test-support/fixtures.mjs';
import {
  SECRET,
  captureConsoleError,
  assertInternalContract,
} from '../../../scripts/test-support/internalErrorHelpers.mjs';

/**
 * M-1 resolver dispatch probes. Before the fix, every one of the 48 catch
 * bodies returned `errorResult('INTERNAL', e.message)`; the wrapper must now
 * log the raw error and return generic copy + a correlation id.
 */

beforeEach(() => {
  resetApi();
  resetKvs();
});

function throwingContext(raw) {
  // isJiraAdmin() reads context.userAccess outside its own try/catch, so this
  // propagates to the resolver.define() catch in src/resolvers/index.js.
  return { get userAccess() { throw raw; } };
}

function call(functionKey, context, payload = {}) {
  return handler({ call: { functionKey, payload }, context }, {});
}

test('M-1: getProjectConfig catch returns generic copy + correlation id, not e.message', async () => {
  const raw = new Error(SECRET);
  const cap = captureConsoleError();
  let result;
  try {
    result = await call('getProjectConfig', throwingContext(raw));
  } finally {
    cap.restore();
  }

  assertInternalContract(assert, result, { calls: cap.calls, where: 'getProjectConfig', rawError: raw });
});

test('M-1: a second resolver catch (requireAdmin-first) behaves identically', async () => {
  const raw = new Error(SECRET);
  const cap = captureConsoleError();
  let result;
  try {
    result = await call('getInstallationConfig', throwingContext(raw));
  } finally {
    cap.restore();
  }

  assertInternalContract(assert, result, { calls: cap.calls, where: 'getInstallationConfig', rawError: raw });
});

test('M-1: a successful resolver call is unchanged', async () => {
  const result = await call('getProjectConfig', ADMIN_CONTEXT, { projectKey: 'TEST' });

  assert.equal(result.ok, true);
  assert.deepEqual(result.data, {
    enabled: true,
    defaultIssueTypeId: null,
    defaultPriorityId: null,
    defaultAssigneeAccountId: null,
    filteredStatusIds: null,
    captureConsoleLogs: false,
    consoleLogsDefaultChecked: false,
  });
  assert.equal(result.error, undefined);
});

test('M-1: an ordinary denial keeps its specific, actionable message', async () => {
  const result = await call('getProjectConfig', USER_CONTEXT, { projectKey: 'TEST' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
  assert.equal(result.error.message, 'Only Jira admins can view project settings.');
  assert.equal(result.error.details, null, 'a deliberate denial carries no correlation id');
});

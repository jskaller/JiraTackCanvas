import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapJiraUser } from './jiraUser.js';

test('mapJiraUser maps the fields every surface renders', () => {
  assert.deepEqual(mapJiraUser({
    accountId: 'acc-1',
    displayName: 'Reviewer',
    avatarUrls: { '48x48': 'https://example/avatar.png' },
  }), {
    accountId: 'acc-1',
    displayName: 'Reviewer',
    avatarUrl: 'https://example/avatar.png',
  });
});

test('mapJiraUser returns null without a user or account key', () => {
  assert.equal(mapJiraUser(null), null);
  assert.equal(mapJiraUser(undefined), null);
  assert.equal(mapJiraUser({ displayName: 'No key' }), null);
});

test('mapJiraUser nulls missing display name and avatar', () => {
  assert.deepEqual(mapJiraUser({ accountId: 'acc-2' }), {
    accountId: 'acc-2',
    displayName: null,
    avatarUrl: null,
  });
});

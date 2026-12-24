import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_QA_ALLOWED_USERS,
  normalizeQaAllowedUsers,
  qaAccountAllowed,
} from './qaAccess.js';

test('allowlist entries are sanitised, de-duplicated and capped', () => {
  const raw = [
    { accountId: ' acc-1 ', displayName: '  Ada\u0000 Lovelace  ' },
    { accountId: 'acc-1', displayName: 'Duplicate' },
    { accountId: 'bad id', displayName: 'Invalid' },
    { accountId: '', displayName: 'Missing' },
    null,
    { accountId: 'acc-2' },
  ];
  for (let i = 0; i < MAX_QA_ALLOWED_USERS + 5; i += 1) {
    raw.push({ accountId: `bulk-${i}`, displayName: `Bulk ${i}` });
  }
  const clean = normalizeQaAllowedUsers(raw);
  assert.equal(clean[0].accountId, 'acc-1');
  assert.equal(clean[0].displayName, 'Ada  Lovelace');
  assert.equal(clean[1].accountId, 'acc-2');
  assert.equal(clean[1].displayName, '');
  assert.equal(clean.length, MAX_QA_ALLOWED_USERS);
  assert.equal(clean.filter((entry) => entry.accountId === 'acc-1').length, 1);
});

test('non-array allowlists become empty', () => {
  assert.deepEqual(normalizeQaAllowedUsers(null), []);
  assert.deepEqual(normalizeQaAllowedUsers('acc-1'), []);
});

test('QA access requires the site switch and an explicit accountId match', () => {
  const enabled = {
    qaPackEnabled: true,
    qaAllowedUsers: [{ accountId: 'acc-1', displayName: 'Ada' }],
  };
  assert.equal(qaAccountAllowed(enabled, 'acc-1'), true);
  assert.equal(qaAccountAllowed(enabled, 'acc-2'), false);
  assert.equal(qaAccountAllowed(enabled, ''), false);
  assert.equal(qaAccountAllowed({ ...enabled, qaPackEnabled: false }, 'acc-1'), false);
  assert.equal(qaAccountAllowed({ qaPackEnabled: true, qaAllowedUsers: [] }, 'acc-1'), false);
  assert.equal(qaAccountAllowed(null, 'acc-1'), false);
});

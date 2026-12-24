import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, readKvs } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { bindingKey, recordPinForBinding } from './bindings.js';

beforeEach(() => {
  resetKvs();
});

test('S4-02: concurrent pins on one binding both count', async () => {
  const bindingId = 'b'.repeat(64);
  const now = Date.UTC(2026, 11, 24, 12, 0, 0);
  seedKvs({
    [bindingKey(bindingId)]: {
      bindingId,
      email: 'guest@example.com',
      state: 'issued',
      issuedBy: 'acc-sponsor',
      canvasAccess: [],
      firstPinAt: null,
      lastPinAt: null,
      pinCount: 0,
      monthKey: '2026-12',
      monthPinCount: 0,
      createdAt: now - 1000,
      revokedAt: null,
      revokedBy: null,
    },
  });

  await Promise.all([
    recordPinForBinding(bindingId, { canvasKey: 'KAN-1', now }),
    recordPinForBinding(bindingId, { canvasKey: 'KAN-1', now }),
  ]);

  const stored = readKvs(bindingKey(bindingId));
  assert.equal(stored.pinCount, 2);
  assert.equal(stored.monthPinCount, 2);
  assert.equal(stored.state, 'active');
});

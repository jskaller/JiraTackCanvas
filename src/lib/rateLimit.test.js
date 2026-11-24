import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseRetryAfter, rateLimitInfo, rateLimitedResult, MAX_RETRY_AFTER_SEC } from './rateLimit.js';

test('non-429 responses are not limited', () => {
  assert.deepEqual(rateLimitInfo(200, () => '5'), { limited: false, retryAfterSec: null });
  assert.deepEqual(rateLimitInfo(500, () => '5'), { limited: false, retryAfterSec: null });
});

test('429 without a header is limited with an unknown wait', () => {
  assert.deepEqual(rateLimitInfo(429, () => null), { limited: true, retryAfterSec: null });
  assert.deepEqual(rateLimitInfo(429, null), { limited: true, retryAfterSec: null });
});

test('Retry-After is honoured and capped', () => {
  assert.equal(rateLimitInfo(429, () => '17').retryAfterSec, 17);
  assert.equal(rateLimitInfo(429, () => '3600').retryAfterSec, MAX_RETRY_AFTER_SEC);
  assert.equal(parseRetryAfter('abc'), null);
  assert.equal(parseRetryAfter('-3'), null);
});

test('the result tells the reviewer to wait, with the ticket safe', () => {
  const result = rateLimitedResult(429, () => '30', 'ticket write');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RATE_LIMITED');
  assert.match(result.error.message, /30 second/);
  assert.match(result.error.message, /nothing was lost/);
  assert.deepEqual(result.error.details, { retryAfterSec: 30 });
  const unknown = rateLimitedResult(429, () => null);
  assert.equal(unknown.error.details, null);
  assert.match(unknown.error.message, /short while/);
});

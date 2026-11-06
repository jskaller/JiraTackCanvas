import { test } from 'node:test';
import assert from 'node:assert/strict';

import { collectNetworkFailures, summariseNetwork } from './qaNetwork.js';

function withEntries(entries, fn) {
  const original = performance.getEntriesByType;
  performance.getEntriesByType = () => entries;
  try {
    return fn();
  } finally {
    performance.getEntriesByType = original;
  }
}

test('a clean page reports no failures and no unknowns', () => {
  const result = withEntries(
    [{ name: 'https://a/ok.js', responseStatus: 200 }, { name: 'https://a/redirect', responseStatus: 302 }],
    () => collectNetworkFailures(),
  );

  assert.equal(result.ok, true);
  assert.equal(result.failed, 0);
  assert.equal(result.unknown, 0);
  assert.deepEqual(result.findings, []);
  assert.equal(summariseNetwork(result), 'No failures');
});

test('4xx and 5xx are findings, with 5xx carrying the higher severity', () => {
  const result = withEntries(
    [
      { name: 'https://a/missing.png', responseStatus: 404, initiatorType: 'img' },
      { name: 'https://a/boom.js', responseStatus: 500, initiatorType: 'script' },
    ],
    () => collectNetworkFailures(),
  );

  assert.equal(result.failed, 2);
  assert.equal(result.findings[0].severity, 'warning');
  assert.equal(result.findings[1].severity, 'error');
  assert.equal(result.findings[0].url, 'https://a/missing.png');
  assert.equal(result.findings[0].initiatorType, 'img');
});

test('an unreadable cross-origin response is unknown, never broken and never fine', () => {
  const result = withEntries(
    [
      { name: 'https://cdn/x.woff2', responseStatus: 0 },
      { name: 'https://cdn/y.png' },
      { name: 'https://a/ok.js', responseStatus: 200 },
    ],
    () => collectNetworkFailures(),
  );

  assert.equal(result.failed, 0);
  assert.equal(result.unknown, 2);
  assert.equal(result.findings.length, 0);
  assert.equal(summariseNetwork(result), 'No failures · 2 unknown');
});

test('a page with no resource entries is an empty scan, not an error', () => {
  const result = withEntries([], () => collectNetworkFailures());

  assert.equal(result.ok, true);
  assert.equal(result.scanned, 0);
  assert.equal(summariseNetwork(result), 'No failures');
});

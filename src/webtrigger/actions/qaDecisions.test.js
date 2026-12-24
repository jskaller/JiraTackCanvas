import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvsKeys, readKvsTtl, resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { DECISIONS_TTL_DAYS, decisionsStorageKey, qaGetDecisions, qaSaveDecisions } from './qaDecisions.js';

const CANVAS = 'Fixture canvas';
const PAGE = 'https://shopify.example/pricing?utm_source=mail&currency=USD';

function reviewer(extra = {}) {
  return {
    sub: 'acc-reviewer-1',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: '*',
    isAdmin: false,
    ...extra,
  };
}

function payload(extra = {}) {
  return { canvasId: CANVAS, pageUrl: PAGE, tool: 'spelling', ...extra };
}

beforeEach(() => {
  resetKvs();
});

test('a saved decision comes back for the same reviewer, page and tool', async () => {
  const saved = await qaSaveDecisions(payload({
    decisions: { 'spelling|dictionary|teh': { state: 'stet', reason: 'brand term' } },
  }), reviewer());
  assert.equal(saved.ok, true);
  assert.equal(saved.data.saved, 1);

  const read = await qaGetDecisions(payload(), reviewer());
  assert.equal(read.ok, true);
  assert.equal(read.data.decisions['spelling|dictionary|teh'].state, 'stet');
  assert.equal(read.data.decisions['spelling|dictionary|teh'].reason, 'brand term');
  assert.equal(read.data.decisions['spelling|dictionary|teh'].by, 'acc-reviewer-1');
});

test('S2-10: a decisions record is written with a 90-day TTL', async () => {
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'kept' } } }), reviewer());
  const key = decisionsStorageKey('acc-reviewer-1', CANVAS, normalizeUrl(PAGE), 'spelling');
  const ttl = readKvsTtl(key);
  assert.equal(ttl.value, DECISIONS_TTL_DAYS);
  assert.equal(ttl.unit, 'DAYS');
});

test('the caller cannot claim to be someone else', async () => {
  await qaSaveDecisions(payload({
    decisions: { k1: { state: 'kept', by: 'acc-somebody-else' } },
  }), reviewer());
  const read = await qaGetDecisions(payload(), reviewer());
  assert.equal(read.data.decisions.k1.by, 'acc-reviewer-1');
});

test('the storage key holds neither the reviewer nor the URL', async () => {
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'kept' } } }), reviewer());
  const [key] = kvsKeys();

  // Same key for the same page however it was reached.
  assert.equal(
    key,
    decisionsStorageKey('acc-reviewer-1', CANVAS, normalizeUrl(PAGE), 'spelling'),
  );
  assert.ok(key.startsWith('qaDecisions:'));
  assert.ok(!key.includes('acc-reviewer-1'));
  assert.ok(!key.includes('shopify.example'));
});

test('another reviewer sees nothing of the first', async () => {
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'kept' } } }), reviewer());
  const other = await qaGetDecisions(payload(), reviewer({ sub: 'acc-reviewer-2' }));
  assert.deepEqual(other.data.decisions, {});
});

test('another page or tool sees nothing of the first', async () => {
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'kept' } } }), reviewer());

  const otherPage = await qaGetDecisions(payload({ pageUrl: 'https://shopify.example/about' }), reviewer());
  assert.deepEqual(otherPage.data.decisions, {});

  const otherTool = await qaGetDecisions(payload({ tool: 'grammar' }), reviewer());
  assert.deepEqual(otherTool.data.decisions, {});
});

test('tracking noise does not split the page', async () => {
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'kept' } } }), reviewer());
  const clean = await qaGetDecisions(payload({ pageUrl: 'https://shopify.example/pricing?currency=USD' }), reviewer());
  assert.equal(clean.data.decisions.k1.state, 'kept');
});

test('an invalid state is dropped without losing the valid entries', async () => {
  const saved = await qaSaveDecisions(payload({
    decisions: {
      good: { state: 'kept' },
      bad: { state: 'maybe' },
      empty: {},
    },
  }), reviewer());
  assert.equal(saved.ok, true);
  assert.equal(saved.data.saved, 1);

  const read = await qaGetDecisions(payload(), reviewer());
  assert.deepEqual(Object.keys(read.data.decisions), ['good']);
});

test('re-saving an unchanged decision keeps its original timestamp', async () => {
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'stet' } } }), reviewer());
  const first = await qaGetDecisions(payload(), reviewer());
  const original = first.data.decisions.k1.at;

  await new Promise((resolve) => setTimeout(resolve, 5));
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'stet' } } }), reviewer());
  const second = await qaGetDecisions(payload(), reviewer());
  assert.equal(second.data.decisions.k1.at, original);
});

test('changing a decision stamps a new time', async () => {
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'stet' } } }), reviewer());
  const first = await qaGetDecisions(payload(), reviewer());
  await new Promise((resolve) => setTimeout(resolve, 5));
  await qaSaveDecisions(payload({ decisions: { k1: { state: 'kept' } } }), reviewer());
  const second = await qaGetDecisions(payload(), reviewer());
  assert.equal(second.data.decisions.k1.state, 'kept');
  assert.notEqual(second.data.decisions.k1.at, first.data.decisions.k1.at);
});

test('a suppressed rule is stored with the reviewer', async () => {
  await qaSaveDecisions(payload({
    decisions: {},
    suppressedRules: { passive: { reason: 'legal copy' } },
  }), reviewer());
  const read = await qaGetDecisions(payload(), reviewer());
  assert.equal(read.data.suppressedRules.passive.reason, 'legal copy');
  assert.equal(read.data.suppressedRules.passive.by, 'acc-reviewer-1');
});

test('guests are refused', async () => {
  const result = await qaGetDecisions(payload(), reviewer({ scope: 'guest_create' }));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INSUFFICIENT_SCOPE');
});

test('the pack gate is re-checked on every call', async () => {
  const result = await qaSaveDecisions(payload({ decisions: { k1: { state: 'kept' } } }), reviewer({ qaAvailable: false }));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'UPGRADE_REQUIRED');
});

test('a missing canvas, page or tool is a bad request', async () => {
  assert.equal((await qaGetDecisions(payload({ canvasId: '' }), reviewer())).error.code, 'BAD_REQUEST');
  assert.equal((await qaGetDecisions(payload({ pageUrl: '' }), reviewer())).error.code, 'BAD_REQUEST');
  assert.equal((await qaGetDecisions(payload({ tool: 'Spelling!' }), reviewer())).error.code, 'BAD_REQUEST');
});

test('a page with too many decisions is refused rather than truncated', async () => {
  const decisions = {};
  for (let index = 0; index < 500; index += 1) {
    decisions[`k${index}-${'x'.repeat(300)}`] = { state: 'kept' };
  }
  const result = await qaSaveDecisions(payload({ decisions }), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'CAPACITY_EXCEEDED');
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { readKvs, resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { decisionsStorageKey, qaGetDecisions, qaSaveDecisions } from './qaDecisions.js';

/**
 * M-10 / D106: a save is a full **snapshot** of the reviewer's map for that page
 * and tool (CONTRACTS §3.12). Two tabs are last-save-wins by design — a
 * server-side union would resurrect a decision the reviewer cleared, because a
 * cleared key is simply absent from the snapshot.
 *
 * What the lock guarantees: both saves answer `ok: true`, the stored document is
 * exactly one payload's map (never a mix, never a partial record), an entry
 * unchanged across both saves keeps its `at`, and the later acquisition decides
 * the final state. Each test starts the second save only after the first holds
 * the lock, so "later" is observed rather than guessed.
 */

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

/** The key `withLock` uses for this page's document. */
function lockKey() {
  return `qaDecisions:${decisionsStorageKey(
    reviewer().sub,
    CANVAS,
    normalizeUrl(PAGE),
    'spelling',
  )}`;
}

beforeEach(() => {
  resetKvs();
});

test('two concurrent saves both succeed and the later snapshot wins', async () => {
  // Seed one decision whose `at` must survive both saves. The two payloads each
  // carry it unchanged alongside one key of their own: the stored document must
  // be exactly the later snapshot (not a union), and the shared entry must keep
  // the seeded `at` instead of being restamped.
  const seeded = await qaSaveDecisions(payload({
    decisions: { shared: { state: 'stet', reason: 'brand term' } },
  }), reviewer());
  assert.equal(seeded.ok, true);
  const seededAt = (await qaGetDecisions(payload(), reviewer())).data.decisions.shared.at;
  assert.equal(typeof seededAt, 'string');

  const earlier = qaSaveDecisions(payload({
    decisions: {
      shared: { state: 'stet', reason: 'brand term' },
      onlyEarlier: { state: 'kept' },
    },
  }), reviewer());
  // The lock is written before the first save yields, so the second save below
  // is unambiguously the later acquisition.
  assert.notEqual(readKvs(lockKey()), undefined, 'the first save holds the document lock');

  const later = qaSaveDecisions(payload({
    decisions: {
      shared: { state: 'stet', reason: 'brand term' },
      onlyLater: { state: 'stet' },
    },
  }), reviewer());

  const [first, second] = await Promise.all([earlier, later]);
  assert.equal(first.ok, true, `first save failed: ${JSON.stringify(first)}`);
  assert.equal(second.ok, true, `second save failed: ${JSON.stringify(second)}`);
  assert.equal(first.data.saved, 2);
  assert.equal(second.data.saved, 2);

  const read = await qaGetDecisions(payload(), reviewer());
  assert.deepEqual(
    Object.keys(read.data.decisions).sort(),
    ['onlyLater', 'shared'],
    'the stored document is exactly the later payload\'s map — never a union',
  );
  assert.equal(
    read.data.decisions.onlyEarlier,
    undefined,
    'the earlier save is replaced by the later snapshot, not merged',
  );
  assert.equal(read.data.decisions.onlyLater.state, 'stet');
  assert.equal(read.data.decisions.shared.state, 'stet');
  assert.equal(read.data.decisions.shared.at, seededAt, 'an unchanged entry keeps its `at`');
  assert.equal(read.data.decisions.shared.by, 'acc-reviewer-1');
});

test('two concurrent suppressed-rule saves both succeed and the later snapshot wins', async () => {
  // Same contract on the suppressed-rule map: snapshot-replace, unchanged entry
  // keeps its `at`, and the later acquisition determines the stored set.
  const seeded = await qaSaveDecisions(payload({
    decisions: {},
    suppressedRules: { sharedRule: { reason: 'house style' } },
  }), reviewer());
  assert.equal(seeded.ok, true);
  const seededAt = (await qaGetDecisions(payload(), reviewer())).data.suppressedRules.sharedRule.at;
  assert.equal(typeof seededAt, 'string');

  const earlier = qaSaveDecisions(payload({
    decisions: {},
    suppressedRules: {
      sharedRule: { reason: 'house style' },
      onlyEarlier: { reason: 'legal copy' },
    },
  }), reviewer());
  assert.notEqual(readKvs(lockKey()), undefined, 'the first save holds the document lock');

  const later = qaSaveDecisions(payload({
    decisions: {},
    suppressedRules: {
      sharedRule: { reason: 'house style' },
      onlyLater: { reason: 'navigation' },
    },
  }), reviewer());

  const [first, second] = await Promise.all([earlier, later]);
  assert.equal(first.ok, true, `first save failed: ${JSON.stringify(first)}`);
  assert.equal(second.ok, true, `second save failed: ${JSON.stringify(second)}`);

  const read = await qaGetDecisions(payload(), reviewer());
  assert.deepEqual(
    Object.keys(read.data.suppressedRules).sort(),
    ['onlyLater', 'sharedRule'],
    'the stored document is exactly the later payload\'s map — never a union',
  );
  assert.equal(read.data.suppressedRules.onlyEarlier, undefined);
  assert.equal(read.data.suppressedRules.onlyLater.reason, 'navigation');
  assert.equal(
    read.data.suppressedRules.sharedRule.at,
    seededAt,
    'an unchanged suppressed rule keeps its `at`',
  );
});

test('a concurrent save on a different page is not serialised against this one', async () => {
  // The lock is per document, not global: a different page's save must not be
  // reported as RATE_LIMITED because another page is mid-save.
  const other = {
    ...payload({ decisions: { k1: { state: 'kept' } } }),
    pageUrl: 'https://shopify.example/about',
  };
  const [mine, theirs] = await Promise.all([
    qaSaveDecisions(payload({ decisions: { k1: { state: 'kept' } } }), reviewer()),
    qaSaveDecisions(other, reviewer()),
  ]);

  assert.equal(mine.ok, true);
  assert.equal(theirs.ok, true);
  assert.deepEqual(
    Object.keys((await qaGetDecisions(payload(), reviewer())).data.decisions),
    ['k1'],
  );
  assert.deepEqual(
    Object.keys((await qaGetDecisions(other, reviewer())).data.decisions),
    ['k1'],
  );
});

test('a save writes exactly the decisions its payload carries', async () => {
  // CONTRACTS §3.12 keys the document by reviewer+page+tool, and the client
  // always sends its whole local map (`decisionStore.save(... entry.decisions
  // .decisions)` in src/bookmarklet/qa.js). The contract's consequence: a save
  // that does not carry a decision drops it, because the snapshot is the whole
  // truth. A union here would resurrect a decision the reviewer cleared.
  await qaSaveDecisions(payload({
    decisions: { keep: { state: 'kept' }, stet: { state: 'stet' } },
  }), reviewer());
  await qaSaveDecisions(payload({ decisions: { keep: { state: 'kept' } } }), reviewer());

  const read = await qaGetDecisions(payload(), reviewer());
  assert.deepEqual(Object.keys(read.data.decisions), ['keep']);
});


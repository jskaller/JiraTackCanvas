import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DISPLAY_NAME_CACHE_MAX,
  displayNameCacheSize,
  readDisplayName,
  writeDisplayName,
} from './displayNameCache.js';

/**
 * D104: `accountId → displayName` is capped, because a warm Forge instance is
 * long-lived and an unbounded map is a slow leak that also pins stale names.
 *
 * The module keeps process-global state and exports no reset: it has none in
 * production either. Each test therefore fills the cache with `DISPLAY_NAME_CACHE_MAX`
 * keys of its own prefix, which necessarily evicts everything left by earlier
 * tests — the cap is what makes the tests independent of their order.
 */

function fill(prefix, count, name = 'Name') {
  for (let i = 0; i < count; i += 1) {
    writeDisplayName(`${prefix}-${String(i).padStart(3, '0')}`, `${name} ${i}`);
  }
}

test('a miss reports itself, a hit returns the cached name', () => {
  assert.deepEqual(readDisplayName('dname-miss'), { hit: false, name: null });

  writeDisplayName('dname-hit', 'Ada Lovelace');
  assert.deepEqual(readDisplayName('dname-hit'), { hit: true, name: 'Ada Lovelace' });
});

test('a missing display name is cached as null, so the lookup is not repeated', () => {
  // Jira can answer 200 with no displayName (privacy settings). exchangeToken
  // writes the null result; a hit must stay distinguishable from a miss.
  writeDisplayName('dname-null', null);
  assert.deepEqual(readDisplayName('dname-null'), { hit: true, name: null });
});

test('a read refreshes recency, so the least-recently-used entry is the one evicted', () => {
  fill('lru-read', DISPLAY_NAME_CACHE_MAX);
  assert.equal(displayNameCacheSize(), DISPLAY_NAME_CACHE_MAX);

  // Oldest entry becomes the most recent.
  assert.deepEqual(readDisplayName('lru-read-000').name, 'Name 0');

  writeDisplayName('lru-read-new', 'Newcomer');

  assert.equal(displayNameCacheSize(), DISPLAY_NAME_CACHE_MAX, 'the cap is never exceeded');
  assert.equal(readDisplayName('lru-read-000').hit, true, 'the entry that was read survived');
  assert.equal(readDisplayName('lru-read-001').hit, false, 'the second-oldest was evicted instead');
  assert.equal(readDisplayName('lru-read-499').hit, true, 'the other old entries are untouched');
  assert.deepEqual(readDisplayName('lru-read-new'), { hit: true, name: 'Newcomer' });
});

test('a repeated write also refreshes recency', () => {
  fill('lru-write', DISPLAY_NAME_CACHE_MAX);

  writeDisplayName('lru-write-000', 'Renamed');
  writeDisplayName('lru-write-new', 'Newcomer');

  assert.equal(displayNameCacheSize(), DISPLAY_NAME_CACHE_MAX);
  assert.deepEqual(readDisplayName('lru-write-000'), { hit: true, name: 'Renamed' });
  assert.equal(readDisplayName('lru-write-001').hit, false);
});

test('the size stops at the cap however many names are written', () => {
  for (let i = 0; i < 2000; i += 1) {
    writeDisplayName(`bulk-${String(i).padStart(4, '0')}`, `Bulk ${i}`);
    if (displayNameCacheSize() > DISPLAY_NAME_CACHE_MAX) {
      assert.fail(`cache grew to ${displayNameCacheSize()} after ${i + 1} writes`);
    }
  }

  assert.equal(displayNameCacheSize(), DISPLAY_NAME_CACHE_MAX);
  // The most recent write is present; the oldest of the run is long gone.
  assert.equal(readDisplayName('bulk-1999').hit, true);
  assert.equal(readDisplayName('bulk-0000').hit, false);
});

test('falsy account ids are ordinary keys; the caller is what guards them', () => {
  // The module does not special-case an empty id: it is one more map key, so
  // it occupies a slot like any other. exchangeToken returns before calling in
  // when the id is falsy (asserted in exchangeToken.test.js), which is where
  // "never cache an anonymous name" actually lives.
  assert.deepEqual(readDisplayName(''), { hit: false, name: null });
  writeDisplayName('', 'No account');
  assert.deepEqual(readDisplayName(''), { hit: true, name: 'No account' });

  writeDisplayName(undefined, 'Undefined');
  assert.deepEqual(readDisplayName(undefined), { hit: true, name: 'Undefined' });
});

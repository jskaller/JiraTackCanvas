/**
 * `accountId → displayName`, never a credential (D104).
 *
 * A warm Forge instance is long-lived, so an unbounded map is a slow leak and
 * keeps stale names forever. The cap is small because only people who exchange
 * repeatedly are worth caching; a miss costs one Jira user lookup.
 */
export const DISPLAY_NAME_CACHE_MAX = 500;

const cache = new Map();

/** The cached name, moving the entry to the recent end of the LRU order. */
export function readDisplayName(accountId) {
  if (!cache.has(accountId)) return { hit: false, name: null };
  const name = cache.get(accountId);
  cache.delete(accountId);
  cache.set(accountId, name);
  return { hit: true, name };
}

export function writeDisplayName(accountId, name) {
  if (cache.has(accountId)) cache.delete(accountId);
  cache.set(accountId, name);
  if (cache.size > DISPLAY_NAME_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function displayNameCacheSize() {
  return cache.size;
}

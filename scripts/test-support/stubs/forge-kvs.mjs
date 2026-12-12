/**
 * In-memory `@forge/kvs` for resolver tests.
 *
 * Values are structured-cloned on read and write, because the real store
 * serialises: a test that accidentally aliases a stored object would hide a
 * mutation bug the platform would not.
 */

const store = new Map();
const secrets = new Map();

// Write options per key. The store has no expiry of its own, but the *requested*
// lifetime is part of the contract: a record whose storage TTL outlives its own
// `expiresAt` keeps a dead credential addressable (M-13). Recording the options
// lets a test assert what the caller actually asked the platform for, per key,
// instead of inferring a global policy.
const optionsByKey = new Map();

// Call counters, so a test can prove a flow stopped scanning (the point of the
// call-budget work) instead of trusting a comment.
const stats = {
  gets: 0,
  sets: 0,
  deletes: 0,
  secretGets: 0,
  secretSets: 0,
  queries: {},
  getsInFlight: 0,
  peakGetsInFlight: 0,
};

// Optional per-test hook, mirroring setRouteEncoder in forge-api.mjs: a test
// can make writes to selected key prefixes fail to prove create-before-revoke
// ordering (H-4). Default is empty, so existing tests are unaffected.
let failingKeyPrefixes = [];

export function setKvsFailure(prefixes) {
  failingKeyPrefixes = Array.isArray(prefixes) ? prefixes : [];
}

// Mirrors setKvsFailure for query reads: a test can make a prefix scan fail so
// a caller cannot mistake an unavailable registry for "no canvases" (H-5).
// Default is empty, so existing tests are unaffected.
let failingQueryPrefixes = [];

export function setKvsQueryFailure(prefixes) {
  failingQueryPrefixes = Array.isArray(prefixes) ? prefixes : [];
}

// Mirrors setKvsFailure for reads: a test can make `get` fail so a caller's
// fail-open path (a best-effort throttle, D103) is exercised rather than
// assumed. Default is empty, so existing tests are unaffected.
let failingGetPrefixes = [];

export function setKvsGetFailure(prefixes) {
  failingGetPrefixes = Array.isArray(prefixes) ? prefixes : [];
}

// Optional concurrency probe. A synchronous in-memory `get` settles before the
// next call is even made, so sequential and batched reads are indistinguishable
// from the outside. When enabled, `get` yields one microtask before answering:
// a caller that issues reads together then has several in flight, while a
// caller that awaits each one in turn never does. Off by default, so no other
// test sees a different store.
let probeGets = false;

export function beginGetConcurrencyProbe() {
  probeGets = true;
  stats.getsInFlight = 0;
  stats.peakGetsInFlight = 0;
}

export function peakGetsInFlight() {
  return stats.peakGetsInFlight;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

// Forge rejects a key outside this class (or over 500 chars) with INVALID_KEY.
// Reproducing that here turns "the throttle is a silent no-op because its key
// contains the installation ARI" into a test failure instead of a production
// silence (D103).
const VALID_KEY = /^(?!\s+$)[a-zA-Z0-9:._\s#-]+$/;

function assertKey(key) {
  const value = String(key);
  if (!VALID_KEY.test(value) || value.length > 500) {
    throw new Error(`INVALID_KEY: ${value}`);
  }
}

export function resetKvs() {
  store.clear();
  secrets.clear();
  optionsByKey.clear();
  stats.gets = 0;
  stats.sets = 0;
  stats.deletes = 0;
  stats.secretGets = 0;
  stats.secretSets = 0;
  stats.queries = {};
  stats.getsInFlight = 0;
  stats.peakGetsInFlight = 0;
  failingKeyPrefixes = [];
  failingQueryPrefixes = [];
  failingGetPrefixes = [];
  probeGets = false;
}

export function kvsStats() {
  return {
    gets: stats.gets,
    sets: stats.sets,
    deletes: stats.deletes,
    secretGets: stats.secretGets,
    secretSets: stats.secretSets,
    queries: { ...stats.queries },
  };
}

export function seedKvs(entries) {
  for (const [key, value] of Object.entries(entries || {})) {
    store.set(key, clone(value));
    // A seeded record was not written through `set`, so it carries no recorded
    // options; leaving a stale entry would let one test observe another's TTL.
    optionsByKey.delete(key);
  }
}

export function readKvs(key) {
  return clone(store.get(key));
}

/**
 * The `ttl` the caller passed to `kvs.set` for this key, or null when the write
 * asked for none. Tests use this to prove a record's storage lifetime, which is
 * otherwise invisible in an in-memory store that never expires anything.
 */
export function readKvsTtl(key) {
  const options = optionsByKey.get(String(key));
  if (!options || options.ttl === undefined) return null;
  return clone(options.ttl);
}

export function kvsKeys() {
  return [...store.keys()].sort();
}

export const WhereConditions = {
  beginsWith: (value) => ({ type: 'beginsWith', value }),
  equalTo: (value) => ({ type: 'equalTo', value }),
};

function matches(key, condition) {
  if (!condition) return true;
  if (condition.type === 'beginsWith') return key.startsWith(condition.value);
  if (condition.type === 'equalTo') return key === condition.value;
  return true;
}

export const kvs = {
  async get(key) {
    assertKey(key);
    stats.gets += 1;
    stats.getsInFlight += 1;
    if (stats.getsInFlight > stats.peakGetsInFlight) stats.peakGetsInFlight = stats.getsInFlight;
    try {
      if (probeGets) await null;
      if (failingGetPrefixes.some((prefix) => String(key).startsWith(prefix))) {
        throw new Error('Injected KVS read failure.');
      }
      return clone(store.get(key));
    } finally {
      stats.getsInFlight -= 1;
    }
  },
  async set(key, value, options) {
    assertKey(key);
    stats.sets += 1;
    if (failingKeyPrefixes.some((prefix) => String(key).startsWith(prefix))) {
      throw new Error('Injected KVS write failure.');
    }
    if (options && options.keyPolicy === 'FAIL_IF_EXISTS' && store.has(key)) {
      throw new Error('The key already exists.');
    }
    store.set(key, clone(value));
    optionsByKey.set(String(key), options === undefined ? null : clone(options));
  },
  async delete(key) {
    assertKey(key);
    stats.deletes += 1;
    store.delete(key);
    optionsByKey.delete(String(key));
  },
  async getSecret(key) {
    stats.secretGets += 1;
    return clone(secrets.get(key));
  },
  async setSecret(key, value, options) {
    stats.secretSets += 1;
    if (options && options.keyPolicy === 'FAIL_IF_EXISTS' && secrets.has(key)) {
      throw new Error('The secret already exists.');
    }
    secrets.set(key, clone(value));
  },
  async deleteSecret(key) {
    secrets.delete(key);
  },
  query() {
    let condition = null;
    let limit = 50;
    let cursor = null;

    const builder = {
      where(field, value) {
        if (field === 'key') condition = value;
        return builder;
      },
      limit(value) {
        limit = value;
        return builder;
      },
      cursor(value) {
        cursor = value;
        return builder;
      },
      async getMany() {
        const prefix = condition && condition.type === 'beginsWith' ? condition.value : '(all)';
        stats.queries[prefix] = (stats.queries[prefix] || 0) + 1;
        if (failingQueryPrefixes.some((failing) => String(prefix).startsWith(failing))) {
          throw new Error('Injected KVS query failure.');
        }
        const keys = [...store.keys()].filter((key) => matches(key, condition)).sort();
        const start = cursor ? keys.indexOf(cursor) + 1 : 0;
        const slice = keys.slice(start, start + limit);
        const nextCursor = start + limit < keys.length ? keys[start + limit] : null;
        return {
          results: slice.map((key) => ({ key, value: clone(store.get(key)) })),
          nextCursor,
        };
      },
    };

    return builder;
  },
};

export default { kvs, WhereConditions };

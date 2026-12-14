import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createSessionManager } from './auth.js';

let passed = 0;
let failed = 0;

function check(label, actual, expected) {
  try {
    assert.equal(actual, expected);
    passed += 1;
    console.log(`PASS  ${label}`);
  } catch (e) {
    failed += 1;
    console.error(`FAIL  ${label}\n  expected: ${expected}\n  actual:   ${actual}`);
  }
}

function checkTrue(label, actual) {
  check(label, actual, true);
}

function checkMatch(label, actual, pattern) {
  try {
    assert.match(String(actual), pattern);
    passed += 1;
    console.log(`PASS  ${label}`);
  } catch (e) {
    failed += 1;
    console.error(`FAIL  ${label}\n  expected match: ${pattern}\n  actual:         ${actual}`);
  }
}

function createStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
    keys: (prefix) => [...map.keys()].filter((k) => k.startsWith(prefix)),
    _map: map,
  };
}

/**
 * The removed fingerprint, copied byte-for-byte from `auth.js` at HEAD, so the
 * collision below is a collision of the code that actually shipped, not of a
 * re-invented hash. The pair is found by birthday search at module load: 32
 * bits collides after ~2^16 candidates, which costs a few milliseconds.
 */
function legacyDjb2(text) {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16);
}

function findLegacyCollision() {
  const seen = new Map();
  let seed = 0x9e3779b9;
  const next = () => {
    seed ^= seed << 13; seed |= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed |= 0;
    return seed >>> 0;
  };
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 2_000_000; i += 1) {
    let token = '';
    const len = 8 + (next() % 13);
    for (let j = 0; j < len; j += 1) token += alphabet[next() % alphabet.length];
    const hash = legacyDjb2(token);
    const prior = seen.get(hash);
    if (prior !== undefined && prior !== token) {
      return { a: prior, b: token, hash, tries: i + 1 };
    }
    seen.set(hash, token);
  }
  return null;
}

const collision = findLegacyCollision();

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A complete cached session, shaped like the one `exchange` writes. */
function sessionRecord(overrides) {
  return {
    schema: 8,
    tokenKey: '',
    jwt: 'seeded-jwt',
    expiresAt: Date.now() + 3600_000,
    scope: 'create',
    permittedProjects: [],
    canvasAccess: [],
    permittedCanvasKeys: null,
    issuer: null,
    guestName: null,
    guestEmail: null,
    issuerName: null,
    issuerEmail: null,
    installUrl: null,
    currentSdkVersion: null,
    jiraBaseUrl: null,
    displayName: 'Sponsor',
    accountId: 'acct-seeded',
    isAdmin: false,
    qaAvailable: true,
    mintedAt: Date.now(),
    ...overrides,
  };
}

let calls = 0;
let responder = (token) => ({ guestName: `guest-${token}`, guestEmail: `${token}@example.com` });

globalThis.fetch = async (url, options) => {
  calls += 1;
  const payload = JSON.parse(options.body);
  const data = responder(payload.payload.canvasToken);
  return {
    ok: true,
    async json() {
      return {
        ok: true,
        data: {
          sessionJwt: `jwt-${calls}`,
          expiresAt: Date.now() + 3600_000,
          scope: 'create',
          permittedProjects: [],
          isAdmin: false,
          displayName: 'Sponsor',
          ...data,
        },
      };
    },
  };
};

/** Run `fn` with `globalThis.crypto` replaced. */
async function withCrypto(value, fn) {
  const define = Object.defineProperty;
  const realCrypto = globalThis.crypto;
  define(globalThis, 'crypto', { value, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    define(globalThis, 'crypto', { value: realCrypto, configurable: true, writable: true });
  }
}

/** Run `fn` with `crypto.subtle` absent, exactly as on a plain-http page. */
function withoutSubtle(fn) {
  return withCrypto({ getRandomValues: (arr) => arr }, fn);
}

const run = async () => {
  // ------------------------------------------------------------------
  // (a) The finding: a token swap that collided under the old 32-bit
  //     fingerprint must not reuse the cached session.
  // ------------------------------------------------------------------
  checkTrue('collision search found a pair', Boolean(collision));
  if (!collision) {
    console.error('FATAL could not find a djb2 collision; the detector below is void');
    process.exit(1);
  }
  console.log(`      (pair found after ${collision.tries} candidates, legacy djb2 = 0x${collision.hash})`);
  checkTrue('collision pair is two different tokens', collision.a !== collision.b);
  check('collision pair shares the pre-fix 32-bit fingerprint', legacyDjb2(collision.b), legacyDjb2(collision.a));

  {
    const storage = createStorage();
    const manager = createSessionManager(storage);
    const config = { canvasId: 'collision', apiUrl: 'https://api' };

    const beforeA = calls;
    await manager.exchange({ ...config, token: collision.a });
    check('collision: token A exchanges once', calls, beforeA + 1);
    const callsAfterA = calls;

    const tokenBSession = await manager.exchange({ ...config, token: collision.b });
    check('collision: token B re-exchanges (fetch calls advanced by 1)', calls, callsAfterA + 1);
    check('collision: cached session is B\'s, not A\'s', tokenBSession.guestName, `guest-${collision.b}`);

    const stored = JSON.parse(storage.getItem('jiratack_jwt_collision'));
    check('collision: stored session belongs to B', stored.guestName, `guest-${collision.b}`);
  }

  // ------------------------------------------------------------------
  // (b) In Node the fingerprint is the SHA-256 digest of the token.
  // ------------------------------------------------------------------
  {
    checkTrue('node exposes crypto.subtle (premise of this path)', Boolean(globalThis.crypto && globalThis.crypto.subtle));
    const storage = createStorage();
    const manager = createSessionManager(storage);
    const token = 'inviteNode.install1';

    await manager.exchange({ canvasId: 'node', apiUrl: 'https://api', token });
    const stored = JSON.parse(storage.getItem('jiratack_jwt_node'));
    checkMatch('sha256 path: tokenKey is sha256-<64 hex>', stored.tokenKey, /^sha256-[0-9a-f]{64}$/);
    check('sha256 path: tokenKey is the token digest', stored.tokenKey, `sha256-${sha256Hex(token)}`);
    check('sha256 path: schema is bumped past 7', stored.schema, 8);

    // TextEncoder encodes UTF-8, so a non-ASCII token must digest to the same
    // bytes node's own hasher sees.
    const unicode = 'invité-😀.install11';
    await manager.exchange({ canvasId: 'node-unicode', apiUrl: 'https://api', token: unicode });
    check(
      'sha256 path: non-ASCII token digests as UTF-8',
      JSON.parse(storage.getItem('jiratack_jwt_node-unicode')).tokenKey,
      `sha256-${sha256Hex(unicode)}`,
    );
  }

  // ------------------------------------------------------------------
  // (c) The unchanged happy path: the same token is served from cache.
  // ------------------------------------------------------------------
  {
    const storage = createStorage();
    const manager = createSessionManager(storage);
    const config = { canvasId: 'hit', apiUrl: 'https://api', token: 'inviteHit.install2' };

    const once = await manager.exchange(config);
    const afterFirst = calls;
    const twice = await manager.exchange(config);
    check('same token: no second fetch', calls, afterFirst);
    check('same token: same cached jwt', twice.jwt, once.jwt);
    check('same token: same cached identity', twice.guestName, once.guestName);
  }

  // ------------------------------------------------------------------
  // (d) Insecure context: FNV-1a over 128 bits, prefix part of the key.
  // ------------------------------------------------------------------
  await withoutSubtle(async () => {
    checkTrue('fallback context has no crypto.subtle', typeof globalThis.crypto.subtle === 'undefined');
    const storage = createStorage();
    const manager = createSessionManager(storage);
    const config = { canvasId: 'fallback', apiUrl: 'https://api', token: 'inviteHttp.install3' };

    const beforeFirst = calls;
    await manager.exchange(config);
    check('fallback: first exchange fetches', calls, beforeFirst + 1);
    const stored = JSON.parse(storage.getItem('jiratack_jwt_fallback'));
    checkMatch('fallback: tokenKey is fnv128-<32 hex>', stored.tokenKey, /^fnv128-[0-9a-f]{32}$/);
    check('fallback: schema is bumped past 7', stored.schema, 8);

    const afterFirst = calls;
    const again = await manager.exchange(config);
    check('fallback: same token reuses the cache', calls, afterFirst);
    check('fallback: reused session keeps its jwt', again.jwt, stored.jwt);

    await manager.exchange({ ...config, token: 'inviteHttp.install4' });
    check('fallback: a different token re-exchanges', calls, afterFirst + 1);

    // The algorithm prefix is part of the comparison: a cache written on the
    // https path must not be reused after dropping to the fallback.
    const shaToken = 'inviteMixed.install5';
    storage.setItem('jiratack_jwt_mixed', JSON.stringify(sessionRecord({
      schema: 8,
      tokenKey: `sha256-${sha256Hex(shaToken)}`,
      guestName: 'from-https',
    })));
    const beforeMixed = calls;
    const mixed = await manager.exchange({ canvasId: 'mixed', apiUrl: 'https://api', token: shaToken });
    check('fallback: a sha256 cache is not reused', calls, beforeMixed + 1);
    checkMatch('fallback: the rewritten cache is fnv128', JSON.parse(storage.getItem('jiratack_jwt_mixed')).tokenKey, /^fnv128-[0-9a-f]{32}$/);
    check('fallback: the rewritten cache is fresh', mixed.guestName, `guest-${shaToken}`);

    // The colliding pair must be distinguished here too.
    const beforePair = calls;
    await manager.exchange({ canvasId: 'fallback-pair', apiUrl: 'https://api', token: collision.a });
    await manager.exchange({ canvasId: 'fallback-pair', apiUrl: 'https://api', token: collision.b });
    check('fallback: the collision pair re-exchanges too', calls, beforePair + 2);
  });

  // ------------------------------------------------------------------
  // (d2) SubtleCrypto present but refusing to digest (some browsers report
  //      it in an insecure context) must fall back, not throw.
  // ------------------------------------------------------------------
  await withCrypto({
    getRandomValues: (arr) => arr,
    subtle: { digest() { throw new Error('Operation is not secure'); } },
  }, async () => {
    const storage = createStorage();
    const manager = createSessionManager(storage);
    const before = calls;
    let threw = null;
    try {
      await manager.exchange({ canvasId: 'throwing', apiUrl: 'https://api', token: 'inviteThrow.install12' });
    } catch (e) {
      threw = e;
    }
    check('throwing subtle: exchange does not reject', threw, null);
    check('throwing subtle: the token still exchanges', calls, before + 1);
    checkMatch(
      'throwing subtle: falls back to fnv128',
      JSON.parse(storage.getItem('jiratack_jwt_throwing')).tokenKey,
      /^fnv128-[0-9a-f]{32}$/,
    );
  });

  // ------------------------------------------------------------------
  // (d3) The prefix works both ways: a cache written in the fallback must not
  //      be reused once subtle crypto is available (http page -> https page).
  // ------------------------------------------------------------------
  {
    const upgradeStorage = createStorage();
    const upgradeToken = 'inviteUpgrade.install10';
    await withoutSubtle(async () => {
      const manager = createSessionManager(upgradeStorage);
      await manager.exchange({ canvasId: 'upgrade', apiUrl: 'https://api', token: upgradeToken });
      checkMatch(
        'algorithm swap: the http-context cache is fnv128',
        JSON.parse(upgradeStorage.getItem('jiratack_jwt_upgrade')).tokenKey,
        /^fnv128-[0-9a-f]{32}$/,
      );
    });

    const manager = createSessionManager(upgradeStorage);
    const beforeUpgrade = calls;
    await manager.exchange({ canvasId: 'upgrade', apiUrl: 'https://api', token: upgradeToken });
    check('algorithm swap: an fnv128 cache is not reused once subtle is back', calls, beforeUpgrade + 1);
    checkMatch(
      'algorithm swap: the cache is rewritten as sha256',
      JSON.parse(upgradeStorage.getItem('jiratack_jwt_upgrade')).tokenKey,
      /^sha256-[0-9a-f]{64}$/,
    );
  }

  // ------------------------------------------------------------------
  // (e) Schema bump: a v7 cache is re-exchanged even with the right digest.
  // ------------------------------------------------------------------
  {
    const storage = createStorage();
    const manager = createSessionManager(storage);
    const config = { canvasId: 'schema', apiUrl: 'https://api', token: 'inviteSchema.install6' };

    await manager.exchange(config);
    const genuine = JSON.parse(storage.getItem('jiratack_jwt_schema'));
    check('schema bump: genuine cache is schema 8', genuine.schema, 8);

    // Downgrade the genuine cache: same tokenKey, old schema.
    storage.setItem('jiratack_jwt_schema', JSON.stringify({ ...genuine, schema: 7 }));
    const beforeDowngrade = calls;
    await manager.exchange(config);
    check('schema bump: a genuine cache relabelled 7 re-exchanges', calls, beforeDowngrade + 1);

    // Hand-built v7 cache carrying the correct sha256 key.
    storage.setItem('jiratack_jwt_schema7', JSON.stringify(sessionRecord({
      schema: 7,
      tokenKey: `sha256-${sha256Hex('inviteSchema7.install7')}`,
      guestName: 'stale-v7',
    })));
    const beforeV7 = calls;
    const v7 = await manager.exchange({ canvasId: 'schema7', apiUrl: 'https://api', token: 'inviteSchema7.install7' });
    check('schema bump: a v7 cache with the correct digest re-exchanges', calls, beforeV7 + 1);
    check('schema bump: the v7 identity is replaced', v7.guestName, 'guest-inviteSchema7.install7');
  }

  // ------------------------------------------------------------------
  // (f) A cache holding the old 32-bit fingerprint is re-exchanged.
  // ------------------------------------------------------------------
  {
    const storage = createStorage();
    const manager = createSessionManager(storage);
    const token = 'inviteLegacy.install8';
    const config = { canvasId: 'legacykey', apiUrl: 'https://api', token };

    await manager.exchange(config);
    const genuine = JSON.parse(storage.getItem('jiratack_jwt_legacykey'));

    // Keep the current schema, swap in the pre-fix fingerprint value.
    storage.setItem('jiratack_jwt_legacykey', JSON.stringify({ ...genuine, tokenKey: legacyDjb2(token) }));
    const beforeOldKey = calls;
    await manager.exchange(config);
    check('old 32-bit tokenKey: re-exchanged', calls, beforeOldKey + 1);
    checkMatch(
      'old 32-bit tokenKey: rewritten as a digest',
      JSON.parse(storage.getItem('jiratack_jwt_legacykey')).tokenKey,
      /^sha256-[0-9a-f]{64}$/,
    );

    // And a hand-built current-schema cache holding the old value.
    storage.setItem('jiratack_jwt_oldkey', JSON.stringify(sessionRecord({
      schema: 8,
      tokenKey: legacyDjb2('inviteOldKey.install9'),
      guestName: 'stale-32-bit',
    })));
    const beforeHandBuilt = calls;
    const rebuilt = await manager.exchange({ canvasId: 'oldkey', apiUrl: 'https://api', token: 'inviteOldKey.install9' });
    check('old 32-bit tokenKey in a current-schema cache: re-exchanged', calls, beforeHandBuilt + 1);
    check('old 32-bit tokenKey: the old identity is replaced', rebuilt.guestName, 'guest-inviteOldKey.install9');
  }

  // The fallback must not have leaked into the rest of the run.
  checkTrue('crypto.subtle is restored after the fallback block', Boolean(globalThis.crypto && globalThis.crypto.subtle));

  console.log(`\n${passed}/${passed + failed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
};

run().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});

import crypto from 'node:crypto';
import { kvsGet, kvsSet, kvsSetIfAbsent, kvsDelete } from './kvs.js';

/**
 * A short-lived lock in the store, for a read-modify-write that must not
 * interleave with another invocation (D105).
 *
 * KVS has no compare-and-set on a value, so the lock is a key created with
 * `keyPolicy: FAIL_IF_EXISTS` and a TTL: the holder is whoever created it, and
 * release only deletes a lock this call still owns. The wait is bounded — a
 * caller that cannot acquire reports `locked: false` rather than blocking a
 * request indefinitely.
 *
 * **The TTL is not the arbiter.** Forge keeps a key whose TTL has passed but
 * has not been swept visible to `FAIL_IF_EXISTS` (up to 48 h), so a crashed
 * holder's key would block every later caller for that whole window. The lease
 * is therefore also written into the value (`expiresAt`): on contention an
 * expired lease is taken over by overwriting the key. Checking that lease and
 * overwriting it is two calls, not one atomic step (KVS has no compare-and-set
 * on a value); the re-read before the overwrite narrows a double takeover, and
 * the residual race is recorded in D105.
 */
function leaseOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.token !== 'string' || value.token.length === 0) return null;
  if (typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt)) return null;
  return value;
}

function leaseExpired(value, now) {
  const lease = leaseOf(value);
  return Boolean(lease) && now >= lease.expiresAt;
}

/**
 * A value that is not a lease (`{ token, expiresAt }`) cannot be aged, so it is
 * treated as abandoned rather than a lease that lasts forever: the previous
 * release wrote a bare token string, and a stale one of those whose TTL passed
 * would otherwise wedge its key until Forge sweeps it (W2).
 */
function sameStaleValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch (e) {
    return false;
  }
}

export async function withLock(key, fn, {
  ttlSeconds = 10,
  timeoutMs = 3000,
  retryMs = 40,
} = {}) {
  const token = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;
  const ttlOption = { ttl: { value: ttlSeconds, unit: 'SECONDS' } };
  let held = false;
  let writeFailures = 0;

  while (!held) {
    try {
      await kvsSetIfAbsent(key, { token, expiresAt: Date.now() + ttlSeconds * 1000 }, ttlOption);
      held = true;
      break;
    } catch (error) {
      // The key being present is contention (possibly a stale lease). A failed
      // write with no key present is a store failure, not "busy" — report it
      // instead of spinning until the deadline and answering RATE_LIMITED.
      let current;
      try {
        current = await kvsGet(key);
      } catch (readError) {
        throw readError;
      }
      if (current === undefined) {
        writeFailures += 1;
        if (writeFailures >= 2) throw error;
        if (Date.now() >= deadline) return { locked: false, value: null };
        await new Promise((resolve) => { setTimeout(resolve, retryMs); });
        continue;
      }
      writeFailures = 0;

      const stale = leaseOf(current) ? leaseExpired(current, Date.now()) : true;
      if (stale) {
        const confirm = await kvsGet(key);
        const stillStale = leaseOf(current)
          ? Boolean(confirm && leaseOf(confirm) && confirm.token === current.token
            && leaseExpired(confirm, Date.now()))
          : sameStaleValue(confirm, current);
        if (stillStale) {
          await kvsSet(key, { token, expiresAt: Date.now() + ttlSeconds * 1000 }, ttlOption);
          held = true;
          break;
        }
      }

      if (Date.now() >= deadline) return { locked: false, value: null };
      await new Promise((resolve) => { setTimeout(resolve, retryMs); });
    }
  }

  try {
    return { locked: true, value: await fn() };
  } finally {
    try {
      const current = await kvsGet(key);
      if (leaseOf(current) && current.token === token) await kvsDelete(key);
    } catch (e) {
      // The lease is the backstop; never fail the caller for a release error.
    }
  }
}

import crypto from 'node:crypto';
import { kvsGet, kvsSetIfAbsent, kvsDelete } from './kvs.js';

/**
 * A short-lived lock in the store, for a read-modify-write that must not
 * interleave with another invocation (D105).
 *
 * KVS has no compare-and-set on a value, so the lock is a key created with
 * `keyPolicy: FAIL_IF_EXISTS` and a TTL: the holder is whoever created it, the
 * TTL releases a crashed invocation, and release only deletes a lock this call
 * still owns. The wait is bounded — a caller that cannot acquire reports
 * `locked: false` rather than blocking a request indefinitely.
 */
export async function withLock(key, fn, {
  ttlSeconds = 10,
  timeoutMs = 3000,
  retryMs = 40,
} = {}) {
  const token = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let held = false;

  while (!held) {
    try {
      await kvsSetIfAbsent(key, token, { ttl: { value: ttlSeconds, unit: 'SECONDS' } });
      held = true;
    } catch (e) {
      if (Date.now() >= deadline) return { locked: false, value: null };
      await new Promise((resolve) => { setTimeout(resolve, retryMs); });
    }
  }

  try {
    return { locked: true, value: await fn() };
  } finally {
    try {
      const current = await kvsGet(key);
      if (current === token) await kvsDelete(key);
    } catch (e) {
      // The TTL releases it; never fail the caller for a release error.
    }
  }
}

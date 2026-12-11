import { kvsGet, kvsSet } from './kvs.js';

/**
 * A burst throttle for screenshot/attachment upload starts (D103).
 *
 * `beginScreenshotUpload` writes a manifest row, and each row can then be
 * filled with up to ~14 MB of chunks, so an unthrottled caller could create
 * unbounded storage pressure with one token. The count is per identity and per
 * fixed window; a legitimate reviewer uploads at most ~11 files and then ~11
 * again on a retry, so the ceiling is deliberately far above that.
 *
 * The counter is best-effort: a KVS failure allows the upload rather than
 * blocking a reviewer during a storage blip, and the read-modify-write is
 * approximate — two simultaneous starts can lose one count. A throttle does
 * not need to be exact; it needs to stop an unbounded loop.
 */
export const UPLOAD_QUOTA = {
  windowSeconds: 60,
  maxStarts: 60,
};

function identityOf(claims) {
  // A guest's `sub` is the sponsor, so keying on it alone would let every guest
  // on one invitation spend the sponsor's quota.
  const raw = (claims && (claims.guestId || claims.sub)) || 'unknown';
  // Forge storage is already installation-scoped, so the installation must not
  // be part of the key (its ARI contains `/`, which KVS rejects). The identity
  // is still scrubbed: an out-of-class character would make the key invalid and
  // the fail-open read below would silently disable the throttle.
  return String(raw).replace(/[^a-zA-Z0-9:._-]/g, '_');
}

export async function consumeUploadStart(claims, now = Date.now()) {
  const windowMs = UPLOAD_QUOTA.windowSeconds * 1000;
  const bucket = Math.floor(now / windowMs);
  // Storage is per installation; no `aud` segment (D103).
  const key = `uploadQuota:${identityOf(claims)}:${bucket}`;

  let used = 0;
  try {
    used = Number(await kvsGet(key)) || 0;
  } catch (e) {
    return { ok: true };
  }

  if (used >= UPLOAD_QUOTA.maxStarts) {
    const retryAfterSec = Math.max(1, Math.ceil(((bucket + 1) * windowMs - now) / 1000));
    return { ok: false, retryAfterSec };
  }

  try {
    await kvsSet(key, used + 1, { ttl: { value: UPLOAD_QUOTA.windowSeconds * 2, unit: 'SECONDS' } });
  } catch (e) {
    // Fail open: a throttle must not block uploads when the store is unhappy.
  }
  return { ok: true };
}

import crypto from 'crypto';
import { kvsGet, kvsSet } from './kvs.js';
import { withLock } from './kvsLock.js';
import { hashId } from './usage.js';

/**
 * Read-model index (revised data flow doc §3, Phase 3a).
 *
 * Jira's issue property stays the source of truth. This index is a cache:
 * URL hash → issue keys and canvas key → issue keys, maintained inside
 * createIssue. A missed or stale entry is healed by the JQL repair path
 * (Phase 3b), so every write here is best-effort and never fails a ticket.
 *
 * Race note: append is read-modify-write. Two simultaneous creates for the
 * same URL can each miss the other's key (last-writer-wins on overlap).
 * The repair path heals it on the next read miss. True compare-and-set
 * would need kvs.transact(); that is follow-up work, not this slice.
 */

export const MAX_KEYS_PER_ENTRY = 5000;

export function urlIndexKey(canonicalUrl) {
  const hash = crypto.createHash('sha256').update(String(canonicalUrl || ''), 'utf8').digest('hex').slice(0, 16);
  return `rm:url:${hash}`;
}

export function canvasIndexKey(canvasKey) {
  return `rm:canvas:${String(canvasKey || '')}`;
}

/**
 * Records a created ticket in both index entries. Never throws: the caller
 * awaits it for ordering but a failure only means the next read repairs.
 */
export async function recordPinInIndex({ canvasKey, url, issueKey }) {
  if (!issueKey) return { urlIndexed: false, canvasIndexed: false };
  try {
    const jobs = [];
    // The url entry is bucketed by canvas: without a canvas key there is no
    // bucket to write, so the JQL repair path owns those pins.
    if (url && canvasKey) jobs.push(appendUrlKey(url, canvasKey, issueKey));
    else jobs.push(Promise.resolve(false));
    if (canvasKey) jobs.push(appendCanvasKey(canvasKey, issueKey));
    else jobs.push(Promise.resolve(false));
    const [urlIndexed, canvasIndexed] = await Promise.all(jobs);
    return { urlIndexed, canvasIndexed };
  } catch (e) {
    return { urlIndexed: false, canvasIndexed: false };
  }
}

/**
 * Read side (Phase 3b). Shapes:
 *
 *   rm:url:<hash>    → { byCanvas: { <canvasKey>: { keys, complete } } }
 *   rm:canvas:<key>  → { keys, complete }
 *
 * A url bucket is complete for its canvas when a full scan has seen every
 * pin for that (canvas, url) pair. A canvas entry is complete only after a
 * wantAll scan (which sees every canvas pin) or when built purely by creates.
 * Appends never clear `complete`; only a replacing heal sets it. Legacy flat
 * { keys } entries from the write-only phase fail the shape check and are
 * treated as absent — the repair path overwrites them.
 */

export function isCompleteUrlBucket(entry, canvasKey) {
  const bucket = entry && entry.byCanvas && entry.byCanvas[String(canvasKey)];
  return Boolean(bucket && bucket.complete === true && Array.isArray(bucket.keys)) ? bucket.keys.slice() : null;
}

export function isCompleteCanvasEntry(entry) {
  return Boolean(entry && entry.complete === true && Array.isArray(entry.keys)) ? entry.keys.slice() : null;
}

export async function readUrlEntry(canonical) {
  if (!canonical) return null;
  try {
    const entry = await kvsGet(urlIndexKey(canonical));
    if (!entry || typeof entry !== 'object' || !entry.byCanvas || typeof entry.byCanvas !== 'object') return null;
    return entry;
  } catch (e) {
    return null;
  }
}

export async function readCanvasEntry(canvasKey) {
  if (!canvasKey) return null;
  try {
    const entry = await kvsGet(canvasIndexKey(canvasKey));
    if (!entry || !Array.isArray(entry.keys)) return null;
    return entry;
  } catch (e) {
    return null;
  }
}

async function withIndexLock(key, fn) {
  try {
    const outcome = await withLock(`rmLock:${key}`, fn, { ttlSeconds: 5, timeoutMs: 3000 });
    return outcome.locked ? outcome.value : false;
  } catch (e) {
    return false;
  }
}

async function appendUrlKey(canonical, canvasKey, issueKey) {
  const key = urlIndexKey(canonical);
  return withIndexLock(key, async () => {
    let entry = null;
    try {
      entry = await kvsGet(key);
    } catch (e) {
      return false;
    }
    const byCanvas = entry && entry.byCanvas && typeof entry.byCanvas === 'object' ? { ...entry.byCanvas } : {};
    let complete = false;
    if (canvasKey) {
      const bucket = byCanvas[String(canvasKey)] && typeof byCanvas[String(canvasKey)] === 'object'
        ? { keys: [], complete: false, ...byCanvas[String(canvasKey)] }
        : { keys: [], complete: false };
      const keys = Array.isArray(bucket.keys) ? bucket.keys.slice() : [];
      complete = bucket.complete === true;
      if (!keys.includes(issueKey)) {
        keys.push(issueKey);
        while (keys.length > MAX_KEYS_PER_ENTRY) {
          keys.shift();
          // An evicted key means this entry is no longer authoritative (S3-04).
          complete = false;
        }
      }
      byCanvas[String(canvasKey)] = { keys, complete };
    }
    try {
      await kvsSet(key, { byCanvas, updatedAt: Date.now() });
      return true;
    } catch (e) {
      return false;
    }
  });
}

async function appendCanvasKey(canvasKey, issueKey) {
  const key = canvasIndexKey(canvasKey);
  return withIndexLock(key, async () => {
    let entry = null;
    try {
      entry = await kvsGet(key);
    } catch (e) {
      return false;
    }
    const keys = entry && Array.isArray(entry.keys) ? entry.keys.slice() : [];
    let complete = entry ? entry.complete === true : false;
    if (!keys.includes(issueKey)) {
      keys.push(issueKey);
      while (keys.length > MAX_KEYS_PER_ENTRY) {
        keys.shift();
        // Eviction demotes the entry so the next read repairs (S3-04).
        complete = false;
      }
    }
    try {
      await kvsSet(key, {
        keys,
        complete,
        updatedAt: Date.now(),
      });
      return true;
    } catch (e) {
      return false;
    }
  });
}

/**
 * Heals the url bucket for one (canvas, url) pair from a full scan. Merges
 * rather than replaces: other canvases' buckets are untouched. `complete`
 * must be false when the scan truncated — a stamped-complete partial bucket
 * would serve a wrong subset with no repair.
 */
export async function healUrlBucket(canonical, canvasKey, issueKeys, complete = true) {
  if (!canonical || !canvasKey) return false;
  const unique = Array.from(new Set((issueKeys || []).filter(Boolean)));
  const found = unique.slice(-MAX_KEYS_PER_ENTRY);
  let entry = null;
  try {
    entry = await kvsGet(urlIndexKey(canonical));
  } catch (e) {
    return false;
  }
  const byCanvas = entry && entry.byCanvas && typeof entry.byCanvas === 'object' ? { ...entry.byCanvas } : {};
  const prior = byCanvas[String(canvasKey)] && typeof byCanvas[String(canvasKey)] === 'object'
    ? byCanvas[String(canvasKey)]
    : null;
  const mergedAll = Array.from(new Set([...(prior && Array.isArray(prior.keys) ? prior.keys : []), ...found]));
  const merged = mergedAll.slice(-MAX_KEYS_PER_ENTRY);
  const dropped = unique.length > found.length || mergedAll.length > merged.length;
  byCanvas[String(canvasKey)] = { keys: merged, complete: complete === true && !dropped };
  try {
    await kvsSet(urlIndexKey(canonical), { byCanvas, updatedAt: Date.now() });
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Heals the canvas entry. `complete` is true only when the scan saw every
 * canvas pin (the wantAll scan); a pair-scoped scan merges without
 * completing, so a partial entry is never promoted by accident.
 */
export async function healCanvasEntry(canvasKey, issueKeys, complete) {
  if (!canvasKey) return false;
  const unique = Array.from(new Set((issueKeys || []).filter(Boolean)));
  const found = unique.slice(-MAX_KEYS_PER_ENTRY);
  let entry = null;
  try {
    entry = await kvsGet(canvasIndexKey(canvasKey));
  } catch (e) {
    return false;
  }
  const prior = entry && Array.isArray(entry.keys) ? entry.keys : [];
  const mergedAll = Array.from(new Set([...prior, ...found]));
  const keys = complete === true ? found : mergedAll.slice(-MAX_KEYS_PER_ENTRY);
  const dropped = unique.length > found.length
    || (complete !== true && mergedAll.length > keys.length);
  try {
    await kvsSet(canvasIndexKey(canvasKey), {
      keys,
      complete: !dropped && (complete === true || (entry ? entry.complete === true : false)),
      updatedAt: Date.now(),
    });
    return true;
  } catch (e) {
    return false;
  }
}

// Repairs are full JQL scans — up to ~1,010 points at 1,000 pins. The budget
// bounds the storm when the index is systematically broken: 20/hour/install is
// ~20k points/hour worst case, and normal operation repairs at most once per
// new page. Exhaustion degrades to the partial index with truncated:true,
// never to an unbounded scan.
export const REPAIR_PER_HOUR = 20;

function repairCounterKey(installId, hour) {
  return `rm:repair:${hashId(installId)}:${hour}`;
}

export function repairHour(nowMs) {
  const d = new Date(typeof nowMs === 'number' ? nowMs : Date.now());
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}`;
}

export async function repairBudgetAllows(installId, nowMs) {
  if (!installId) return true;
  const key = repairCounterKey(installId, repairHour(nowMs));
  let count = 0;
  try {
    const raw = await kvsGet(key);
    count = Number((raw && raw.count) || 0) || 0;
  } catch (e) {
    return true;
  }
  if (count >= REPAIR_PER_HOUR) return false;
  try {
    await kvsSet(key, { count: count + 1 }, { ttl: { value: 2, unit: 'HOURS' } });
  } catch (e) {
    // A counter failure must not block the repair; fail open.
  }
  return true;
}

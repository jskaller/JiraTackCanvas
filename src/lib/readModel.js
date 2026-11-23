import crypto from 'crypto';
import { kvsGet, kvsSet } from './kvs.js';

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

async function appendKey(key, issueKey) {
  let entry = null;
  try {
    entry = await kvsGet(key);
  } catch (e) {
    return false;
  }
  const keys = Array.isArray(entry && entry.keys) ? entry.keys.slice() : [];
  if (!keys.includes(issueKey)) {
    keys.push(issueKey);
    while (keys.length > MAX_KEYS_PER_ENTRY) keys.shift();
  }
  try {
    await kvsSet(key, { keys, updatedAt: Date.now() });
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Records a created ticket in both index entries. Never throws: the caller
 * awaits it for ordering but a failure only means the next read repairs.
 */
export async function recordPinInIndex({ canvasKey, url, issueKey }) {
  if (!issueKey) return { urlIndexed: false, canvasIndexed: false };
  try {
    const jobs = [];
    if (url) jobs.push(appendKey(urlIndexKey(url), issueKey));
    else jobs.push(Promise.resolve(false));
    if (canvasKey) jobs.push(appendKey(canvasIndexKey(canvasKey), issueKey));
    else jobs.push(Promise.resolve(false));
    const [urlIndexed, canvasIndexed] = await Promise.all(jobs);
    return { urlIndexed, canvasIndexed };
  } catch (e) {
    return { urlIndexed: false, canvasIndexed: false };
  }
}

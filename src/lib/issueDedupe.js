import crypto from 'node:crypto';
import { kvsGet, kvsSet, kvsSetIfAbsent, kvsDelete } from './kvs.js';

/**
 * One ticket per identical capture, even when the reply was lost.
 *
 * A submitted pin can reach Jira while the browser loses its confirmation (the
 * page navigated, the overlay was re-injected, the request timed out). The
 * reviewer then files "the same thing" again and gets two tickets with two
 * keys. Jira's own search is not reliable fast enough to catch that, so a
 * short-lived record in KVS closes the window immediately after a create.
 *
 * The key is content, not a per-submission id: the retry is a *new* form and
 * would carry a new id. Change the summary (or the element) to file a second
 * ticket on purpose.
 *
 * The claim is a real compare-and-set (D81). Reading then writing lost a race
 * that mattered: two submissions milliseconds apart both read nothing and both
 * created, which is exactly the duplicate this file exists to prevent.
 */

const PREFIX = 'pinDedupe:';
export const DEDUPE_WINDOW_MS = 30 * 60 * 1000;
// A create takes seconds. Past this, a pending claim is assumed dead (the
// worker was killed mid-flight) and may be taken over.
const CLAIM_STALE_MS = 90 * 1000;
const CLAIM_WAIT_MS = 15000;
const CLAIM_POLL_MS = 250;

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function dedupeDetails({
  canvas,
  url,
  summary,
  textChange = null,
  selector = null,
  pinPosition = '',
}) {
  return {
    canvas: String(canvas || ''),
    url: String(url || ''),
    summary: String(summary || '').trim().toLowerCase(),
    textChange: textChange
      ? {
        original: String(textChange.original || '').trim(),
        suggested: String(textChange.suggested || '').trim(),
      }
      : null,
    // A selector identifies the element; a position is the fallback for
    // captures that have none. Both are stable for "the same headline".
    place: String(selector || pinPosition || ''),
  };
}

function keyFor(details) {
  const digest = crypto.createHash('sha256').update(JSON.stringify(details)).digest('hex');
  return `${PREFIX}${digest.slice(0, 32)}`;
}

/**
 * Reserve this capture before creating anything (D81).
 *
 * Returns `{ ok: true, key, token }` when we own it, `{ duplicate }` when an
 * identical ticket already exists, or `{ ok: false, reason: 'in-flight' }` when
 * another invocation is still creating it and we ran out of patience. A caller
 * that does not get `ok` must not create.
 */
export async function claimDedupe(details, options = {}) {
  const key = keyFor(details);
  const waitMs = Number.isFinite(options.waitMs) ? Number(options.waitMs) : CLAIM_WAIT_MS;
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + waitMs;

  for (;;) {
    let claimed = false;
    try {
      await kvsSetIfAbsent(
        key,
        { state: 'pending', token, at: Date.now() },
        { ttl: { value: 2, unit: 'HOURS' } },
      );
      claimed = true;
    } catch (e) {
      claimed = false;
    }
    if (claimed) return { ok: true, key, token };

    let row = null;
    try {
      row = await kvsGet(key);
    } catch (e) {
      row = null;
    }
    if (row && typeof row.key === 'string') {
      if (Number(row.at || 0) > Date.now() - DEDUPE_WINDOW_MS) {
        return { duplicate: { key: row.key, id: row.id || null, at: row.at || null } };
      }
      // A ticket recorded longer ago than the window is not a duplicate any
      // more. Clear it so the claim can be taken, instead of waiting out the
      // in-flight deadline for a row that will never move again.
      try {
        await kvsDelete(key);
      } catch (e) {
        // ignore — the next loop retries the claim
      }
      continue;
    }
    if (row && row.state === 'pending' && Number(row.at || 0) < Date.now() - CLAIM_STALE_MS) {
      // The invocation that held this died before filing. Take it over rather
      // than block the reviewer for the rest of the window.
      try {
        await kvsDelete(key);
      } catch (e) {
        // ignore — the next attempt retries the claim
      }
      continue;
    }
    if (Date.now() >= deadline) return { ok: false, reason: 'in-flight' };
    await pause(CLAIM_POLL_MS);
  }
}

/**
 * Give the claim back when the create did not happen, so a retry is not blocked
 * by a reservation that produced nothing. Only the owner may release it.
 */
export async function releaseDedupe(claim) {
  if (!claim || !claim.key || !claim.token) return;
  try {
    const row = await kvsGet(claim.key);
    if (row && row.token === claim.token) await kvsDelete(claim.key);
  } catch (e) {
    // A stale pending claim is taken over after CLAIM_STALE_MS anyway.
  }
}

/**
 * Called as soon as Jira accepts the create, before any slower writes.
 *
 * Overwrites the pending claim with the ticket, so a later submission is told
 * the key instead of being refused as "in flight" (D81).
 */
export async function rememberCreatedIssue(details, issue) {
  try {
    await kvsSet(keyFor(details), {
      key: issue.key,
      id: issue.id || null,
      at: Date.now(),
    }, { ttl: { value: 1, unit: 'HOURS' } });
  } catch (e) {
    // A storage failure only loses the guard, not the ticket.
  }
}

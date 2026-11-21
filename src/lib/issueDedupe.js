import crypto from 'node:crypto';
import { kvsGet, kvsSet } from './kvs.js';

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
 */

const PREFIX = 'pinDedupe:';
export const DEDUPE_WINDOW_MS = 30 * 60 * 1000;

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

/** The issue this capture already created, or null. Never blocks a create. */
export async function findRecentDuplicate(details) {
  try {
    const row = await kvsGet(keyFor(details));
    if (!row || typeof row !== 'object' || typeof row.key !== 'string') return null;
    if (!Number.isFinite(row.at) || Date.now() - row.at > DEDUPE_WINDOW_MS) return null;
    return { key: row.key, id: row.id || null, at: row.at };
  } catch (e) {
    return null;
  }
}

/** Called as soon as Jira accepts the create, before any slower writes. */
export async function rememberCreatedIssue(details, issue) {
  try {
    await kvsSet(keyFor(details), {
      key: issue.key,
      id: issue.id || null,
      at: Date.now(),
    });
  } catch (e) {
    // A storage failure only loses the guard, not the ticket.
  }
}

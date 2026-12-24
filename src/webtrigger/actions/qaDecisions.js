import crypto from 'node:crypto';
import { errorResult } from '../../lib/errors.js';
import { withLock } from '../../lib/kvsLock.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { kvsGet, kvsSet } from '../../lib/kvs.js';
import { canAccessCanvas } from '../middleware/scope.js';

/**
 * Reviewer decisions (QA pack, Q7).
 *
 * A decision is the reviewer's own triage note — "this is a brand word, stet
 * it" — not a shared record. It follows the reviewer across their browsers and
 * is never visible to another reviewer; the ticket is the shared audit trail.
 *
 * The storage key therefore starts with the reviewer's account, not the canvas.
 * Account ids and URLs are hashed rather than embedded: a key should not put a
 * person's identity or a URL into logs and debug output.
 */

const TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const STATES = new Set(['kept', 'stet']);
const MAX_ENTRIES = 500;
const MAX_KEY_LENGTH = 400;
const MAX_REASON = 200;
const MAX_VALUE_BYTES = 128 * 1024;
const RECORD_VERSION = 1;
// Reviewer triage state is not a permanent system of record; a TTL bounds the
// per-page rows an account can accumulate (S2-10). The ticket is the durable
// audit trail.
export const DECISIONS_TTL_DAYS = 90;

function digest(value, length) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length);
}

/** Stable, opaque storage key. Exported for the tests and for debugging. */
export function decisionsStorageKey(accountId, canvasId, pageUrl, tool) {
  return [
    'qaDecisions',
    digest(accountId, 12),
    digest(canvasId, 12),
    digest(pageUrl, 16),
    tool,
  ].join(':');
}

/**
 * Shared validation. Returns either `{ error }` or the resolved request.
 *
 * Guests never reach the QA pack (D49), and the pack gate is checked again on
 * every call rather than trusted from the browser (D51).
 */
function validate(payload, claims) {
  if (!claims || typeof claims.sub !== 'string' || claims.sub.length === 0) {
    return { error: errorResult('TOKEN_INVALID', 'A reviewer identity is required.') };
  }
  if (claims.scope === 'guest_create') {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'Guests do not have QA tools.') };
  }
  if (claims.qaAvailable !== true) {
    return { error: errorResult('UPGRADE_REQUIRED', 'The QA pack is not enabled for this installation.') };
  }

  const canvasId = typeof (payload && payload.canvasId) === 'string' ? payload.canvasId.trim() : '';
  if (!canvasId) return { error: errorResult('BAD_REQUEST', 'canvasId is required.') };
  if (!canAccessCanvas(claims, canvasId)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.') };
  }

  const rawPage = typeof (payload && payload.pageUrl) === 'string' ? payload.pageUrl : '';
  const pageUrl = normalizeUrl(rawPage);
  if (!pageUrl) return { error: errorResult('BAD_REQUEST', 'pageUrl is required.') };

  const tool = typeof (payload && payload.tool) === 'string' ? payload.tool : '';
  if (!TOOL_RE.test(tool)) return { error: errorResult('BAD_REQUEST', 'tool must be a QA tool id.') };

  return {
    accountId: claims.sub,
    canvasId,
    pageUrl,
    tool,
    key: decisionsStorageKey(claims.sub, canvasId, pageUrl, tool),
  };
}

function emptyRecord() {
  return { version: RECORD_VERSION, updatedAt: null, decisions: {}, suppressedRules: {} };
}

async function readRecord(key) {
  let stored;
  try {
    stored = await kvsGet(key);
  } catch (e) {
    console.error('[JiraTack] qa decisions read failed:', e && e.message ? e.message : e);
    return null;
  }
  if (!stored || typeof stored !== 'object') return emptyRecord();
  return {
    version: RECORD_VERSION,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    decisions: stored.decisions && typeof stored.decisions === 'object' ? stored.decisions : {},
    suppressedRules: stored.suppressedRules && typeof stored.suppressedRules === 'object'
      ? stored.suppressedRules
      : {},
  };
}

function sanitiseReason(value) {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().slice(0, MAX_REASON)
    : null;
}

/**
 * Invalid entries are dropped rather than failing the whole save: one bad row
 * must not lose a reviewer's other decisions. The contract says so.
 */
function mergeDecisions(incoming, existing, accountId, now) {
  const out = {};
  if (!incoming || typeof incoming !== 'object') return out;

  Object.keys(incoming).slice(0, MAX_ENTRIES).forEach((key) => {
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) return;
    const entry = incoming[key];
    const state = entry && entry.state;
    if (!STATES.has(state)) return;
    const previous = existing[key];
    const unchanged = previous && previous.state === state && typeof previous.at === 'string';
    out[key] = {
      state,
      reason: sanitiseReason(entry.reason),
      by: accountId,
      at: unchanged ? previous.at : now,
    };
  });

  return out;
}

function mergeSuppressed(incoming, existing, accountId, now) {
  const out = {};
  if (!incoming || typeof incoming !== 'object') return out;

  Object.keys(incoming).slice(0, MAX_ENTRIES).forEach((rule) => {
    if (typeof rule !== 'string' || rule.length === 0 || rule.length > MAX_KEY_LENGTH) return;
    const entry = incoming[rule];
    const previous = existing[rule];
    out[rule] = {
      reason: sanitiseReason(entry && entry.reason),
      by: accountId,
      at: previous && typeof previous.at === 'string' ? previous.at : now,
    };
  });

  return out;
}

export async function qaGetDecisions(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const record = await readRecord(request.key);
  if (!record) return errorResult('INTERNAL', 'The review decisions could not be read.');

  return {
    ok: true,
    data: {
      decisions: record.decisions,
      suppressedRules: record.suppressedRules,
      updatedAt: record.updatedAt,
    },
  };
}

export async function qaSaveDecisions(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  // The payload is the reviewer's whole map for this page and tool, so the
  // write replaces the document (a union would resurrect a cleared decision).
  // The lock serialises the read/write so the record is never left half-written
  // and an unchanged entry keeps its `at` (D106).
  const outcome = await withLock(`qaDecisions:${request.key}`, async () => {
    const existing = await readRecord(request.key);
    if (!existing) return { error: errorResult('INTERNAL', 'The review decisions could not be read.') };

    const now = new Date().toISOString();
    const record = {
      version: RECORD_VERSION,
      updatedAt: now,
      decisions: mergeDecisions(payload.decisions, existing.decisions, request.accountId, now),
      suppressedRules: mergeSuppressed(
        payload.suppressedRules,
        existing.suppressedRules,
        request.accountId,
        now,
      ),
    };

    const bytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
    if (bytes > MAX_VALUE_BYTES) {
      return {
        error: errorResult(
          'CAPACITY_EXCEEDED',
          'Too many review decisions for one page. Raise the kept findings and stet fewer.',
          { bytes, limit: MAX_VALUE_BYTES },
        ),
      };
    }

    try {
      await kvsSet(request.key, record, { ttl: { value: DECISIONS_TTL_DAYS, unit: 'DAYS' } });
    } catch (e) {
      console.error('[JiraTack] qa decisions write failed:', e && e.message ? e.message : e);
      return { error: errorResult('INTERNAL', 'The review decisions could not be saved.') };
    }
    return { record, now };
  });

  if (!outcome.locked) {
    return errorResult('RATE_LIMITED', 'Another save is in progress for this page. Try again.');
  }
  if (outcome.value.error) return outcome.value.error;
  const { record, now } = outcome.value;

  return {
    ok: true,
    data: {
      saved: Object.keys(record.decisions).length,
      suppressed: Object.keys(record.suppressedRules).length,
      updatedAt: now,
    },
  };
}

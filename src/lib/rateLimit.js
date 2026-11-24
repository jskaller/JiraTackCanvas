/**
 * Rate-limit translation (revised data flow doc §5, pacer slice).
 *
 * When Jira answers 429 the product must degrade to "wait and retry", never
 * to a bare INTERNAL error that invites an immediate resubmit. The form
 * already reopens with the draft on failure, so a clear message plus the
 * server's Retry-After is the whole client contract — no client change.
 */

export const RATE_LIMITED_CODE = 'RATE_LIMITED';

/** Defensive single-header read off a Jira response of either shape. */
export function responseHeader(res, name) {
  try {
    return res && res.headers && typeof res.headers.get === 'function'
      ? res.headers.get(name)
      : null;
  } catch (e) {
    return null;
  }
}

/** Cap the advertised wait: an hourly reset is real, but nobody should stare at a form for it. */
export const MAX_RETRY_AFTER_SEC = 300;

export function parseRetryAfter(value) {
  const seconds = Number.parseInt(String(value || '').trim(), 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(seconds, MAX_RETRY_AFTER_SEC);
}

/**
 * Reads a Jira response. `getHeader` is injected because the Forge response
 * shape exposes headers differently from fetch; anything missing means
 * "limited, unknown wait" rather than an exception.
 */
export function rateLimitInfo(status, getHeader) {
  if (Number(status) !== 429) return { limited: false, retryAfterSec: null };
  let retryAfterSec = null;
  try {
    retryAfterSec = parseRetryAfter(getHeader && getHeader('Retry-After'));
  } catch (e) {
    retryAfterSec = null;
  }
  return { limited: true, retryAfterSec };
}

export function rateLimitedResult(status, getHeader, what = 'ticket write') {
  const { retryAfterSec } = rateLimitInfo(status, getHeader);
  const wait = retryAfterSec === null
    ? 'a short while'
    : `about ${retryAfterSec} second${retryAfterSec === 1 ? '' : 's'}`;
  return {
    ok: false,
    error: {
      code: RATE_LIMITED_CODE,
      message: `Jira is rate-limiting requests right now. Wait ${wait}, then retry — the ${what} is unchanged and nothing was lost.`,
      details: retryAfterSec === null ? null : { retryAfterSec },
    },
  };
}

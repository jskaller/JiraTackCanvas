/**
 * QA pack access (D144).
 *
 * The QA pack is a site edition, but it is not available to everyone on the
 * site: Jira admins keep an explicit allowlist of account ids. Guests never
 * receive QA tools, and the per-browser checkbox is only a display preference.
 */

export const MAX_QA_ALLOWED_USERS = 200;
const ACCOUNT_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;

export function normalizeQaAllowedUsers(value) {
  const seen = new Set();
  const out = [];
  const entries = Array.isArray(value) ? value : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const accountId = typeof entry.accountId === 'string' ? entry.accountId.trim() : '';
    if (!ACCOUNT_ID_RE.test(accountId) || seen.has(accountId)) continue;
    const displayName = typeof entry.displayName === 'string'
      ? entry.displayName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
      : '';
    seen.add(accountId);
    out.push({ accountId, displayName });
    if (out.length >= MAX_QA_ALLOWED_USERS) break;
  }
  return out;
}

export function qaAccountAllowed(config, accountId) {
  if (!config || config.qaPackEnabled !== true) return false;
  const id = typeof accountId === 'string' ? accountId.trim() : '';
  if (!id) return false;
  const list = Array.isArray(config.qaAllowedUsers) ? config.qaAllowedUsers : [];
  return list.some((entry) => entry && entry.accountId === id);
}

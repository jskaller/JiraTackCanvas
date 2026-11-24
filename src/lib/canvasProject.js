import api, { route } from '@forge/api';

/**
 * The admin-chosen host project for canvas tickets (canvas-tickets plan).
 *
 * The app never creates projects, so this only ever names an existing one.
 * Validation happens at selection time: a project the app cannot Browse or
 * create in is refused with the specific reason, instead of failing later
 * on first canvas creation under a custom permission scheme.
 */

const KEY_RE = /^[A-Z][A-Z0-9_]{1,9}$/;

/** Uppercase-trimmed key, or null when it cannot be a Jira project key. */
export function normaliseProjectKey(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toUpperCase();
  if (!KEY_RE.test(key)) return null;
  return key;
}

async function getStatus(path) {
  try {
    const res = await api.asApp().requestJira(route`${path}`);
    return Number(res && res.status) || 0;
  } catch (e) {
    return 0;
  }
}

/**
 * Whether the app can use the project for canvas tickets. Returns
 * `{ ok: true }` or `{ ok: false, reason }` where reason is one of
 * `bad-key`, `not-found-or-hidden`, `no-create`, `unreachable`.
 * Never throws: an unknown failure reads as unreachable.
 */
export async function checkProjectWritable(rawKey) {
  const key = normaliseProjectKey(rawKey);
  if (!key) return { ok: false, reason: 'bad-key' };
  let projectStatus = 0;
  try {
    projectStatus = await getStatus(`/rest/api/3/project/${key}`);
  } catch (e) {
    return { ok: false, reason: 'unreachable' };
  }
  if (projectStatus === 404) {
    // Jira answers 404 both when the project is missing and when the app
    // lacks Browse: either way there is nothing usable here, and the fix
    // is the same (create it or grant the app Browse).
    return { ok: false, reason: 'not-found-or-hidden' };
  }
  if (projectStatus !== 200) {
    return { ok: false, reason: 'unreachable' };
  }
  let metaStatus = 0;
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/createmeta/${key}/issuetypes`);
    metaStatus = Number(res && res.status) || 0;
  } catch (e) {
    return { ok: false, reason: 'unreachable' };
  }
  if (metaStatus !== 200) {
    return { ok: false, reason: 'no-create' };
  }
  return { ok: true };
}

const REASON_MESSAGE = {
  'bad-key': 'That does not look like a Jira project key (letters, digits, underscore, up to 10 characters).',
  'not-found-or-hidden': 'JiraTack cannot see that project: it does not exist, or the app lacks Browse permission. Grant the JiraTack app Browse Projects there first.',
  'no-create': 'JiraTack can see that project but cannot create issues in it. Grant the app Create Issues permission first.',
  unreachable: 'Jira did not answer the project check. Try again.',
};

/**
 * Resolves an admin's project choice to a clean key. Returns `{ ok: true, key }`
 * (empty string clears the setting, no check needed) or
 * `{ ok: false, code, message }` — a flat failure the caller wraps in its own
 * envelope. The Jira access check runs here so a blocked project is refused
 * at selection time, not on first canvas creation.
 */
export async function resolveCanvasTicketProject(rawKey) {
  const text = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!text) return { ok: true, key: '' };
  const key = normaliseProjectKey(text);
  if (!key) {
    return { ok: false, code: 'VALIDATION_ERROR', message: REASON_MESSAGE['bad-key'] };
  }
  const check = await checkProjectWritable(key);
  if (!check.ok) {
    return { ok: false, code: 'VALIDATION_ERROR', message: REASON_MESSAGE[check.reason] || REASON_MESSAGE.unreachable };
  }
  return { ok: true, key };
}

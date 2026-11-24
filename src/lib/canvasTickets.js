import api, { route } from '@forge/api';
import { errorResult } from './errors.js';
import { kvsGet, kvsSet } from './kvs.js';
import { rateLimitedResult, responseHeader } from './rateLimit.js';

/**
 * Master canvas-index ticket (canvas-tickets plan, Phase 2).
 *
 * One plain task per config project, labelled `jiratack-canvas-index`,
 * holding the JiraTack branding. Canvas tickets (Phase 3) reference it by
 * convention only — no Jira parent/subtask links, so no workflow can block
 * creation. The guard row makes repeat calls idempotent; a deleted ticket
 * is detected by a direct read and recreated.
 */

export const MASTER_LABEL = 'jiratack-canvas-index';
export const MASTER_SUMMARY = '[JiraTack] Canvas index';

const GUARD_PREFIX = 'canvasMasterTicket:';

function guardKey(projectKey) {
  return `${GUARD_PREFIX}${projectKey}`;
}

function masterDescription() {
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'JiraTack canvas index' }],
      },
      {
        type: 'paragraph',
        content: [{
          type: 'text',
          text: 'This ticket is managed by the JiraTack app. It marks the project that hosts one ticket per review canvas. Do not delete it while canvases exist — a missing index ticket is recreated on next use.',
        }],
      },
    ],
  };
}

async function readIssueKey(issueKey) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=key`);
    if (res.ok) {
      const data = await res.json();
      if (data && data.key) return { ok: true, key: data.key };
    }
    return { ok: false, status: Number(res && res.status) || 0, res };
  } catch (e) {
    return { ok: false, status: 0, res: null };
  }
}

async function searchMasterTicket(projectKey) {
  const jql = `project = "${projectKey}" AND labels = "${MASTER_LABEL}" ORDER BY created ASC`;
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jql, fields: ['key'], maxResults: 5 }),
    });
    if (!res.ok) return { ok: false, status: Number(res.status) || 0, res };
    const data = await res.json();
    const issues = (data && data.issues) || [];
    return { ok: true, key: issues.length > 0 ? issues[0].key : null, res };
  } catch (e) {
    return { ok: false, status: 0, res: null };
  }
}

async function defaultTaskType(projectKey) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
    if (!res.ok) return { ok: false, status: Number(res.status) || 0, res };
    const data = await res.json();
    const types = (data && data.issueTypes) || [];
    const task = types.find((t) => t && t.name === 'Task') || types[0];
    if (!task || !task.id) return { ok: false, status: 0, res: null };
    return { ok: true, id: String(task.id) };
  } catch (e) {
    return { ok: false, status: 0, res: null };
  }
}

/**
 * Returns `{ ok: true, data: { key, created } }`. Never creates duplicates:
 * guard row first, then direct read, then search, then create — in that order.
 */
export async function ensureMasterTicket(projectKey) {
  if (typeof projectKey !== 'string' || projectKey.length === 0) {
    return errorResult('BAD_REQUEST', 'A config project is required.');
  }

  try {
    const guard = await kvsGet(guardKey(projectKey));
    if (guard && typeof guard.key === 'string' && guard.key) {
      const seen = await readIssueKey(guard.key);
      if (seen.ok) return { ok: true, data: { key: seen.key, created: false } };
      if (seen.status && Number(seen.status) !== 404) {
        if (Number(seen.status) === 429) {
          return rateLimitedResult(seen.status, () => responseHeader(seen.res, 'Retry-After'), 'canvas index lookup');
        }
        // Any other read failure falls through to search rather than failing:
        // the guard may simply be stale.
      }
    }
  } catch (e) {
    // A store failure must not block the lookup below.
  }

  const found = await searchMasterTicket(projectKey);
  if (!found.ok) {
    if (Number(found.status) === 429) {
      return rateLimitedResult(found.status, () => responseHeader(found.res, 'Retry-After'), 'canvas index search');
    }
    return errorResult('INTERNAL', `Canvas index search failed with HTTP ${found.status || 'unknown'}.`);
  }
  if (found.key) {
    try {
      await kvsSet(guardKey(projectKey), { key: found.key, updatedAt: Date.now() });
    } catch (e) {
      // The guard is an optimisation; the search heals it next time.
    }
    return { ok: true, data: { key: found.key, created: false } };
  }

  const taskType = await defaultTaskType(projectKey);
  if (!taskType.ok) {
    if (Number(taskType.status) === 429) {
      return rateLimitedResult(taskType.status, () => responseHeader(taskType.res, 'Retry-After'), 'canvas index setup');
    }
    return errorResult('VALIDATION_ERROR', 'That project has no creatable issue type for the index ticket.');
  }

  let created;
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          summary: MASTER_SUMMARY,
          description: masterDescription(),
          issuetype: { id: taskType.id },
          labels: [MASTER_LABEL],
        },
      }),
    });
    if (!res.ok) {
      if (Number(res.status) === 429) {
        return rateLimitedResult(res.status, () => responseHeader(res, 'Retry-After'), 'canvas index creation');
      }
      return errorResult('INTERNAL', `Canvas index ticket creation failed with HTTP ${res.status}.`);
    }
    created = await res.json();
  } catch (e) {
    return errorResult('INTERNAL', e && e.message ? e.message : String(e));
  }

  if (!created || !created.key) {
    return errorResult('INTERNAL', 'Canvas index ticket creation returned no key.');
  }
  try {
    await kvsSet(guardKey(projectKey), { key: created.key, updatedAt: Date.now() });
  } catch (e) {
    // ignore — search finds it next time
  }
  return { ok: true, data: { key: created.key, created: true } };
}

import api, { route } from '@forge/api';
import { errorResult } from './errors.js';
import { kvsGet, kvsSet, kvsSetIfAbsent, kvsDelete } from './kvs.js';
import { rateLimitedResult, responseHeader } from './rateLimit.js';
import { attachScreenshot } from '../webtrigger/actions/attachments.js';
import { PIN_IMAGE_DATA_URL } from './brandImage.js';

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
export const SEED_THUMBNAIL_FILENAME = 'jiratack-canvas-preview.png';
export const MASTER_PIN_FILENAME = 'jiratack-pin.png';
export const SEED_ARCHIVED_LABEL = 'jiratack-archived';
export const SEED_DELETED_LABEL = 'jiratack-deleted';

const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]{1,9}-\d+$/;

/** Whether a canvas key is a Jira issue key (a seed ticket), not a generated one. */
export function isSeedTicketKey(key) {
  return typeof key === 'string' && JIRA_KEY_RE.test(key);
}

/** Project prefix of a seed ticket key (`KAN-118` → `KAN`), or null. */
export function projectOfSeedKey(key) {
  if (!isSeedTicketKey(key)) return null;
  return String(key).split('-')[0];
}

/**
 * The master index ticket key recorded for a config project, or null. Read
 * path only: never creates, never heals — display and filters read the
 * linkage, they do not maintain it.
 */
export async function readMasterTicketKey(projectKey) {
  if (!projectKey) return null;
  try {
    const guard = await kvsGet(guardKey(projectKey));
    if (guard && typeof guard.key === 'string' && isSeedTicketKey(guard.key)) return guard.key;
  } catch (e) {
    // Display must never fail the list.
  }
  return null;
}

/**
 * Attaches the canvas page capture to the seed ticket and references it
 * centered inline in the seed description. Runs best-effort from ticket
 * creation (first capture only): nothing here may fail the ticket.
 *
 * Idempotent by attachment filename: a repeat finds the file and only
 * repairs a missing inline reference. Returns `{ ok, attached, described }`
 * or a rate-limit result the caller may surface or swallow.
 *
 * NOTE: the centered mediaSingle shape follows Atlassian's ADF examples,
 * but inline rendering has not been verified against a live Jira — confirm
 * the image renders centered (not just as an attachment) on first use.
 */
export async function ensureSeedThumbnail(issueKey, dataUrl) {
  if (!issueKey || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    return { ok: false, attached: false, described: false };
  }
  return ensureInlineImage({
    issueKey,
    filename: SEED_THUMBNAIL_FILENAME,
    dataUrl,
    what: 'seed thumbnail',
  });
}

/**
 * Brands the master index ticket with the centered pin image. Same mechanics
 * as the seed thumbnail: attach once by filename, reference centered inline.
 */
export async function ensureMasterBranding(issueKey) {
  if (!issueKey) return { ok: false, attached: false, described: false };
  return ensureInlineImage({
    issueKey,
    filename: MASTER_PIN_FILENAME,
    dataUrl: PIN_IMAGE_DATA_URL,
    what: 'master branding',
  });
}

/** Best-effort master branding: never fails the ensure call. */
async function brandQuietly(issueKey) {
  try {
    return await ensureMasterBranding(issueKey);
  } catch (e) {
    // ignore — the next ensure retries
    return { ok: false, attached: false, described: false };
  }
}

const LOCK_PREFIX = 'jiratackLock:';
const LOCK_TTL_MINUTES = 5;
const LOCK_WAIT_MS = 2000;
const LOCK_RETRY_MS = 100;

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create-if-absent lease with a native KVS TTL. A crashed invocation cannot
 * leave a permanent row, and normal callers release immediately. Jira's
 * create/brand sequence is bounded well inside the five-minute lease.
 */
async function acquireLock(name) {
  const key = `${LOCK_PREFIX}${name}`;
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      await kvsSetIfAbsent(key, { token }, { ttl: { value: LOCK_TTL_MINUTES, unit: 'MINUTES' } });
      return { key, token };
    } catch (e) {
      // Another invocation owns the lease; retry until the wait budget ends.
    }
    await pause(Math.min(LOCK_RETRY_MS, Math.max(0, deadline - Date.now())));
  }
  return null;
}

async function releaseLock(lock) {
  if (!lock) return;
  try {
    const current = await kvsGet(lock.key);
    if (current && current.token === lock.token) await kvsDelete(lock.key);
  } catch (e) {
    // The native TTL is the backstop when a release cannot reach KVS.
  }
}

async function ensureInlineImage(args) {
  const lock = await acquireLock(`inline:${args.issueKey}`);
  if (!lock) return { ok: false, attached: false, described: false };
  try {
    return await ensureInlineImageUnlocked(args);
  } finally {
    await releaseLock(lock);
  }
}

async function ensureInlineImageUnlocked({ issueKey, filename, dataUrl, what }) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=description,attachment`);
    if (!res.ok) {
      if (Number(res.status) === 429) {
        return rateLimitedResult(res.status, () => responseHeader(res, 'Retry-After'), `${what} lookup`);
      }
      console.error(`[JiraTack] ${what} lookup failed for ${issueKey}: HTTP ${res.status}`);
      // A missing seed ticket is not recreated here: the canvas record is
      // authoritative and the next repair path covers reads.
      return { ok: false, attached: false, described: false };
    }
    const issue = await res.json();
    const fields = (issue && issue.fields) || {};
    const attachments = Array.isArray(fields.attachment) ? fields.attachment : [];
    const existing = attachments.find((a) => a && a.filename === filename);
    const description = fields.description;
    const content = description && Array.isArray(description.content) ? description.content.slice() : null;
    let attachmentId = existing && existing.id ? String(existing.id) : null;
    let attached = false;
    if (!attachmentId) {
      const uploaded = await attachScreenshot(issueKey, dataUrl, filename);
      attachmentId = uploaded && uploaded.id ? String(uploaded.id) : null;
      if (!attachmentId) {
        console.error(`[JiraTack] ${what} attachment returned no id for ${issueKey}`);
        return { ok: false, attached: false, described: false };
      }
      attached = true;
    }
    // ADF media nodes reference the media-service UUID, not the numeric
    // attachment id: the content endpoint 303-redirects to the media file URL.
    const media = await resolveMediaId(attachmentId);
    if (!media.ok) {
      if (media.rateLimited) return media.rateLimited;
      console.error(`[JiraTack] ${what} media id could not be resolved for attachment ${attachmentId} on ${issueKey}`);
      return { ok: false, attached, described: false };
    }
    const mediaId = media.mediaId;
    const inline = content ? findInlineMedia(content, mediaId) : null;
    if (inline && inline.attrs && inline.attrs.layout === 'center') {
      return { ok: true, attached: false, described: false, already: true };
    }
    if (!content) return { ok: true, attached, described: false };
    if (inline) {
      inline.attrs = { ...(inline.attrs || {}), layout: 'center' };
    } else {
      content.push(centeredImageNode(mediaId));
    }
    try {
      const put = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { description: { ...description, content } } }),
      });
      if (!put.ok) {
        if (Number(put.status) === 429) {
          return rateLimitedResult(put.status, () => responseHeader(put, 'Retry-After'), `${what} description`);
        }
        let detail = '';
        try { detail = await put.text(); } catch (e) { detail = ''; }
        console.error(`[JiraTack] ${what} description failed for ${issueKey}: HTTP ${put.status}${detail ? ` ${detail.slice(0, 500)}` : ''}`);
        return { ok: false, attached, described: false };
      }
      return { ok: true, attached, described: true };
    } catch (e) {
      console.error(`[JiraTack] ${what} description threw for ${issueKey}:`, e && e.message ? e.message : e);
      return { ok: false, attached, described: false };
    }
  } catch (e) {
    console.error(`[JiraTack] ${what} failed for ${issueKey}:`, e && e.message ? e.message : e);
    return { ok: false, attached: false, described: false };
  }
}

function findInlineMedia(content, mediaId) {
  const want = String(mediaId).toLowerCase();
  for (const node of content) {
    if (!node || node.type !== 'mediaSingle' || !Array.isArray(node.content)) continue;
    const child = node.content.find((entry) => entry
      && entry.type === 'media'
      && entry.attrs
      && String(entry.attrs.id).toLowerCase() === want);
    if (child) return node;
  }
  return null;
}

function centeredImageNode(mediaId) {
  return {
    type: 'mediaSingle',
    attrs: { layout: 'center' },
    content: [{
      type: 'media',
      attrs: { id: String(mediaId), type: 'file', collection: '' },
    }],
  };
}

const GUARD_PREFIX = 'canvasMasterTicket:';

function guardKey(projectKey) {
  return `${GUARD_PREFIX}${projectKey}`;
}

/**
 * Best-effort Done transition for bookkeeping tickets (seed, master). Jira
 * has no create-as-Done; the transition may not exist or be permitted, and a
 * missing Done status must never fail the ticket. Never throws and never
 * returns ok:false — callers treat a miss as "stays in its create status".
 * A 429 is reported distinctly (rateLimited) so callers can tell throttling
 * apart from "no such transition".
 */
async function readDoneTransitionId(requester, issueKey) {
  try {
    const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}/transitions`);
    if (!res.ok) {
      if (Number(res.status) === 429) return { rateLimited: true };
      return {};
    }
    const data = await res.json();
    const transitions = (data && data.transitions) || [];
    const hasCategory = (t) => t && t.to && t.to.statusCategory && typeof t.to.statusCategory.key === 'string';
    const done = transitions.find((t) => hasCategory(t) && t.to.statusCategory.key === 'done' && t.id)
      || transitions.find((t) => !hasCategory(t) && t.to && typeof t.to.name === 'string' && t.to.name.trim().toLowerCase() === 'done' && t.id);
    return done ? { id: String(done.id) } : {};
  } catch (e) {
    return {};
  }
}

export async function markIssueDone(requester, issueKey, what) {
  const label = what || 'ticket';
  try {
    const found = await readDoneTransitionId(requester, issueKey);
    if (found.rateLimited) {
      console.log(`[JiraTack] ${label} Done transition rate-limited for ${issueKey}; stays in its create status.`);
      return { ok: true, transitioned: false, rateLimited: true };
    }
    if (!found.id) return { ok: true, transitioned: false };
    const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: found.id } }),
    });
    if (!res.ok) {
      if (Number(res.status) === 429) {
        console.log(`[JiraTack] ${label} Done transition rate-limited for ${issueKey}; stays in its create status.`);
        return { ok: true, transitioned: false, rateLimited: true };
      }
      console.error(`[JiraTack] ${label} Done transition failed for ${issueKey}: HTTP ${res.status}`);
      return { ok: true, transitioned: false };
    }
    return { ok: true, transitioned: true };
  } catch (e) {
    console.error(`[JiraTack] ${label} Done transition threw for ${issueKey}:`, e && e.message ? e.message : e);
    return { ok: true, transitioned: false };
  }
}

const MEDIA_ID_RE = /\/file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/**
 * ADF media nodes reference the media-service UUID, not the numeric
 * attachment id. The attachment content endpoint 303-redirects to the media
 * file URL, which carries the UUID. Returns `{ ok, mediaId }`, a retryable
 * 429 result, or `{ ok: false }` when the UUID cannot be resolved.
 */
async function resolveMediaId(attachmentId) {
  let res;
  try {
    res = await api.asApp().requestJira(route`/rest/api/3/attachment/content/${attachmentId}`, {
      method: 'GET',
      redirect: 'manual',
    });
  } catch (e) {
    return { ok: false };
  }
  if (res && Number(res.status) === 429) {
    return {
      ok: false,
      rateLimited: rateLimitedResult(res.status, () => responseHeader(res, 'Retry-After'), 'media id lookup'),
    };
  }
  const location = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
  const url = (res && res.url) || null;
  const match = MEDIA_ID_RE.exec(`${location || ''} ${url || ''}`);
  if (!match) return { ok: false };
  return { ok: true, mediaId: match[1].toLowerCase() };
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
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=key,project,labels`);
    if (res.ok) {
      const data = await res.json();
      const fields = (data && data.fields) || {};
      if (data && data.key) {
        return {
          ok: true,
          key: data.key,
          projectKey: fields.project && fields.project.key ? String(fields.project.key) : '',
          labels: Array.isArray(fields.labels) ? fields.labels.filter((label) => typeof label === 'string') : [],
        };
      }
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

/**
 * Bookkeeping tickets are flat tasks, never Epics and never subtasks: prefer
 * Task, then any non-subtask that is not an Epic, then any non-subtask.
 */
export function pickTaskIssueType(types) {
  const list = Array.isArray(types) ? types : [];
  return list.find((t) => t && t.name === 'Task' && !t.subtask)
    || list.find((t) => t && !t.subtask && t.name !== 'Epic')
    || list.find((t) => t && !t.subtask)
    || list[0]
    || null;
}

async function defaultTaskType(projectKey) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
    if (!res.ok) return { ok: false, status: Number(res.status) || 0, res };
    const data = await res.json();
    const types = (data && data.issueTypes) || (data && data.values) || [];
    const task = pickTaskIssueType(types);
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
  const lock = await acquireLock(`master:${projectKey}`);
  if (!lock) {
    return errorResult('INTERNAL', 'The canvas index is being ensured elsewhere. Try again.');
  }
  try {
    return await ensureMasterTicketUnlocked(projectKey);
  } finally {
    await releaseLock(lock);
  }
}

async function ensureMasterTicketUnlocked(projectKey) {
  try {
    const guard = await kvsGet(guardKey(projectKey));
    if (guard && typeof guard.key === 'string' && guard.key) {
      const seen = await readIssueKey(guard.key);
      if (seen.ok && seen.projectKey === projectKey && seen.labels.includes(MASTER_LABEL)) {
        await brandQuietly(seen.key);
        return { ok: true, data: { key: seen.key, created: false } };
      }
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
    await brandQuietly(found.key);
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
  // Brand before Done: a Done status can lock later description/attachment
  // writes on strict schemes, so the pin lands first. If branding missed, the
  // ticket stays in its create status so the branding retry stays possible.
  const branded = await brandQuietly(created.key);
  if (branded && branded.ok && (branded.described || branded.already)) {
    await markIssueDone(api.asApp(), created.key, 'master ticket');
  } else {
    console.log(`[JiraTack] master ticket ${created.key} stays in its create status until branding lands; Done deferred.`);
  }
  return { ok: true, data: { key: created.key, created: true } };
}

async function readIssueLabels(issueKey) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels`);
    if (!res.ok) return { ok: false, status: Number(res.status) || 0 };
    const data = await res.json();
    const labels = data && data.fields && Array.isArray(data.fields.labels) ? data.fields.labels : [];
    return { ok: true, labels: labels.filter((l) => typeof l === 'string') };
  } catch (e) {
    return { ok: false, status: 0 };
  }
}

async function writeIssueLabels(issueKey, labels) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { labels } }),
    });
    if (!res.ok) return { ok: false, status: Number(res.status) || 0, res };
    return { ok: true };
  } catch (e) {
    return { ok: false, status: 0, res: null };
  }
}

function withLabel(labels, label) {
  return labels.includes(label) ? labels.slice() : [...labels, label];
}

function withoutLabel(labels, label) {
  return labels.filter((l) => l !== label);
}

/**
 * Marks (or unmarks) the seed ticket archived. Best-effort: the canvas
 * record is the source of truth; a failed label write is logged by the
 * caller, never fatal. Returns `{ ok }`.
 */
export async function setSeedTicketArchived(issueKey, archived) {
  if (!issueKey) return { ok: false };
  const current = await readIssueLabels(issueKey);
  if (!current.ok) return { ok: false };
  const next = archived ? withLabel(current.labels, SEED_ARCHIVED_LABEL) : withoutLabel(current.labels, SEED_ARCHIVED_LABEL);
  if (next.length === current.labels.length && next.every((l, i) => l === current.labels[i])) {
    return { ok: true };
  }
  const written = await writeIssueLabels(issueKey, next);
  return { ok: written.ok };
}

/**
 * Deletes the seed ticket when its canvas is deleted. Delete permission is
 * commonly withheld, so 403/404 falls back to a marker label rather than
 * failing the canvas deletion. Returns `{ ok, deleted, marked }`.
 */
export async function deleteSeedTicket(issueKey) {
  if (!issueKey) return { ok: false, deleted: false, marked: false };
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'DELETE',
    });
    if (res.ok) return { ok: true, deleted: true, marked: false };
    if (Number(res.status) === 429) {
      return { ...rateLimitedResult(res.status, () => responseHeader(res, 'Retry-After'), 'seed ticket deletion'), deleted: false, marked: false };
    }
    if (Number(res.status) === 403 || Number(res.status) === 404) {
      // Cannot delete: leave a marker so the orphan is identifiable.
      const current = await readIssueLabels(issueKey);
      if (!current.ok) return { ok: false, deleted: false, marked: false };
      const written = await writeIssueLabels(issueKey, withLabel(current.labels, SEED_DELETED_LABEL));
      return { ok: written.ok, deleted: false, marked: written.ok };
    }
    return { ok: false, deleted: false, marked: false };
  } catch (e) {
    return { ok: false, deleted: false, marked: false };
  }
}

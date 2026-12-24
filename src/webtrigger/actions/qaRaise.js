import crypto from 'node:crypto';
import api, { route } from '@forge/api';
import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { responseHeader } from '../../lib/rateLimit.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { normalizeUrl, MAX_URL_CHARS } from '../../shared/urlNormalize.js';
import { writeMetadata } from '../../lib/metadata.js';
import { withLock } from '../../lib/kvsLock.js';
import {
  qaEmptyBody,
  qaEpicBody,
  qaTaskBody,
  qaTaskSummary,
} from '../../lib/qaBodies.js';
import {
  isTicketKey,
  listCanvasTickets,
  readContainer,
  readTicket,
  writeTicket,
} from '../../lib/qaTickets.js';

/**
 * Raise or update the QA tickets for one page.
 *
 * One **Epic** per canvas is the container; one **Task** per work item is the
 * deliverable — a document compared against the page, or a tool run. Raising
 * again *updates* those tasks instead of creating new ones, which is what makes
 * changing your mind cheap: the panel sends back the ticket key it was given
 * last time and the body is replaced, with the previous body archived as a
 * comment.
 *
 * The server never invents a target. An `updateKey` is honoured only when it is
 * registered to this canvas and page, so a browser cannot point an update at an
 * arbitrary issue.
 */

const MAX_WORK = 30;
// Bounded concurrency per raise (D105). Twelve clears the 45 s bridge budget
// with several times the headroom at realistic latencies, without spending the
// site's rate budget in one burst. The call ceiling covers MAX_WORK items at
// three Jira calls each plus the fixed per-raise calls. Exported so the limit
// can be tuned — and lowered by tests — without touching the loop.
export const QA_RAISE_LIMITS = {
  concurrency: 12,
  callBudget: 120,
};
const MAX_FINDINGS = 100;
const MAX_FIELD = 2000;
const TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const STATUSES = new Set(['raised', 'clean', 'not-run', 'failed']);

function validateItem(item) {
  if (!item || typeof item !== 'object') return null;
  const tool = String(item.tool || '');
  if (!TOOL_RE.test(tool)) return null;

  const updateKey = item.updateKey == null ? null : String(item.updateKey).trim();
  if (updateKey !== null && !isTicketKey(updateKey)) return { error: `updateKey ${updateKey} is not a Jira key.` };

  const findings = (Array.isArray(item.findings) ? item.findings : [])
    .filter((finding) => finding && typeof finding === 'object')
    .slice(0, MAX_FINDINGS)
    .map((finding) => ({
      key: String(finding.key || ''),
      rule: String(finding.rule || ''),
      severity: String(finding.severity || 'warning').slice(0, 20),
      target: String(finding.target || '').slice(0, MAX_FIELD),
      message: String(finding.message || '').slice(0, MAX_FIELD),
      fix: String(finding.fix || '').slice(0, MAX_FIELD),
      evidence: finding.evidence && typeof finding.evidence === 'object' ? finding.evidence : null,
    }));

  return {
    tool,
    toolName: String(item.toolName || item.name || tool).slice(0, 80),
    label: String(item.label || '').slice(0, 120),
    status: STATUSES.has(item.status) ? item.status : 'raised',
    raised: Math.max(0, Number(item.raised) || findings.length),
    accepted: Math.max(0, Number(item.accepted) || 0),
    updateKey,
    findings,
  };
}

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

  const pageUrl = normalizeUrl(typeof (payload && payload.pageUrl) === 'string' ? payload.pageUrl : '');
  if (!pageUrl) return { error: errorResult('BAD_REQUEST', 'pageUrl is required.') };
  // The metadata property refuses a URL over MAX_URL_CHARS, so a QA ticket
  // with a longer one would be created and then silently lose its property (RC-9).
  if (pageUrl.length > MAX_URL_CHARS) {
    return { error: errorResult('VALIDATION_ERROR', `pageUrl must be ${MAX_URL_CHARS} characters or fewer.`) };
  }

  const projectKey = typeof (payload && payload.projectKey) === 'string'
    ? payload.projectKey.trim().toUpperCase()
    : '';
  if (!projectKey) return { error: errorResult('BAD_REQUEST', 'projectKey is required.') };

  const listIn = Array.isArray(payload && payload.work) ? payload.work : [];
  if (listIn.length > MAX_WORK) {
    return { error: errorResult('BAD_REQUEST', 'Too many work items in one raise.') };
  }

  const work = [];
  for (const item of listIn) {
    const parsed = validateItem(item);
    if (parsed && parsed.error) return { error: errorResult('BAD_REQUEST', parsed.error) };
    if (!parsed) return { error: errorResult('BAD_REQUEST', 'Every work item needs a valid tool id.') };
    work.push(parsed);
  }
  if (work.length === 0) {
    return { error: errorResult('BAD_REQUEST', 'There is nothing to raise.') };
  }

  const pinPosition = typeof (payload && payload.pinPosition) === 'string'
    && /^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/.test(payload.pinPosition)
    ? payload.pinPosition
    : '50,50';

  return {
    accountId: claims.sub,
    canvasId,
    pageUrl,
    projectKey,
    pinPosition,
    cycleAt: typeof payload.cycleAt === 'string' && Number.isFinite(Date.parse(payload.cycleAt))
      ? payload.cycleAt
      : new Date().toISOString(),
    reviewerName: String((payload && payload.reviewerName) || '').slice(0, 80),
    work,
  };
}

/**
 * Can this reviewer raise into this project?
 *
 * `permittedProjects` is a snapshot minted when the browser connected, so a
 * space created since is missing from it. A web trigger cannot re-read the
 * user's access, but it can ask Jira whether this *account* may create issues
 * in the project, which is the fact the snapshot was standing in for. The
 * snapshot stays as a fast path; a view token is still held to its list.
 */
async function userCanCreateIn(projectKey, accountId) {
  if (!accountId) return null;
  try {
    const projectRes = await api.asApp().requestJira(route`/rest/api/3/project/${projectKey}`);
    if (!projectRes.ok) return null;
    const project = await projectRes.json();
    const id = project && project.id;
    if (!id) return null;

    const res = await api.asApp().requestJira(route`/rest/api/3/permissions/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId,
        projectPermissions: [{ permissions: ['CREATE_ISSUES'], projects: [id] }],
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const entry = (data && Array.isArray(data.projectPermissions) && data.projectPermissions[0]) || null;
    return Boolean(entry && Array.isArray(entry.projects) && entry.projects.length > 0);
  } catch (e) {
    return null;
  }
}

export async function projectIsAllowed(projectKey, claims, options = {}) {
  const permitted = claims && claims.permittedProjects;
  if (permitted === '*') return true;
  // A token minted without the claim is not an unrestricted token. Fail closed.
  if (!Array.isArray(permitted)) return false;
  const inSnapshot = permitted.includes(projectKey);
  // A view token is claim-held by design. A create token can ask Jira live:
  // `requireLive` ignores the snapshot fast path so revoked project access is
  // refused on the very next pin create (S2-03).
  if (claims.scope === 'view') return inSnapshot;
  if (options && options.requireLive && claims.scope === 'create') {
    if (!claims.sub) return false;
    const live = await userCanCreateIn(projectKey, claims.sub);
    // An unavailable permission service keeps the snapshot answer rather than
    // blocking every create; an explicit refusal always wins.
    return live === null ? inSnapshot : live;
  }
  if (inSnapshot) return true;
  // An empty snapshot is not an allow-all; it goes through the live Jira check
  // below, just like a project missing from a non-empty snapshot.
  const allowed = await userCanCreateIn(projectKey, claims.sub);
  // null: the check was unavailable. The create still has to pass createmeta,
  // and a licensed user holding a canvas token is not an anonymous stranger.
  return allowed !== false;
}

export async function loadIssueTypes(projectKey) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
  if (!res.ok) return { ok: false, status: res.status };
  const data = await res.json();
  const list = (data && (data.issueTypes || data.values)) || [];
  const epic = list.find((type) => type.hierarchyLevel === 1)
    || list.find((type) => /^epic$/i.test(String(type.name || '')));
  const subtask = list.find((type) => type.subtask === true);
  const task = list.find((type) => !type.subtask && type !== epic && /^task$/i.test(String(type.name || '')))
    || list.find((type) => !type.subtask && type !== epic);
  return { ok: true, epic, task, subtask };
}

/**
 * The field that links a Task to its Epic.
 *
 * Company-managed projects still use an "Epic Link" custom field, team-managed
 * ones use `parent`. Ask createmeta for this issue type rather than guessing:
 * picking the wrong one rejects every create.
 */
export async function epicLinkField(projectKey, typeId) {
  const res = await api.asApp().requestJira(
    route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${typeId}`,
  );
  if (!res.ok) return null;
  try {
    const data = await res.json();
    const fields = (data && data.fields) || {};
    const hit = Object.values(fields).find((field) => (
      /epic link/i.test(String((field && field.name) || ''))
      || /gh-epic-link/.test(String(field && field.schema && field.schema.custom))
    ));
    return hit && hit.fieldId ? hit.fieldId : null;
  } catch (e) {
    return null;
  }
}

export async function createQaIssue(fields) {  const post = (body) => api.asApp().requestJira(
    route`/rest/api/3/issue?overrideScreenSecurity=true&overrideEditableFlag=true`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: body }),
    },
  );

  let res = await post(fields);
  // A reporter who cannot be set must not lose the whole raise.
  if (!res.ok && res.status === 400 && fields.reporter) {
    const retryFields = { ...fields };
    delete retryFields.reporter;
    res = await post(retryFields);
  }

  if (!res.ok) {
    let detail = '';
    try {
      detail = await res.text();
    } catch (e) {
      detail = '';
    }
    return {
      ok: false,
      status: res.status,
      detail: detail.slice(0, 600),
      retryAfter: responseHeader(res, 'Retry-After'),
    };
  }
  const created = await res.json();
  if (!created || !created.key) return { ok: false, status: 500, detail: 'no key' };
  return { ok: true, key: created.key, url: created.self || null };
}

export async function updateQaIssue(key, fields) {
  const res = await api.asApp().requestJira(
    route`/rest/api/3/issue/${key}?overrideScreenSecurity=true&overrideEditableFlag=true`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    },
  );
  if (res.ok) return { ok: true };
  let detail = '';
  try {
    detail = await res.text();
  } catch (e) {
    detail = '';
  }
  return {
    ok: false,
    status: res.status,
    detail: detail.slice(0, 600),
    retryAfter: responseHeader(res, 'Retry-After'),
  };
}

export async function issueExists(key) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=summary`);
  return res.ok;
}

async function readDescription(key) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=description`);
  if (!res.ok) return null;
  try {
    const data = await res.json();
    return (data && data.fields && data.fields.description) || null;
  } catch (e) {
    return null;
  }
}

async function addComment(key, adf) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: adf }),
  });
  return res.ok;
}

/** The previous request, kept as a comment so the change is auditable. */
function supersededAdf(previous) {
  const content = [{
    type: 'paragraph',
    content: [{
      type: 'text',
      text: 'Superseded by a later QA update. Previous request:',
      marks: [{ type: 'strong' }],
    }],
  }];
  if (previous && previous.type === 'doc' && Array.isArray(previous.content)) {
    content.push(...previous.content);
  } else if (typeof previous === 'string' && previous.trim()) {
    content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: previous.slice(0, 5000) }],
    });
  }
  return { type: 'doc', version: 1, content };
}

/**
 * What the ticket is asking for, as a value rather than as rendered ADF: the
 * rendered body carries a cycle timestamp, so hashing it would make every raise
 * look like a change.
 */
function workHash(item) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({
      tool: item.tool,
      label: item.label,
      status: item.status,
      raised: item.raised,
      accepted: item.accepted,
      keys: item.findings.map((finding) => finding.key).sort(),
    }))
    .digest('hex')
    .slice(0, 32);
}

function offsetPosition(position, index) {
  const [rawX, rawY] = String(position || '50,50').split(',');
  const x = Number(rawX);
  const y = Number(rawY);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return position;
  const shifted = Math.max(0, Math.min(99, y + index * 1.5));
  return `${x.toFixed(1)},${shifted.toFixed(1)}`;
}

function metadataFor({ canvasName, canvasKey, pageUrl, position, qa }) {
  return {
    version: 1,
    pin: {
      canvas: canvasName,
      canvasId: canvasKey,
      url: pageUrl,
      position,
      selector: null,
    },
    qa,
  };
}

function groupByPage(tickets) {
  const groups = new Map();
  tickets.forEach((ticket) => {
    const page = ticket.pageUrl || '';
    if (!groups.has(page)) groups.set(page, []);
    groups.get(page).push(ticket);
  });
  return [...groups.entries()]
    .map(([pageUrl, rows]) => ({ pageUrl, tickets: rows }))
    .sort((left, right) => left.pageUrl.localeCompare(right.pageUrl));
}

/** The project an epic lives in, when the container record predates projects. */
export async function projectOfEpic(epicKey) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${epicKey}?fields=project`);
  if (!res.ok) return null;
  try {
    const data = await res.json();
    return (data && data.fields && data.fields.project && data.fields.project.key) || null;
  } catch (e) {
    return null;
  }
}

export async function qaRaise(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');
  const canvasKey = canvas.key;
  const canvasName = canvas.name;

  // The container is chosen before anything is raised. It is never invented
  // here: a raise that silently mints an epic makes "where did this go?" a
  // question nobody can answer until the ticket already exists.
  const container = await readContainer(canvasKey);
  if (!container) {
    return errorResult('NO_CONTAINER', 'Choose a project or an epic before raising tickets.');
  }
  const projectKey = container.projectKey
    || (container.epicKey ? await projectOfEpic(container.epicKey) : null);
  if (!projectKey) {
    return errorResult('NO_CONTAINER', 'The project for this round could not be resolved.');
  }
  if (request.projectKey && request.projectKey !== projectKey) {
    return errorResult(
      'CONTAINER_MISMATCH',
      `This canvas raises into ${projectKey}, not ${request.projectKey}.`,
    );
  }

  if (!(await projectIsAllowed(projectKey, claims))) {
    return errorResult('INSUFFICIENT_SCOPE', 'You cannot create tickets in that project.');
  }

  const types = await loadIssueTypes(projectKey);
  if (!types.ok) {
    return errorResult(
      types.status === 404 ? 'NOT_FOUND' : 'INTERNAL',
      'The project could not be read for issue types.',
    );
  }
  if (!types.task && !types.subtask) {
    return errorResult('VALIDATION_ERROR', 'That project has no ticket type a QA task can be created with.');
  }

  const cycleId = `qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const epic = container.epicKey ? { key: container.epicKey, url: container.url || '' } : null;
  if (epic && !(await issueExists(epic.key))) {
    return errorResult(
      'CONTAINER_MISSING',
      'The epic for this round no longer exists. Choose a container again.',
    );
  }
  // Project mode: tasks stand alone, with no parent and no epic link.
  const parentless = !epic;
  if (parentless && !types.task) {
    return errorResult('VALIDATION_ERROR', 'That project has no standalone task type.');
  }
  const workType = types.task || types.subtask;

  // --- one task per work item, bounded concurrency ---------------------------
  // The panel's order is the contract: results come back in input order and a
  // new ticket's pin offset comes from its position among the creates, not from
  // whichever pipeline happens to finish first (D105).
  const tasks = new Array(request.work.length);
  const failed = [];
  let calls = 0;
  let budgetHit = false;

  // Cost is reserved for the whole item before any await, in one tick: a
  // per-call check let every in-flight worker pass against a stale count and
  // overshoot the ceiling by the pool width. An item either fits entirely or
  // does not start, so a half-updated ticket cannot be left behind either.
  const reserve = (cost) => {
    if (calls + cost > QA_RAISE_LIMITS.callBudget) {
      budgetHit = true;
      return false;
    }
    calls += cost;
    return true;
  };

  const startedAt = Date.now();

  // Resolve the epic link once per raise; the create metadata is per issue type.
  const epicLink = parentless || !types.task
    ? null
    : await epicLinkField(projectKey, types.task.id);

  // Reading the per-item ticket record is a KVS read, cheap enough to do up
  // front: it decides which items are skips and which get a pin offset.
  const existing = await Promise.all(request.work.map((item) => (
    item.updateKey ? readTicket(canvasKey, request.pageUrl, item.updateKey) : Promise.resolve(null)
  )));

  const hashOf = request.work.map((item) => workHash(item));
  const skipped = request.work.map((item, i) => {
    if (existing[i] && existing[i].bodyHash === hashOf[i]) return 'unchanged';
    if (item.raised === 0 && !existing[i]) return 'nothing-to-file';
    return null;
  });

  let createIndex = 0;
  const createOffset = request.work.map((item, i) => (
    skipped[i] || existing[i] ? null : (createIndex += 1)
  ));

  const skippedTask = (item) => ({
    tool: item.tool,
    label: item.label,
    key: null,
    url: '',
    created: false,
    updated: false,
    emptied: false,
    skipped: true,
  });

  // Every item gets a task record, success or not: a hole serialises to `null`
  // and the panel dereferences `task.key` (D105).
  const failedRecord = (item, i, failure) => {
    failed.push(failure);
    tasks[i] = skippedTask(item);
  };

  const budgetRecord = (item, i) => {
    failedRecord(item, i, {
      tool: item.tool,
      label: item.label,
      status: null,
      detail: 'the raise reached its call ceiling',
      budget: true,
    });
  };

  // Two work items can name the same updateKey (two comparisons labelled the
  // same). Their read→comment→replace cycles must not interleave, or one body
  // is replaced without ever being archived. One lane per target key.
  const lanes = new Map();
  function inLane(key, fn) {
    const previous = lanes.get(key) || Promise.resolve();
    const run = previous.then(fn, fn);
    lanes.set(key, run.then(() => {}, () => {}));
    return run;
  }

  async function raiseItem(item, i) {
    if (skipped[i] === 'unchanged') {
      tasks[i] = {
        tool: item.tool,
        label: item.label,
        key: existing[i].key,
        url: '',
        created: false,
        updated: false,
        emptied: item.raised === 0,
        skipped: true,
      };
      return;
    }
    if (skipped[i] === 'nothing-to-file') {
      tasks[i] = {
        tool: item.tool,
        label: item.label,
        key: null,
        url: '',
        created: false,
        updated: false,
        emptied: true,
        skipped: true,
      };
      return;
    }

    const description = item.raised === 0
      ? qaEmptyBody({
        toolName: item.toolName,
        label: item.label,
        pageUrl: request.pageUrl,
        cycleAt: request.cycleAt,
        reviewerName: request.reviewerName,
      })
      : qaTaskBody({
        toolId: item.tool,
        toolName: item.toolName,
        label: item.label,
        findings: item.findings,
        pageUrl: request.pageUrl,
        cycleAt: request.cycleAt,
        reviewerName: request.reviewerName,
        accepted: item.accepted,
      });

    if (existing[i]) {
      // read description + archive comment + replace
      if (!reserve(3)) { budgetRecord(item, i); return; }
      const previous = await readDescription(existing[i].key);
      if (previous) {
        await addComment(existing[i].key, supersededAdf(previous));
      }

      const updated = await updateQaIssue(existing[i].key, {
        summary: qaTaskSummary({ pageUrl: request.pageUrl, toolName: item.toolName, label: item.label }),
        description,
      });
      if (!updated.ok) {
        failedRecord(item, i, {
          tool: item.tool, label: item.label, status: updated.status, detail: updated.detail,
        });
        return;
      }

      await writeTicket(canvasKey, request.pageUrl, {
        key: existing[i].key,
        tool: item.tool,
        label: item.label,
        bodyHash: hashOf[i],
        roundId: container.roundId,
      });
      tasks[i] = {
        tool: item.tool,
        label: item.label,
        key: existing[i].key,
        url: '',
        created: false,
        updated: true,
        emptied: item.raised === 0,
        skipped: false,
      };
      return;
    }

    const fields = {
      summary: qaTaskSummary({ pageUrl: request.pageUrl, toolName: item.toolName, label: item.label }),
      description,
      issuetype: { id: workType.id },
      project: { key: projectKey },
      labels: ['jiratack', 'jiratack-qa', `jiratack-qa-${item.tool}`],
      reporter: { accountId: request.accountId },
    };
    if (!parentless) {
      if (epicLink) fields[epicLink] = epic.key;
      // Team-managed projects link a Task to its Epic with `parent`.
      else fields.parent = { key: epic.key };
    }
    // The assignee is inherited from the container, never chosen per ticket.
    if (container.assigneeId) fields.assignee = { accountId: container.assigneeId };

    // A create's worst case is four: the issue, a second POST without the
    // reporter when Jira refuses that user, and the property write with its one
    // retry. Reserve it, so the ceiling cannot be overshot by a retry.
    if (!reserve(4)) { budgetRecord(item, i); return; }
    const created = await createQaIssue(fields);
    if (!created.ok) {
      failedRecord(item, i, {
        tool: item.tool, label: item.label, status: created.status, detail: created.detail,
      });
      return;
    }

    await writeTicket(canvasKey, request.pageUrl, {
      key: created.key,
      tool: item.tool,
      label: item.label,
      bodyHash: hashOf[i],
      roundId: container.roundId,
    });
    await writeMetadata(created.key, metadataFor({
      canvasName,
      canvasKey,
      pageUrl: request.pageUrl,
      position: offsetPosition(request.pinPosition, createOffset[i] || 0),
      qa: {
        role: 'work',
        tool: item.tool,
        canvasKey,
        pageUrl: request.pageUrl,
        cycleId,
        reviewer: request.accountId,
        raised: item.raised,
        accepted: item.accepted,
      },
    }));

    tasks[i] = {
      tool: item.tool,
      label: item.label,
      key: created.key,
      url: created.url,
      created: true,
      updated: false,
      emptied: false,
      skipped: false,
    };
  }

  // A simple pool: `QA_RAISE_LIMITS.concurrency` workers pull the next index, so a slow
  // item cannot starve the queue and the panel's order is rebuilt afterwards.
  let cursor = 0;
  const workers = Array.from({ length: Math.min(QA_RAISE_LIMITS.concurrency, request.work.length) }, async () => {
    for (;;) {
      const i = cursor;
      cursor += 1;
      if (i >= request.work.length) return;
      const target = existing[i] && existing[i].key;
      await (target ? inLane(target, () => raiseItem(request.work[i], i)) : raiseItem(request.work[i], i));
    }
  });
  await Promise.all(workers);

  // Belt and braces: an unexpected path must not leave the response sparse.
  for (let i = 0; i < tasks.length; i += 1) {
    if (!tasks[i]) tasks[i] = skippedTask(request.work[i]);
  }

  console.log('[JiraTack] qaRaise:', {
    items: request.work.length,
    calls,
    budget: QA_RAISE_LIMITS.callBudget,
    budgetHit,
    concurrency: QA_RAISE_LIMITS.concurrency,
    failed: failed.length,
    ms: Date.now() - startedAt,
  });

  // --- rewrite the epic index (there is none in project mode) -----------------
  // The description is a projection of the KVS work-item rows. Concurrent
  // raises rewrite it under a lock and re-read inside it, so the last writer
  // always writes the complete list rather than its own partial view (D105).
  if (epic) {
    let outcome = null;
    try {
      // Held across a Jira read/write, so the lease is the 30 s one (D106).
      outcome = await withLock(`qaEpicIndex:${epic.key}`, async () => {
        // A failed read must not be projected as an empty index: defer instead.
        const all = await listCanvasTickets(canvasKey, { strict: true });
        const epicBody = qaEpicBody({
          canvasName,
          pageUrl: request.pageUrl,
          cycleAt: request.cycleAt,
          reviewerName: request.reviewerName,
          groups: groupByPage(all),
        });
        return updateQaIssue(epic.key, { description: epicBody });
      }, { ttlSeconds: 30 });
    } catch (e) {
      outcome = null;
    }
    if (!outcome || !outcome.locked || !outcome.value || outcome.value.ok === false) {
      // The tickets exist and the rows are stored; the index is display only
      // and is rebuilt on the next raise.
      console.error('[JiraTack] epic index rewrite deferred:', epic.key);
    }
  }

  return {
    ok: true,
    data: {
      epic: epic ? { key: epic.key, url: epic.url || '', created: false } : null,
      container: {
        mode: container.mode,
        epicKey: container.epicKey,
        projectKey,
        roundId: container.roundId,
      },
      tasks,
      failed,
      degraded: parentless,
      cycleId,
      ...(budgetHit ? { warning: 'raise-capped' } : {}),
    },
  };
}

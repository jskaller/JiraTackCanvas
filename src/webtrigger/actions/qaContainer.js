import api, { route } from '@forge/api';
import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas, canAccessProject } from '../middleware/scope.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { writeMetadata } from '../../lib/metadata.js';
import { qaEpicBody, qaEpicSummary } from '../../lib/qaBodies.js';
import { isTicketKey, readContainer, writeContainer } from '../../lib/qaTickets.js';
import { createQaIssue, loadIssueTypes, projectIsAllowed } from './qaRaise.js';

/**
 * The container a canvas raises into: an epic, or a project.
 *
 * Choosing it is a deliberate act, not a side effect of raising. The old code
 * minted an epic inside the first raise, which made the target unknowable until
 * something had already been filed, and made "which project is this going to?"
 * a guess. Here the answer is stored on the canvas and read back with it.
 *
 * Binding a *different* container starts a new round. That does not touch any
 * ticket: work item records are scoped to the round, so they simply stop
 * matching and the panel asks where the next ticket goes.
 */

const MAX_EPICS = 20;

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

  const op = payload && payload.op === 'list' ? 'list' : 'bind';
  const mode = payload && payload.mode === 'project' ? 'project' : 'epic';
  const projectKey = payload && typeof payload.projectKey === 'string'
    ? payload.projectKey.trim().toUpperCase()
    : '';
  const epicKey = payload && typeof payload.epicKey === 'string' ? payload.epicKey.trim().toUpperCase() : '';
  const action = payload && payload.action === 'join' ? 'join' : 'create';

  if (op === 'bind' && !projectKey) {
    return { error: errorResult('BAD_REQUEST', 'projectKey is required.') };
  }
  if (op === 'bind' && mode === 'epic' && action === 'join' && !isTicketKey(epicKey)) {
    return { error: errorResult('BAD_REQUEST', 'epicKey must be a Jira issue key.') };
  }

  return {
    op,
    mode,
    action,
    projectKey,
    epicKey,
    canvasId,
    assigneeId: payload && typeof payload.assigneeId === 'string' && payload.assigneeId.trim()
      ? payload.assigneeId.trim()
      : null,
    assigneeName: payload && typeof payload.assigneeName === 'string' && payload.assigneeName.trim()
      ? payload.assigneeName.trim().slice(0, 80)
      : null,
    reviewerName: String((payload && payload.reviewerName) || '').slice(0, 80),
  };
}

async function readEpicIssue(epicKey) {
  const res = await api.asApp().requestJira(
    route`/rest/api/3/issue/${epicKey}?fields=summary,project,issuetype,assignee`,
  );
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch (e) {
    return null;
  }
}

function isEpicType(type) {
  if (!type) return false;
  if (Number(type.hierarchyLevel) === 1) return true;
  return /^epic$/i.test(String(type.name || ''));
}

/** Epics in a project, so joining one is a choice rather than a key to recall. */
async function listEpics(projectKey) {
  const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      // Completed epics are not a place to file new work, so they are not
      // offered at all.
      jql: `project = "${projectKey.replace(/"/g, '')}" AND issuetype = Epic AND statusCategory != Done ORDER BY created DESC`,
      fields: ['summary', 'status', 'assignee'],
      maxResults: MAX_EPICS,
    }),
  });
  if (!res.ok) return null;
  try {
    const data = await res.json();
    const issues = (data && data.issues) || [];
    return issues.map((issue) => ({
      key: issue.key,
      summary: String((issue.fields && issue.fields.summary) || '').slice(0, 160),
      status: String((issue.fields && issue.fields.status && issue.fields.status.name) || '').slice(0, 40),
      assigneeId: (issue.fields && issue.fields.assignee && issue.fields.assignee.accountId) || null,
      statusCategory: (issue.fields
        && issue.fields.status
        && issue.fields.status.statusCategory
        && (issue.fields.status.statusCategory.name || issue.fields.status.statusCategory.key))
        || '',
    }));
  } catch (e) {
    return null;
  }
}

async function bindEpic(request, canvasKey, canvasName) {
  const allowed = await projectIsAllowed(request.projectKey, request.claims);
  if (!allowed) {
    return errorResult('INSUFFICIENT_SCOPE', 'You cannot create tickets in that project.');
  }

  const types = await loadIssueTypes(request.projectKey);
  if (!types.ok) {
    return errorResult('NOT_FOUND', 'The project could not be read for issue types.');
  }

  if (request.action === 'join') {
    const issue = await readEpicIssue(request.epicKey);
    if (!issue) return errorResult('NOT_FOUND', 'That epic could not be read.');
    if (!isEpicType(issue.fields && issue.fields.issuetype)) {
      return errorResult('VALIDATION_ERROR', `${request.epicKey} is not an epic.`);
    }
    const epicProject = (issue.fields && issue.fields.project && issue.fields.project.key) || '';
    if (epicProject && epicProject.toUpperCase() !== request.projectKey) {
      return errorResult(
        'VALIDATION_ERROR',
        `${request.epicKey} is in ${epicProject}, not ${request.projectKey}.`,
      );
    }

    const epicAssignee = (issue.fields && issue.fields.assignee) || null;
    const assigneeId = request.assigneeId || (epicAssignee && epicAssignee.accountId) || null;
    const assigneeName = request.assigneeName
      || (assigneeId && epicAssignee && epicAssignee.accountId === assigneeId
        ? epicAssignee.displayName || null
        : null);

    const written = await writeContainer(canvasKey, {
      mode: 'epic',
      epicKey: request.epicKey,
      projectKey: request.projectKey,
      assigneeId,
      assigneeName,
      url: '',
      startedBy: request.accountId,
    });
    if (!written) return errorResult('INTERNAL', 'The container could not be stored.');
    return { ok: true, data: { container: await readContainer(canvasKey), joined: true } };
  }

  if (!types.epic) {
    return errorResult(
      'VALIDATION_ERROR',
      'That project has no epic type. Choose the project on its own, and JiraTack will file standalone tasks.',
    );
  }

  const created = await createQaIssue({
    summary: qaEpicSummary({ canvasName }),
    description: qaEpicBody({ canvasName, pageUrl: '' }),
    issuetype: { id: types.epic.id },
    project: { key: request.projectKey },
    labels: ['jiratack', 'jiratack-qa', 'jiratack-qa-epic'],
    reporter: { accountId: request.accountId },
    ...(request.assigneeId ? { assignee: { accountId: request.assigneeId } } : {}),
  });
  if (!created.ok) {
    return errorResult('INTERNAL', 'The epic could not be created.', { detail: created.detail });
  }

  const written = await writeContainer(canvasKey, {
    mode: 'epic',
    epicKey: created.key,
    projectKey: request.projectKey,
    assigneeId: request.assigneeId,
    assigneeName: request.assigneeName,
    url: created.url || '',
    startedBy: request.accountId,
  });
  if (!written) {
    return errorResult('INTERNAL', 'The epic was created but its container could not be stored.', {
      key: created.key,
    });
  }

  await writeMetadata(created.key, {
    version: 1,
    pin: {
      canvas: canvasName,
      canvasId: canvasKey,
      url: '',
      position: '50,50',
      selector: null,
    },
    qa: {
      role: 'epic',
      canvasKey,
      pageUrl: '',
      roundId: `epic:${created.key}`,
      reviewer: request.accountId,
    },
  });

  return { ok: true, data: { container: await readContainer(canvasKey), created: true } };
}

export async function qaContainer(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');
  const canvasKey = canvas.key;

  if (request.op === 'list') {
    const projectKey = request.projectKey || (await readContainer(canvasKey) || {}).projectKey;
    if (!projectKey) return errorResult('BAD_REQUEST', 'projectKey is required.');
    if (!canAccessProject(claims.permittedProjects, projectKey)) {
      return errorResult('INSUFFICIENT_SCOPE', 'You cannot list epics in that project.');
    }
    const epics = await listEpics(projectKey);
    if (epics === null) return errorResult('INTERNAL', 'The epic list could not be read.');
    return { ok: true, data: { projectKey, epics } };
  }

  request.claims = claims;
  request.accountId = claims.sub;

  if (request.mode === 'project') {
    const allowed = await projectIsAllowed(request.projectKey, claims);
    if (!allowed) {
      return errorResult('INSUFFICIENT_SCOPE', 'You cannot create tickets in that project.');
    }
    const written = await writeContainer(canvasKey, {
      mode: 'project',
      projectKey: request.projectKey,
      assigneeId: request.assigneeId,
      assigneeName: request.assigneeName,
      startedBy: request.accountId,
    });
    if (!written) return errorResult('INTERNAL', 'The container could not be stored.');
    return { ok: true, data: { container: await readContainer(canvasKey) } };
  }

  return bindEpic(request, canvasKey, canvas.name);
}

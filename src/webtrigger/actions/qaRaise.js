import api, { route } from '@forge/api';
import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { writeMetadata } from '../../lib/metadata.js';
import { qaMasterBody, qaMasterSummary, qaSubtaskBody, qaSubtaskSummary } from '../../lib/qaBodies.js';

/**
 * Raise a QA group (tranche 2c): one master Task per canvas+page, one Sub-task
 * per tool with kept findings.
 *
 * The hierarchy is deliberate. One ticket per finding buries a Jira board in
 * noise, and one ticket for everything is a document rather than work. A page's
 * QA becomes a master plus a small, countable set of tool-shaped subtasks.
 *
 * The bodies are built server-side so the client cannot invent a shape and so
 * the same builders are unit-tested in one place.
 */

const MAX_TOOLS = 15;
const MAX_FINDINGS = 100;
const MAX_FIELD = 2000;
const TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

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

  const projectKey = typeof (payload && payload.projectKey) === 'string'
    ? payload.projectKey.trim().toUpperCase()
    : '';
  if (!projectKey) return { error: errorResult('BAD_REQUEST', 'projectKey is required.') };
  if (
    Array.isArray(claims.permittedProjects)
    && claims.permittedProjects.length > 0
    && !claims.permittedProjects.includes(projectKey)
  ) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'You cannot create tickets in that project.') };
  }

  const toolsIn = Array.isArray(payload && payload.tools) ? payload.tools : [];
  if (toolsIn.length > MAX_TOOLS) {
    return { error: errorResult('BAD_REQUEST', 'Too many tools in one QA group.') };
  }
  const tools = [];
  for (const tool of toolsIn) {
    if (!tool || typeof tool !== 'object') continue;
    if (!TOOL_RE.test(String(tool.id || ''))) {
      return { error: errorResult('BAD_REQUEST', 'Every tool needs a valid id.') };
    }
    const findings = (Array.isArray(tool.findings) ? tool.findings : [])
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
    tools.push({
      id: String(tool.id),
      name: String(tool.name || tool.id).slice(0, 80),
      status: ['raised', 'clean', 'not-run', 'failed'].includes(tool.status) ? tool.status : 'raised',
      raised: Math.max(0, Number(tool.raised) || findings.length),
      accepted: Math.max(0, Number(tool.accepted) || 0),
      findings,
    });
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
    accepted: Math.max(0, Number(payload && payload.accepted) || 0),
    canvasName: String((payload && payload.canvasName) || canvasId).slice(0, 120),
    tools,
  };
}

async function loadIssueTypes(projectKey) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
  if (!res.ok) return { ok: false, status: res.status };
  const data = await res.json();
  const list = (data && (data.issueTypes || data.values)) || [];
  const master = list.find((type) => !type.subtask && /^task$/i.test(String(type.name || '')))
    || list.find((type) => !type.subtask);
  const subtask = list.find((type) => type.subtask);
  return { ok: true, master, subtask };
}

async function createQaIssue(fields) {
  const post = (body) => api.asApp().requestJira(
    route`/rest/api/3/issue?overrideScreenSecurity=true&overrideEditableFlag=true`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: body }),
    },
  );

  let res = await post(fields);
  // A reporter who cannot be set must not lose the whole group.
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
    return { ok: false, status: res.status, detail: detail.slice(0, 600) };
  }
  const created = await res.json();
  if (!created || !created.key) return { ok: false, status: 500, detail: 'no key' };
  return { ok: true, key: created.key, url: created.self || null };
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

export async function qaRaiseGroup(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const types = await loadIssueTypes(request.projectKey);
  if (!types.ok) {
    return errorResult(
      types.status === 404 ? 'NOT_FOUND' : 'INTERNAL',
      'The project could not be read for issue types.',
    );
  }
  if (!types.master) {
    return errorResult('VALIDATION_ERROR', 'That project has no ticket type a QA task can be created with.');
  }

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }), { scan: true });
  const canvasKey = (canvas && canvas.key) || request.canvasId;
  const canvasName = (canvas && canvas.name) || request.canvasName;
  const cycleId = `qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const degraded = !types.subtask;

  const masterSummary = qaMasterSummary({ canvasName, pageUrl: request.pageUrl });
  const masterDescription = qaMasterBody({
    canvasName,
    pageUrl: request.pageUrl,
    cycleAt: request.cycleAt,
    reviewerName: request.reviewerName,
    tools: request.tools.map((tool) => ({
      id: tool.id,
      name: tool.name,
      status: tool.raised > 0 ? 'raised' : (tool.status === 'raised' ? 'clean' : tool.status),
      raised: tool.raised,
      accepted: tool.accepted,
    })),
  });

  const masterFields = {
    summary: masterSummary,
    description: masterDescription,
    issuetype: { id: types.master.id },
    project: { key: request.projectKey },
    labels: ['jiratack', 'jiratack-qa', 'jiratack-qa-master'],
    reporter: { accountId: request.accountId },
  };

  const master = await createQaIssue(masterFields);
  if (!master.ok) {
    return errorResult(
      master.status === 400 ? 'VALIDATION_ERROR' : 'INTERNAL',
      'Jira rejected the QA master task.',
      { raw: master.detail },
    );
  }

  const masterMetadata = await writeMetadata(master.key, metadataFor({
    canvasName,
    canvasKey,
    pageUrl: request.pageUrl,
    position: request.pinPosition,
    qa: {
      role: 'master',
      canvasKey,
      pageUrl: request.pageUrl,
      cycleId,
      reviewer: request.accountId,
      raised: request.tools.reduce((sum, tool) => sum + (tool.raised || 0), 0),
      accepted: request.accepted,
      degraded,
    },
  }));
  if (!masterMetadata.ok) {
    return errorResult('INTERNAL', 'The QA master task was created but its pin could not be stored.', {
      key: master.key,
    });
  }

  const subtasks = [];
  const failed = [];
  let index = 0;

  for (const tool of request.tools) {
    if (tool.raised <= 0) continue;
    index += 1;

    const fields = {
      summary: qaSubtaskSummary({ toolName: tool.name, count: tool.findings.length || tool.raised }),
      description: qaSubtaskBody({
        toolId: tool.id,
        toolName: tool.name,
        findings: tool.findings,
        pageUrl: request.pageUrl,
        cycleAt: request.cycleAt,
        reviewerName: request.reviewerName,
        accepted: tool.accepted,
      }),
      issuetype: { id: degraded ? types.master.id : types.subtask.id },
      project: { key: request.projectKey },
      labels: ['jiratack', 'jiratack-qa', `jiratack-qa-${tool.id}`],
      reporter: { accountId: request.accountId },
    };
    if (!degraded) fields.parent = { key: master.key };

    const created = await createQaIssue(fields);
    if (!created.ok) {
      failed.push({ tool: tool.id, status: created.status, detail: created.detail });
      continue;
    }

    const written = await writeMetadata(created.key, metadataFor({
      canvasName,
      canvasKey,
      pageUrl: request.pageUrl,
      position: offsetPosition(request.pinPosition, index),
      qa: {
        role: 'tool',
        tool: tool.id,
        canvasKey,
        pageUrl: request.pageUrl,
        cycleId,
        reviewer: request.accountId,
        raised: tool.raised,
        accepted: tool.accepted,
      },
    }));

    subtasks.push({
      tool: tool.id,
      key: created.key,
      url: created.url,
      metadata: written.ok,
    });
  }

  return {
    ok: true,
    data: {
      master: { key: master.key, url: master.url },
      subtasks,
      failed,
      degraded,
      cycleId,
    },
  };
}

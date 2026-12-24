import crypto from 'node:crypto';
import api, { route } from '@forge/api';
import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { normalizeUrl, MAX_URL_CHARS } from '../../shared/urlNormalize.js';
import { writeMetadata } from '../../lib/metadata.js';
import { qaEmptyBody, qaTaskBody, qaTaskSummary } from '../../lib/qaBodies.js';
import { withLock } from '../../lib/kvsLock.js';
import {
  compactFinding,
  listTickets,
  readContainer,
  readWorkItem,
  workItemStorageKey,
  writeTicket,
  writeWorkItem,
} from '../../lib/qaTickets.js';
import {
  createQaIssue,
  epicLinkField,
  loadIssueTypes,
  updateQaIssue,
} from './qaRaise.js';

/**
 * One click on one finding, written straight to the ticket.
 *
 * The work item's record holds the finding set, so a click is "add this" or
 * "remove that" — not "here is the set I can see right now". Two clicks then
 * commute instead of overwriting each other, and the ticket body is rendered
 * from the stored set rather than from whatever the panel happened to send.
 *
 * The record is keyed by (canvas, round, page, tool), so the question "does this
 * work item have a ticket?" is one read, and a stale tab cannot update a ticket
 * from a round that has been replaced.
 */

const TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function text(value, limit) {
  const raw = typeof value === 'string' ? value : value == null ? '' : String(value);
  return raw.length > limit ? `${raw.slice(0, limit - 1)}\u2026` : raw;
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
  if (pageUrl.length > MAX_URL_CHARS) {
    return { error: errorResult('VALIDATION_ERROR', `pageUrl must be ${MAX_URL_CHARS} characters or fewer.`) };
  }

  const tool = String((payload && payload.tool) || '');
  if (!TOOL_RE.test(tool)) return { error: errorResult('BAD_REQUEST', 'A valid tool id is required.') };

  const finding = compactFinding(payload && payload.finding);
  if (!finding) return { error: errorResult('BAD_REQUEST', 'A finding with a key is required.') };

  return {
    canvasId,
    roundId: typeof payload.roundId === 'string' && payload.roundId ? payload.roundId : null,
    pageUrl,
    tool,
    toolName: text(payload.toolName || payload.name || tool, 80),
    label: text(payload.label, 120),
    finding,
    skippedWords: (Array.isArray(payload.skippedWords) ? payload.skippedWords : [])
      .map((word) => text(word, 40).trim())
      .filter(Boolean)
      .slice(0, 20),
    onTicket: payload.onTicket !== false,
    reviewerName: text(payload.reviewerName, 80),
    cycleAt: typeof payload.cycleAt === 'string' && Number.isFinite(Date.parse(payload.cycleAt))
      ? payload.cycleAt
      : new Date().toISOString(),
  };
}

function bodyHashOf(findings, skippedWords = []) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({
      findings: findings.map((finding) => [finding.key, finding.placement || '']).sort(),
      skipped: (Array.isArray(skippedWords) ? skippedWords : []).slice().sort(),
    }))
    .digest('hex')
    .slice(0, 32);
}

/** Top of the page first, so the ticket reads in the order a reviewer scrolls. */
function inPageOrder(findings) {
  const position = (finding) => {
    const raw = finding && finding.evidence && (finding.evidence.percent || finding.evidence.placement);
    const match = String(raw || '').match(/\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : Number.POSITIVE_INFINITY;
  };
  return findings.slice().sort((left, right) => {
    const delta = position(left) - position(right);
    if (delta !== 0) return delta;
    return String(left.key).localeCompare(String(right.key));
  });
}

async function projectOfEpic(epicKey) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${epicKey}?fields=project`);
  if (!res.ok) return null;
  try {
    const data = await res.json();
    return (data && data.fields && data.fields.project && data.fields.project.key) || null;
  } catch (e) {
    return null;
  }
}

/**
 * A ticket already filed by this round for this work item.
 *
 * The authoritative record can be missing if its write failed after the ticket
 * was created. The page's ticket list is the second record, so a retry adopts
 * that ticket instead of filing a second one.
 */
async function existingRoundTicket(canvasKey, pageUrl, tool, roundId, label = '') {
  const tickets = await listTickets(canvasKey, pageUrl);
  const wantedLabel = typeof label === 'string' ? label : '';
  const match = tickets.find((ticket) => (
    ticket.tool === tool
    && ticket.roundId === roundId
    && (ticket.label || '') === wantedLabel
  ));
  return match ? match.key : null;
}

export async function qaToggleFinding(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');
  const canvasKey = canvas.key;
  const canvasName = canvas.name;

  const container = await readContainer(canvasKey);
  if (!container) {
    return errorResult('NO_CONTAINER', 'Choose a project or an epic before filing tickets.');
  }
  if (request.roundId && request.roundId !== container.roundId) {
    return errorResult('CONTAINER_MISMATCH', 'That ticket belongs to an earlier round on this canvas.', {
      roundId: container.roundId,
    });
  }

  const projectKey = container.projectKey || (container.epicKey ? await projectOfEpic(container.epicKey) : null);
  if (!projectKey) {
    return errorResult('NO_CONTAINER', 'The project for this round could not be resolved.');
  }

  // Serialise every click for this work item (S2-08): a read-modify-write
  // without a lock let two clicks read the same finding set and lose one, and
  // two first clicks could each file a ticket.
  const itemKey = workItemStorageKey(canvasKey, container.roundId, request.pageUrl, request.tool, request.label);
  if (!itemKey) return errorResult('BAD_REQUEST', 'The work item cannot be identified.');
  const outcome = await withLock(`qaToggleFinding:${itemKey}`, async () => {
  const work = await readWorkItem(canvasKey, container.roundId, request.pageUrl, request.tool, request.label);
  const findings = (work ? work.findings : []).filter((finding) => finding.key !== request.finding.key);
  if (request.onTicket) findings.push(request.finding);
  const ordered = inPageOrder(findings);

  // Nothing on the ticket and nothing was ever filed: there is nothing to do.
  if (ordered.length === 0 && (!work || !work.key)) {
    return { ok: true, data: { key: null, action: 'none', count: 0 } };
  }

  const description = ordered.length === 0
    ? qaEmptyBody({
      toolName: request.toolName,
      label: request.label,
      pageUrl: request.pageUrl,
      cycleAt: request.cycleAt,
      reviewerName: request.reviewerName,
      message: request.tool === 'spelling' ? 'No spelling suggestions at this time.' : undefined,
    })
    : qaTaskBody({
      toolId: request.tool,
      toolName: request.toolName,
      label: request.label,
      findings: ordered,
      pageUrl: request.pageUrl,
      cycleAt: request.cycleAt,
      reviewerName: request.reviewerName,
      skippedWords: request.skippedWords,
    });

  const bodyHash = bodyHashOf(ordered, request.skippedWords);
  const key = (work && work.key) || (await existingRoundTicket(canvasKey, request.pageUrl, request.tool, container.roundId, request.label));

  if (key) {
    if (work && work.key && work.bodyHash === bodyHash) {
      return { ok: true, data: { key, action: 'unchanged', count: ordered.length } };
    }
    const updated = await updateQaIssue(key, { description });
    if (!updated.ok) {
      return errorResult('INTERNAL', 'The ticket could not be updated.', { key, status: updated.status });
    }
    const stored = await writeWorkItem(canvasKey, container.roundId, request.pageUrl, request.tool, {
      key,
      label: request.label,
      findings: ordered,
      skippedWords: request.skippedWords,
      bodyHash,
    });
    const listed = await writeTicket(canvasKey, request.pageUrl, {
      key,
      tool: request.tool,
      label: request.label,
      bodyHash,
      roundId: container.roundId,
    });
    return {
      ok: true,
      data: {
        key,
        action: ordered.length === 0 ? 'emptied' : 'updated',
        count: ordered.length,
        warning: stored && listed ? null : 'The ticket was updated but its link could not be stored.',
      },
    };
  }

  const types = await loadIssueTypes(projectKey);
  if (!types.ok) {
    return errorResult('NOT_FOUND', 'The project could not be read for issue types.');
  }
  const workType = types.task || types.subtask;
  if (!workType) {
    return errorResult('VALIDATION_ERROR', 'That project has no ticket type a QA task can be created with.');
  }

  const fields = {
    summary: qaTaskSummary({ pageUrl: request.pageUrl, toolName: request.toolName, label: request.label }),
    description,
    issuetype: { id: workType.id },
    project: { key: projectKey },
    labels: ['jiratack', 'jiratack-qa', `jiratack-qa-${request.tool}`],
    reporter: { accountId: claims.sub },
  };
  if (container.assigneeId) fields.assignee = { accountId: container.assigneeId };

  if (container.mode === 'epic' && container.epicKey) {
    if (types.epic) {
      const linkField = await epicLinkField(projectKey, workType.id);
      if (linkField) fields[linkField] = container.epicKey;
      else fields.parent = { key: container.epicKey };
    }
    // No epic type: the project mode is the only shape that works, and the
    // container binding already refuses this combination.
  }

  const created = await createQaIssue(fields);
  if (!created.ok) {
    return errorResult('INTERNAL', 'The ticket could not be created.', {
      status: created.status,
      detail: created.detail,
    });
  }

  const stored = await writeWorkItem(canvasKey, container.roundId, request.pageUrl, request.tool, {
    key: created.key,
    label: request.label,
    findings: ordered,
    skippedWords: request.skippedWords,
    bodyHash,
  });
  const listed = await writeTicket(canvasKey, request.pageUrl, {
    key: created.key,
    tool: request.tool,
    label: request.label,
    bodyHash,
    roundId: container.roundId,
  });
  await writeMetadata(created.key, {
    version: 1,
    pin: {
      canvas: canvasName,
      canvasId: canvasKey,
      url: request.pageUrl,
      position: '50,50',
      selector: null,
    },
    qa: {
      role: 'work',
      tool: request.tool,
      canvasKey,
      pageUrl: request.pageUrl,
      roundId: container.roundId,
      reviewer: claims.sub,
      raised: ordered.length,
    },
  });

  return {
    ok: true,
    data: {
      key: created.key,
      action: 'created',
      count: ordered.length,
      warning: stored && listed ? null : 'The ticket was created but its link could not be stored.',
    },
  };
  }, { ttlSeconds: 30, timeoutMs: 5000 });
  if (!outcome.locked) {
    return errorResult('RATE_LIMITED', 'Another click for this ticket is in progress. Try again.');
  }
  return outcome.value;
}

import crypto from 'node:crypto';
import api, { route } from '@forge/api';
import { errorResult } from '../../lib/errors.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { writeMetadata } from '../../lib/metadata.js';
import { buildIssueDescription } from '../../lib/issueDescription.js';
import {
  qaEpicBody,
  qaEpicSummary,
  qaTaskBody,
} from '../../lib/qaBodies.js';
import {
  isTicketKey,
  listTickets,
  writeTicket,
} from '../../lib/qaTickets.js';
import {
  deleteDraft,
  deleteSubmitEpic,
  readSubmitEpic,
  readWizardTicket,
  writeSubmitEpic,
  writeWizardTicket,
} from '../../lib/qaWizard.js';
import { rateLimitedResult } from '../../lib/rateLimit.js';
import {
  createQaIssue,
  epicLinkField,
  projectIsAllowed,
  updateQaIssue,
} from './qaRaise.js';
import {
  epicSafety,
  readProjectIssueTypes,
  readTypeFields,
} from './qaCreateMeta.js';
import {
  sanitizeDescriptionText,
  sanitizeIsoOrNull,
  sanitizeSkippedWords,
  sanitizeStagedList,
  sanitizeTicketDefinition,
  validateCommon,
} from './qaWizardPayload.js';

/**
 * Submit the wizard's reviewed ticket (D125) — create it on first Send, or
 * update the same ticket when a submitted tool is reopened and changed.
 *
 * The server rebuilds the Jira field payload from createmeta rather than
 * trusting arbitrary field ids from the browser, validates every required
 * field (naming any field the wizard cannot set), creates a parent epic only
 * when that epic type needs nothing beyond summary/assignee, and writes the
 * work item record the page reads back on reload.
 */

function allowedOption(field, value) {
  const options = Array.isArray(field.allowedValues) ? field.allowedValues : [];
  let raw = value;
  if (raw && typeof raw === 'object') {
    raw = raw.id != null ? raw.id : (raw.value != null ? raw.value : raw.name);
  }
  const needle = String(raw == null ? '' : raw).trim();
  if (!needle) return null;
  return options.find((option) => option.id === needle
    || option.value === needle
    || option.name === needle) || null;
}

function optionPayload(option) {
  if (option.id) return { id: option.id };
  return { value: option.value || option.name };
}

function accountIdOf(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const id = value.accountId != null ? value.accountId : value.id;
    return id == null ? '' : String(id).trim();
  }
  return '';
}

function isEpicType(issue) {
  const type = issue && issue.fields && issue.fields.issuetype;
  if (!type) return false;
  return Number(type.hierarchyLevel) === 1 || /^epic$/i.test(String(type.name || ''));
}

async function readEpicIssue(epicKey) {
  let res;
  try {
    res = await api.asApp().requestJira(
      route`/rest/api/3/issue/${epicKey}?fields=project,issuetype,summary`,
    );
  } catch (e) {
    return null;
  }
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch (e) {
    return null;
  }
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isBlank(value) {
  if (value == null) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

/**
 * Build the Jira create field payload from the ticket definition and schema.
 * Returns `{ fields, errors }`; errors name every missing or unsupported field.
 */
export function buildWizardFields({ projectKey, issueTypeId, ticket, schemaFields, description, accountId, labels }) {
  const values = ticket.values && typeof ticket.values === 'object' ? { ...ticket.values } : {};
  const summary = cleanText(ticket.summary) || cleanText(values.summary);
  if (!summary) {
    values.summary = '';
  } else {
    values.summary = summary;
  }
  const fields = {
    summary,
    description,
    issuetype: { id: issueTypeId },
    project: { key: projectKey },
    labels: Array.isArray(labels) ? labels : ['jiratack'],
    reporter: { accountId },
  };
  const errors = [];
  const missing = [];

  schemaFields.forEach((field) => {
    if (!field || field.kind === 'auto' || field.kind === 'description') return;
    if (['project', 'issuetype', 'parent'].includes(field.id)) return;

    if (field.id === 'summary') {
      if (!summary) missing.push(field.name || 'Summary');
      return;
    }

    if (field.id === 'reporter') return;

    if (field.id === 'labels') {
      const raw = values.labels;
      const userLabels = Array.isArray(raw)
        ? raw
        : (typeof raw === 'string' ? raw.split(',') : []);
      const merged = fields.labels.slice();
      userLabels
        .map((label) => String(label || '').trim())
        .filter(Boolean)
        .slice(0, 20)
        .forEach((label) => {
          if (!merged.includes(label)) merged.push(label.slice(0, 357));
        });
      fields.labels = merged;
      return;
    }

    if (field.id === 'assignee') {
      const account = accountIdOf(values.assignee);
      if (account) fields.assignee = { accountId: account };
      else if (field.required) missing.push(field.name || 'Assignee');
      return;
    }

    if (field.id === 'priority') {
      if (isBlank(values.priority)) {
        if (field.required) missing.push(field.name || 'Priority');
        return;
      }
      const option = allowedOption(field, values.priority);
      if (!option) {
        errors.push(`${field.name || 'Priority'} has an unsupported value.`);
        return;
      }
      fields.priority = optionPayload(option);
      return;
    }

    const value = values[field.id];
    if (isBlank(value)) {
      if (field.required) missing.push(field.name || field.id);
      return;
    }

    if (field.kind === 'unsupported') {
      errors.push(`${field.name || field.id} is required by Jira, but JiraTack cannot set it.`);
      return;
    }
    if (field.kind === 'select') {
      const option = allowedOption(field, value);
      if (!option) {
        errors.push(`${field.name || field.id} has an unsupported value.`);
        return;
      }
      fields[field.id] = optionPayload(option);
      return;
    }
    if (field.kind === 'multiselect') {
      const list = Array.isArray(value) ? value : [value];
      const options = list.map((item) => allowedOption(field, item)).filter(Boolean);
      if (options.length !== list.length) {
        errors.push(`${field.name || field.id} has an unsupported value.`);
        return;
      }
      fields[field.id] = options.map(optionPayload);
      return;
    }
    if (field.kind === 'user') {
      const account = accountIdOf(value);
      if (!account) {
        errors.push(`${field.name || field.id} needs a person.`);
        return;
      }
      fields[field.id] = { accountId: account };
      return;
    }
    if (field.kind === 'date') {
      const text = String(value).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        errors.push(`${field.name || field.id} must be a date in YYYY-MM-DD form.`);
        return;
      }
      fields[field.id] = text;
      return;
    }
    if (field.kind === 'number') {
      const number = Number(value);
      if (!Number.isFinite(number)) {
        errors.push(`${field.name || field.id} must be a number.`);
        return;
      }
      fields[field.id] = number;
      return;
    }
    if (field.kind === 'text') {
      fields[field.id] = String(value).slice(0, 4000);
      return;
    }
    if (field.kind === 'labels') {
      const raw = Array.isArray(value) ? value : String(value).split(',');
      fields[field.id] = raw.map((item) => String(item || '').trim()).filter(Boolean).slice(50);
      return;
    }
    if (field.required) {
      errors.push(`${field.name || field.id} is required by Jira, but JiraTack cannot set it.`);
    }
  });

  if (missing.length > 0) {
    errors.unshift(`Fill in the required ${missing.length === 1 ? 'field' : 'fields'}: ${missing.join(', ')}.`);
  }
  return { fields, errors };
}

function bodyHashOf({ summary, descriptionText, fields, findings }) {
  let payload = '';
  try {
    payload = JSON.stringify({
      summary,
      descriptionText,
      keys: findings.map((entry) => entry && entry.finding && entry.finding.key).sort(),
      fields,
    });
  } catch (e) {
    payload = String(Date.now());
  }
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

const MAX_SUBMIT_GROUPS = 30;

function groupStaged(tool, staged, fallbackLabel) {
  if (tool !== 'copy-diff') {
    return [{ label: fallbackLabel || '', findings: staged.map((entry) => entry.finding), entries: staged }];
  }
  const map = new Map();
  staged.forEach((entry) => {
    const label = entry.label || '';
    if (!map.has(label)) map.set(label, []);
    map.get(label).push(entry);
  });
  if (map.size === 0) map.set('', []);
  return Array.from(map.entries()).map(([label, entries]) => ({
    label,
    findings: entries.map((entry) => entry.finding),
    entries,
  }));
}

export async function qaSubmit(payload, claims) {
  const request = validateCommon(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');
  const canvasKey = canvas.key;

  const ticket = sanitizeTicketDefinition(payload && payload.ticket);
  if (!ticket) return errorResult('VALIDATION_ERROR', 'The ticket definition is invalid.');
  if (!ticket.projectKey) return errorResult('VALIDATION_ERROR', 'Choose a project for this ticket.');
  if (!ticket.issueTypeId) return errorResult('VALIDATION_ERROR', 'Choose a ticket type for this ticket.');
  if (!ticket.summary) return errorResult('VALIDATION_ERROR', 'Summary is required.');

  const allowed = await projectIsAllowed(ticket.projectKey, claims);
  if (!allowed) return errorResult('INSUFFICIENT_SCOPE', 'You cannot create tickets in that project.');

  const staged = sanitizeStagedList(payload && payload.staged);
  // Copy-diff files one ticket per comparison label; the rest file one ticket.
  // Bound the whole submit before any Jira write (S2-09), matching qaRaise's
  // 30-work-item ceiling so a single Send cannot fan out to 100 tickets.
  const groups = groupStaged(request.tool, staged, request.label);
  if (groups.length > MAX_SUBMIT_GROUPS) {
    return errorResult(
      'VALIDATION_ERROR',
      `A single QA submission can create at most ${MAX_SUBMIT_GROUPS} ticket groups. Split the comparisons into smaller scans.`,
    );
  }
  const skippedWords = sanitizeSkippedWords(payload && payload.skippedWords);
  const descriptionIn = payload && payload.description && typeof payload.description === 'object'
    ? payload.description
    : {};
  const descriptionEdited = descriptionIn.edited === true;
  const descriptionText = sanitizeDescriptionText(descriptionIn.text);
  const cycleAt = sanitizeIsoOrNull(payload && payload.cycleAt) || new Date().toISOString();
  const scanAt = sanitizeIsoOrNull(payload && payload.scanAt);
  const toolName = request.toolName || request.tool;
  const existingTicketKey = payload && isTicketKey(payload.ticketKey) ? payload.ticketKey : null;
  const accepted = Math.max(0, Math.min(100, Math.floor(Number(payload && payload.accepted) || 0)));

  const typeFields = await readTypeFields(ticket.projectKey, ticket.issueTypeId);
  if (!typeFields.ok) {
    if (typeFields.status === 404) {
      return errorResult('NOT_FOUND', 'That ticket type could not be read for this project.');
    }
    return errorResult('INTERNAL', `Ticket field lookup failed with HTTP ${typeFields.status || 'error'}.`);
  }
  const schemaFields = typeFields.fields;

  // The reviewed description differs per copy-diff comparison; build the
  // field payload once for validation, then set the per-ticket description.
  const firstDescription = descriptionEdited
    ? buildIssueDescription({ bodyText: descriptionText, pageUrl: request.pageUrl })
    : qaTaskBody({
      toolId: request.tool,
      toolName,
      label: request.label,
      findings: staged.map((entry) => entry.finding),
      pageUrl: request.pageUrl,
      cycleAt,
      reviewerName: request.reviewerName,
      accepted,
      skippedWords,
    });

  const baseLabels = ['jiratack', 'jiratack-qa', `jiratack-qa-${request.tool}`];
  const built = buildWizardFields({
    projectKey: ticket.projectKey,
    issueTypeId: ticket.issueTypeId,
    ticket,
    schemaFields,
    description: firstDescription,
    accountId: request.accountId,
    labels: baseLabels,
  });
  const unsupported = schemaFields
    .filter((field) => field && field.required && field.kind === 'unsupported')
    .map((field) => field.name || field.id);
  if (unsupported.length > 0) {
    return errorResult(
      'VALIDATION_ERROR',
      `Jira requires ${unsupported.join(', ')} for this ticket type, and JiraTack cannot set ${unsupported.length === 1 ? 'it' : 'them'} yet. Create the ticket in Jira, or choose another ticket type.`,
      { fields: schemaFields.filter((field) => field.required && field.kind === 'unsupported').map((field) => ({ id: field.id, name: field.name, reason: 'unsupported' })) },
    );
  }
  if (built.errors.length > 0) {
    return errorResult('VALIDATION_ERROR', built.errors[0], { errors: built.errors });
  }

  // Parent epic: none, existing, or create when the epic type is safe.
  let parentKey = null;
  let parentCreated = false;
  let storedTicket = ticket;
  if (ticket.parent.mode === 'existing') {
    if (!ticket.parent.epicKey || !isTicketKey(ticket.parent.epicKey)) {
      return errorResult('VALIDATION_ERROR', 'Choose an existing epic, or set Parent epic to None.');
    }
    const issue = await readEpicIssue(ticket.parent.epicKey);
    if (!issue) return errorResult('NOT_FOUND', 'That epic could not be read.');
    if (!isEpicType(issue)) return errorResult('VALIDATION_ERROR', `${ticket.parent.epicKey} is not an epic.`);
    const epicProject = String((issue.fields && issue.fields.project && issue.fields.project.key) || '').toUpperCase();
    if (epicProject && epicProject !== ticket.projectKey) {
      return errorResult('VALIDATION_ERROR', `${ticket.parent.epicKey} is in ${epicProject}, not ${ticket.projectKey}.`);
    }
    parentKey = ticket.parent.epicKey;
  } else if (ticket.parent.mode === 'create') {
    // Retry safety (S2-02): a previously created epic for this canvas/page/tool
    // is reused when it still exists in the same project, so a failed task loop
    // followed by a resubmit cannot duplicate the epic.
    const recorded = await readSubmitEpic(canvasKey, request.pageUrl, request.tool);
    if (recorded && recorded.projectKey === ticket.projectKey) {
      const previous = await readEpicIssue(recorded.key);
      const previousProject = String((previous && previous.fields && previous.fields.project && previous.fields.project.key) || '').toUpperCase();
      if (previous && isEpicType(previous) && (!previousProject || previousProject === ticket.projectKey)) {
        parentKey = recorded.key;
        parentCreated = true;
      }
    }
  }
  if (!parentKey && ticket.parent.mode === 'create') {
    const types = await readProjectIssueTypes(ticket.projectKey);
    if (!types.ok) return errorResult('INTERNAL', 'The project ticket types could not be read.');
    const epicType = types.issueTypes.find((type) => type.isEpic);
    if (!epicType) {
      return errorResult('VALIDATION_ERROR', 'This project has no epic type. Set Parent epic to None, or choose another project.');
    }
    const epicFields = await readTypeFields(ticket.projectKey, epicType.id);
    if (!epicFields.ok) return errorResult('INTERNAL', 'The epic ticket type could not be read.');
    const safety = epicSafety(epicFields.fields);
    if (!safety.safe) {
      const names = safety.blockedFields || [];
      return errorResult(
        'VALIDATION_ERROR',
        names.length > 0
          ? `This project's epic type requires ${names.join(', ')}. Create the epic in Jira first, then choose it here.`
          : 'This project\'s epic type needs fields JiraTack cannot set. Create the epic in Jira first, then choose it here.',
      );
    }
    const epicAssigneeRequired = epicFields.fields.some((field) => field.required && field.kind === 'user' && field.id === 'assignee');
    const ticketAssignee = accountIdOf(ticket.values && ticket.values.assignee);
    if (epicAssigneeRequired && !ticketAssignee) {
      return errorResult('VALIDATION_ERROR', 'Select an assignee first; this project\'s epic type requires one.');
    }
    const epicSummary = ticket.parent.newEpicSummary || qaEpicSummary({ canvasName: canvas.name });
    const epicCreated = await createQaIssue({
      summary: epicSummary,
      description: qaEpicBody({
        canvasName: canvas.name,
        pageUrl: request.pageUrl,
        cycleAt,
        reviewerName: request.reviewerName,
      }),
      issuetype: { id: epicType.id },
      project: { key: ticket.projectKey },
      labels: ['jiratack', 'jiratack-qa', 'jiratack-qa-epic'],
      reporter: { accountId: request.accountId },
      ...(ticketAssignee ? { assignee: { accountId: ticketAssignee } } : {}),
    });
    if (!epicCreated.ok) {
      if (Number(epicCreated.status) === 429) {
        return rateLimitedResult(epicCreated.status, () => epicCreated.retryAfter, 'parent epic create');
      }
      return errorResult('INTERNAL', 'The parent epic could not be created.', {
        status: epicCreated.status,
        detail: epicCreated.detail,
      });
    }
    parentKey = epicCreated.key;
    parentCreated = true;
    await writeMetadata(parentKey, {
      version: 1,
      pin: {
        canvas: canvas.name,
        canvasId: canvasKey,
        url: request.pageUrl,
        position: '50,50',
        selector: null,
      },
      qa: {
        role: 'epic',
        canvasKey,
        pageUrl: request.pageUrl,
        reviewer: request.accountId,
      },
    });
    await writeSubmitEpic(canvasKey, request.pageUrl, request.tool, {
      key: parentKey,
      projectKey: ticket.projectKey,
    });
  }

  if (parentKey) {
    const linkField = await epicLinkField(ticket.projectKey, ticket.issueTypeId);
    if (linkField) built.fields[linkField] = parentKey;
    else built.fields.parent = { key: parentKey };
  }

  if (parentCreated) {
    storedTicket = {
      ...ticket,
      parent: { mode: 'existing', epicKey: parentKey, newEpicSummary: '' },
    };
  }

  const tickets = await listTickets(canvasKey, request.pageUrl);
  const results = [];
  let totalCount = 0;

  for (const group of groups) {
    const groupLabel = group.label || '';
    let existingKey = null;
    const record = await readWizardTicket(canvasKey, request.pageUrl, request.tool, groupLabel);
    if (record && isTicketKey(record.key)) {
      existingKey = record.key;
    } else if (existingTicketKey && groups.length === 1) {
      const hit = tickets.find((item) => item.key === existingTicketKey
        && item.tool === request.tool
        && (item.label || '') === groupLabel);
      if (hit) existingKey = hit.key;
    } else if (existingTicketKey && request.tool === 'copy-diff') {
      const hit = tickets.find((item) => item.key === existingTicketKey
        && item.tool === request.tool
        && (item.label || '') === groupLabel);
      if (hit) existingKey = hit.key;
    }

    const summary = groups.length > 1 && groupLabel && !ticket.summary.includes(groupLabel)
      ? `${ticket.summary.slice(0, 250 - groupLabel.length - 3)} \u2014 ${groupLabel}`
      : ticket.summary;
    const description = descriptionEdited
      ? buildIssueDescription({ bodyText: descriptionText, pageUrl: request.pageUrl })
      : qaTaskBody({
        toolId: request.tool,
        toolName,
        label: groupLabel || request.label,
        findings: group.findings,
        pageUrl: request.pageUrl,
        cycleAt,
        reviewerName: request.reviewerName,
        accepted,
        skippedWords,
      });

    const fields = { ...built.fields, summary, description };
    const groupEntries = group.entries.map((entry) => ({
      label: groupLabel,
      finding: entry.finding,
    }));
    const bodyHash = bodyHashOf({
      summary,
      descriptionText: descriptionEdited ? descriptionText : '',
      fields: ticket.values,
      findings: groupEntries,
    });

    if (existingKey) {
      const updateFields = { ...fields };
      delete updateFields.project;
      delete updateFields.issuetype;
      delete updateFields.reporter;
      const updated = await updateQaIssue(existingKey, updateFields);
      if (!updated.ok) {
        if (Number(updated.status) === 429) {
          return rateLimitedResult(updated.status, () => updated.retryAfter, 'ticket update');
        }
        return errorResult('INTERNAL', 'The ticket could not be updated.', {
          status: updated.status,
          detail: updated.detail,
          key: existingKey,
        });
      }
      await writeTicket(canvasKey, request.pageUrl, {
        key: existingKey,
        tool: request.tool,
        label: groupLabel,
        bodyHash,
        roundId: null,
      });
      await writeWizardTicket(canvasKey, request.pageUrl, request.tool, groupLabel, {
        key: existingKey,
        ticket: storedTicket,
        staged: groupEntries,
        skippedWords,
        descriptionText: descriptionEdited ? descriptionText : (descriptionText || ''),
        descriptionEdited,
        scanAt,
        cycleAt,
        submittedAt: record && record.submittedAt ? record.submittedAt : null,
      });
      results.push({
        key: existingKey,
        label: groupLabel,
        url: '',
        created: false,
        updated: true,
      });
    } else {
      const created = await createQaIssue(fields);
      if (!created.ok) {
        if (Number(created.status) === 429) {
          return rateLimitedResult(created.status, () => created.retryAfter, 'ticket create');
        }
        return errorResult('INTERNAL', 'The ticket could not be created.', {
          status: created.status,
          detail: created.detail,
        });
      }
      await writeMetadata(created.key, {
        version: 1,
        pin: {
          canvas: canvas.name,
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
          reviewer: request.accountId,
          raised: groupEntries.length,
        },
      });
      await writeTicket(canvasKey, request.pageUrl, {
        key: created.key,
        tool: request.tool,
        label: groupLabel,
        bodyHash,
        roundId: null,
      });
      await writeWizardTicket(canvasKey, request.pageUrl, request.tool, groupLabel, {
        key: created.key,
        ticket: storedTicket,
        staged: groupEntries,
        skippedWords,
        descriptionText: descriptionEdited ? descriptionText : (descriptionText || ''),
        descriptionEdited,
        scanAt,
        cycleAt,
      });
      results.push({
        key: created.key,
        label: groupLabel,
        url: created.url || '',
        created: true,
        updated: false,
      });
    }
    totalCount += group.findings.length;
  }

  await deleteDraft(request.accountId, canvasKey, request.pageUrl, request.tool);
  // The epic record is retry state, not a permanent binding: once every group
  // has succeeded a fresh submit that asks to create an epic makes a new one.
  await deleteSubmitEpic(canvasKey, request.pageUrl, request.tool);

  return {
    ok: true,
    data: {
      key: results[0] ? results[0].key : null,
      tickets: results,
      created: results.some((item) => item.created),
      updated: results.some((item) => item.updated),
      count: totalCount,
      ticket: storedTicket,
    },
  };
}

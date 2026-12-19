import api, { route } from '@forge/api';
import { errorResult, internalError } from '../../lib/errors.js';
import { canAccessCanvas, canAccessProject } from '../middleware/scope.js';

/**
 * The create schema for the QA wizard's ticket form (D125).
 *
 * Selecting a project asks Jira for its issue types, and selecting a type asks
 * for that type's fields. The client caches the answers per session; the server
 * projects them down to the fields the wizard can actually render and names
 * any required field it cannot set, so Send can be blocked with an explanation
 * instead of failing at Jira with a raw create error.
 */

const COMMON_OPTIONAL = new Set(['summary', 'priority', 'assignee', 'labels', 'duedate']);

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

  const projectKey = typeof (payload && payload.projectKey) === 'string'
    ? payload.projectKey.trim().toUpperCase()
    : '';
  if (!projectKey) return { error: errorResult('BAD_REQUEST', 'projectKey is required.') };
  if (!canAccessProject(claims.permittedProjects, projectKey)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'You cannot read ticket fields for this project.') };
  }

  const issueTypeId = payload && payload.issueTypeId != null
    ? String(payload.issueTypeId).trim()
    : '';
  if (issueTypeId && !/^[A-Za-z0-9_.-]{1,80}$/.test(issueTypeId)) {
    return { error: errorResult('BAD_REQUEST', 'issueTypeId is invalid.') };
  }

  return { canvasId, projectKey, issueTypeId };
}

function allowedValuesOf(field) {
  const list = Array.isArray(field && field.allowedValues) ? field.allowedValues : [];
  return list
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const id = item.id != null
        ? String(item.id)
        : (item.accountId || item.key || (item.value != null ? String(item.value) : (item.name != null ? String(item.name) : '')));
      const value = item.value != null
        ? String(item.value)
        : (item.accountId || (item.name != null ? String(item.name) : id));
      const name = item.name != null
        ? String(item.name)
        : (item.displayName != null
          ? String(item.displayName)
          : (item.value != null ? String(item.value) : id));
      return {
        id: String(id).slice(0, 120),
        value: String(value).slice(0, 200),
        name: String(name).slice(0, 200),
      };
    })
    .filter((item) => item.id || item.value || item.name)
    .slice(0, 200);
}

function classifyField(field) {
  const id = String(field && field.fieldId || '');
  const schema = (field && field.schema) || {};
  const type = String(schema.type || '').toLowerCase();
  const items = typeof schema.items === 'string' ? schema.items.toLowerCase() : '';
  const system = String(schema.system || '').toLowerCase();
  const allowed = allowedValuesOf(field);

  if (id === 'summary') return 'text';
  if (id === 'description') return 'description';
  if (id === 'project' || id === 'issuetype' || id === 'parent') return 'auto';
  if (id === 'reporter' || system === 'reporter') return 'auto';
  if (id === 'priority' || system === 'priority') return allowed.length > 0 ? 'select' : 'unsupported';
  if (id === 'assignee' || system === 'assignee') return 'user';
  if (id === 'labels' || (type === 'array' && items === 'string' && id === 'labels')) return 'labels';
  if (id === 'duedate' || (type === 'date' && !items)) return 'date';
  if (type === 'option') return allowed.length > 0 ? 'select' : 'unsupported';
  if (type === 'array' && items === 'option') return allowed.length > 0 ? 'multiselect' : 'unsupported';
  if (type === 'array' && (items === 'component' || items === 'version')) {
    return allowed.length > 0 ? 'multiselect' : 'unsupported';
  }
  if (type === 'user') return 'user';
  if (type === 'string' || type === 'text' || type === 'url' || type === 'email') return 'text';
  if (type === 'number') return 'number';
  return 'unsupported';
}

function projectOneField(field) {
  const schema = (field && field.schema) || {};
  const id = String(field && (field.fieldId || field.id) || '');
  const kind = classifyField(field);
  return {
    id,
    name: String(field && (field.name || field.fieldId) || id).slice(0, 120),
    required: Boolean(field && field.required === true),
    kind,
    schemaType: String(schema.type || '').slice(0, 30),
    system: String(schema.system || '').slice(0, 30),
    allowedValues: allowedValuesOf(field),
    hasDefault: Boolean(field && field.hasDefaultValue === true),
  };
}

/** Raw createmeta fields reduced to the fields the wizard renders. */
export function projectFields(rawFields) {
  const list = Array.isArray(rawFields) ? rawFields.slice() : [];
  const ids = new Set(list.map((field) => String(field && (field.fieldId || field.id) || '')));
  if (!ids.has('summary')) {
    list.unshift({
      fieldId: 'summary',
      name: 'Summary',
      required: true,
      schema: { type: 'string', system: 'summary' },
    });
  }
  if (!ids.has('assignee')) {
    // Assignee is a standard optional control on every ticket even when the
    // project's create screen does not list it as a required field.
    list.push({
      fieldId: 'assignee',
      name: 'Assignee',
      required: false,
      schema: { type: 'user', system: 'assignee' },
    });
  }

  const out = [];
  const seen = new Set();
  list.forEach((field) => {
    const projected = projectOneField(field);
    if (!projected.id || seen.has(projected.id)) return;
    seen.add(projected.id);
    const keep = projected.required || COMMON_OPTIONAL.has(projected.id);
    if (!keep) return;
    if (projected.kind === 'auto' && !projected.required) return;
    if (projected.kind === 'unsupported' && !projected.required) return;
    out.push(projected);
  });

  // Summary is always the first field; priority/assignee lead the rest.
  const order = new Map([
    ['summary', 0],
    ['priority', 1],
    ['assignee', 2],
    ['labels', 3],
    ['duedate', 4],
  ]);
  out.sort((left, right) => {
    const leftRank = order.has(left.id) ? order.get(left.id) : 100;
    const rightRank = order.has(right.id) ? order.get(right.id) : 100;
    return leftRank - rightRank;
  });
  return out;
}

/**
 * Required epic fields beyond summary/assignee (plus description/reporter,
 * which the server fills itself). Anything else means JiraTack should tell the
 * reviewer to create the epic in Jira first rather than guessing values.
 */
export function epicSafety(fields) {
  const projected = Array.isArray(fields) ? fields : projectFields([]);
  const blocked = projected.filter((field) => {
    if (!field || field.required !== true) return false;
    if (['summary', 'assignee', 'reporter', 'project', 'issuetype'].includes(field.id)) return false;
    if (field.kind === 'description' || field.kind === 'user' || field.kind === 'auto') return false;
    return true;
  }).map((field) => field.name || field.id);
  return { safe: blocked.length === 0, blockedFields: blocked };
}

export async function readTypeRawFields(projectKey, issueTypeId) {
  let startAt = 0;
  const fields = [];
  for (let page = 0; page < 5; page += 1) {
    let res;
    try {
      res = await api.asApp().requestJira(
        route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes/${issueTypeId}?startAt=${startAt}`,
      );
    } catch (e) {
      return { ok: false, status: 0 };
    }
    if (!res.ok) return { ok: false, status: res.status };
    let data;
    try {
      data = await res.json();
    } catch (e) {
      return { ok: false, status: res.status };
    }
    if (data && Array.isArray(data.fields)) {
      data.fields.forEach((field) => {
        if (field && field.fieldId) fields.push({ ...field, fieldId: String(field.fieldId) });
      });
      const isLast = data.isLast !== undefined
        ? data.isLast
        : !data.total || (startAt + (data.maxResults || 0)) >= data.total;
      if (isLast || data.fields.length === 0) break;
      startAt += data.maxResults || data.fields.length;
    } else if (data && data.fields && typeof data.fields === 'object') {
      Object.keys(data.fields).forEach((fieldId) => {
        fields.push({ ...(data.fields[fieldId] || {}), fieldId });
      });
      break;
    } else {
      break;
    }
  }
  return { ok: true, fields };
}

export async function readTypeFields(projectKey, issueTypeId) {
  const raw = await readTypeRawFields(projectKey, issueTypeId);
  if (!raw.ok) return raw;
  return { ok: true, fields: projectFields(raw.fields), rawFields: raw.fields };
}

export async function readProjectIssueTypes(projectKey) {
  let res;
  try {
    res = await api.asApp().requestJira(
      route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`,
    );
  } catch (e) {
    return { ok: false, status: 0 };
  }
  if (!res.ok) return { ok: false, status: res.status };
  let data;
  try {
    data = await res.json();
  } catch (e) {
    return { ok: false, status: res.status };
  }
  const list = (data && (data.issueTypes || data.values)) || [];
  const issueTypes = list.map((type) => ({
    id: String(type.id),
    name: String(type.name || 'Issue'),
    subtask: Boolean(type.subtask),
    hierarchyLevel: Number(type.hierarchyLevel) || 0,
    isEpic: Number(type.hierarchyLevel) === 1 || /^epic$/i.test(String(type.name || '')),
  }));
  return { ok: true, issueTypes };
}

export async function qaCreateMeta(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  try {
    if (request.issueTypeId) {
      const fields = await readTypeFields(request.projectKey, request.issueTypeId);
      if (!fields.ok) {
        if (fields.status === 404) return errorResult('NOT_FOUND', 'That ticket type could not be read for this project.');
        return errorResult('INTERNAL', `Ticket field lookup failed with HTTP ${fields.status || 'error'}.`);
      }
      return {
        ok: true,
        data: {
          projectKey: request.projectKey,
          issueTypeId: request.issueTypeId,
          fields: fields.fields,
        },
      };
    }

    const types = await readProjectIssueTypes(request.projectKey);
    if (!types.ok) {
      if (types.status === 404) return errorResult('NOT_FOUND', 'Project not found. Check the key and try again.');
      return errorResult('INTERNAL', `Ticket type lookup failed with HTTP ${types.status || 'error'}.`);
    }
    const epicType = types.issueTypes.find((type) => type.isEpic) || null;
    let epic = null;
    if (epicType) {
      const epicFields = await readTypeFields(request.projectKey, epicType.id);
      if (epicFields.ok) {
        const safety = epicSafety(epicFields.fields);
        epic = {
          id: epicType.id,
          name: epicType.name,
          safe: safety.safe,
          blockedFields: safety.blockedFields,
        };
      } else {
        epic = { id: epicType.id, name: epicType.name, safe: false, blockedFields: [] };
      }
    }
    return {
      ok: true,
      data: {
        projectKey: request.projectKey,
        issueTypes: types.issueTypes,
        epicType: epic,
      },
    };
  } catch (e) {
    return internalError(e, 'qaCreateMeta');
  }
}

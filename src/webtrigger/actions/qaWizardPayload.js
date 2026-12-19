import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { normalizeUrl, MAX_URL_CHARS } from '../../shared/urlNormalize.js';
import { compactFinding, compactFindings, isTicketKey } from '../../lib/qaTickets.js';

const TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KEY_RE = /^[A-Za-z0-9_]{1,80}$/;
const MAX_DESCRIPTION = 20000;
const MAX_VALUE_JSON = 64 * 1024;

function text(value, limit) {
  const raw = typeof value === 'string' ? value : value == null ? '' : String(value);
  return raw.length > limit ? raw.slice(0, limit) : raw;
}

function cleanValue(value, depth = 0) {
  if (value == null) return null;
  if (typeof value === 'string') return value.slice(0, 3000);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (depth > 1) return [];
    return value.slice(0, 50).map((item) => cleanValue(item, depth + 1)).filter((item) => item !== null);
  }
  if (typeof value === 'object') {
    if (depth > 2) return null;
    const out = {};
    Object.keys(value).slice(0, 30).forEach((key) => {
      if (!/^[A-Za-z0-9_$-]{1,60}$/.test(key)) return;
      out[key] = cleanValue(value[key], depth + 1);
    });
    return out;
  }
  return null;
}

export function validateCommon(payload, claims, { needTool = true } = {}) {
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

  let tool = '';
  if (needTool) {
    tool = String((payload && payload.tool) || '');
    if (!TOOL_RE.test(tool)) return { error: errorResult('BAD_REQUEST', 'A valid tool id is required.') };
  }

  return {
    accountId: claims.sub,
    canvasId,
    pageUrl,
    tool,
    toolName: text(payload && (payload.toolName || payload.name) || tool, 80),
    label: text(payload && payload.label, 120).trim(),
    reviewerName: text(payload && payload.reviewerName, 80),
  };
}

export function sanitizeTicketDefinition(input) {
  if (!input || typeof input !== 'object') return null;
  const projectKey = text(input.projectKey, 40).trim().toUpperCase();
  const issueTypeId = text(input.issueTypeId, 80).trim();
  const issueTypeName = text(input.issueTypeName, 120).trim();
  const summary = text(input.summary, 250).trim();
  const parentIn = input.parent && typeof input.parent === 'object' ? input.parent : {};
  const mode = parentIn.mode === 'existing' || parentIn.mode === 'create' ? parentIn.mode : 'none';
  const epicKey = text(parentIn.epicKey, 40).trim().toUpperCase();
  const newEpicSummary = text(parentIn.newEpicSummary, 250).trim();

  const valuesIn = input.values && typeof input.values === 'object' ? input.values : {};
  const values = {};
  Object.keys(valuesIn).slice(0, 80).forEach((key) => {
    if (!KEY_RE.test(key)) return;
    values[key] = cleanValue(valuesIn[key]);
  });
  if (JSON.stringify(values).length > MAX_VALUE_JSON) return null;

  return {
    projectKey,
    issueTypeId,
    issueTypeName,
    summary,
    parent: {
      mode,
      epicKey: mode === 'existing' && isTicketKey(epicKey) ? epicKey : '',
      newEpicSummary: mode === 'create' ? newEpicSummary : '',
    },
    values,
  };
}

export function sanitizeStagedList(input) {
  const list = Array.isArray(input) ? input : [];
  return list.slice(0, 100).map((item) => {
    const candidate = item && typeof item === 'object' && item.finding && typeof item.finding === 'object'
      ? item
      : { label: '', finding: item };
    const finding = compactFinding(candidate.finding);
    if (!finding) return null;
    return {
      label: text(candidate.label, 120).trim(),
      finding,
    };
  }).filter(Boolean);
}

export function sanitizeSkippedWords(input) {
  return (Array.isArray(input) ? input : [])
    .map((word) => text(word, 40).trim())
    .filter(Boolean)
    .slice(0, 20);
}

export function sanitizeDescriptionText(value) {
  return typeof value === 'string' ? value.slice(0, MAX_DESCRIPTION) : '';
}

export function sanitizeIsoOrNull(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

export function compactStagedFindings(staged) {
  return compactFindings((Array.isArray(staged) ? staged : []).map((entry) => entry && entry.finding));
}

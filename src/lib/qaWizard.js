import crypto from 'node:crypto';
import { kvsDelete, kvsGet, kvsQueryAll, kvsSet } from './kvs.js';
import { normalizeUrl } from '../shared/urlNormalize.js';

/**
 * Server-side state for the QA scan wizard (D125).
 *
 * Two records, with different ownership:
 *
 *  - a **draft** belongs to the reviewer (account + canvas + page + tool):
 *    the ticket definition, staged findings, reviewed description and whether
 *    the scan has run. It survives closing the panel and returning, and is
 *    cleared when the ticket is submitted.
 *  - a **submitted ticket** belongs to the page (canvas + page + tool +
 *    label): the real ticket key and the definition/findings that produced it,
 *    so reopening a submitted tool loads the same fields back and updates the
 *    existing ticket instead of filing a second one.
 *
 * Keys are hashed rather than embedding account ids or URLs. The storage
 * shape is intentionally independent of the legacy container/round records:
 * the wizard is per tool and per page, not per canvas round.
 */

const RECORD_VERSION = 1;
const TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TICKET_KEY_RE = /^[A-Z][A-Z0-9_]{0,15}-\d{1,9}$/;
const MAX_LABEL = 120;
// An unfinished draft is abandoned state, not an audit record; expire it so
// per-page draft rows cannot grow unbounded (S2-10).
export const DRAFT_TTL_DAYS = 30;

function digest(value, length) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value)).digest('hex').slice(0, length);
}

function pagePart(pageUrl) {
  return digest(normalizeUrl(pageUrl) || String(pageUrl || ''), 16);
}

function cleanTool(tool) {
  const value = String(tool == null ? '' : tool);
  return TOOL_RE.test(value) ? value : '';
}

export function draftStorageKey(accountId, canvasKey, pageUrl, tool) {
  const id = cleanTool(tool);
  if (!id) return null;
  return `qaDraft:${digest(accountId, 12)}:${digest(canvasKey, 12)}:${pagePart(pageUrl)}:${id}`;
}

export function draftScopePrefix(accountId, canvasKey, pageUrl) {
  return `qaDraft:${digest(accountId, 12)}:${digest(canvasKey, 12)}:${pagePart(pageUrl)}:`;
}

export function wizardStorageKey(canvasKey, pageUrl, tool, label = '') {
  const id = cleanTool(tool);
  if (!id) return null;
  const workLabel = typeof label === 'string' ? label.trim().slice(0, MAX_LABEL) : '';
  const labelPart = workLabel ? digest(workLabel, 12) : 'base';
  return `qaWizard:${digest(canvasKey, 12)}:${pagePart(pageUrl)}:${id}:${labelPart}`;
}

export function wizardScopePrefix(canvasKey, pageUrl) {
  return `qaWizard:${digest(canvasKey, 12)}:${pagePart(pageUrl)}:`;
}

/**
 * The epic a wizard submit created for this canvas/page/tool (D125). Written
 * before the task loop so a mid-loop failure and retry reuse that epic instead
 * of creating another one (S2-02).
 */
export function submitEpicStorageKey(canvasKey, pageUrl, tool) {
  const id = cleanTool(tool);
  if (!id) return null;
  return `qaSubmitEpic:${digest(canvasKey, 12)}:${pagePart(pageUrl)}:${id}`;
}

export async function readSubmitEpic(canvasKey, pageUrl, tool) {
  const key = submitEpicStorageKey(canvasKey, pageUrl, tool);
  if (!key) return null;
  let stored;
  try {
    stored = await kvsGet(key);
  } catch (e) {
    console.error('[JiraTack] QA submit epic read failed:', e && e.message ? e.message : e);
    return null;
  }
  if (!stored || typeof stored !== 'object' || !TICKET_KEY_RE.test(String(stored.key || ''))) return null;
  return {
    key: String(stored.key),
    projectKey: typeof stored.projectKey === 'string' ? stored.projectKey.toUpperCase() : '',
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

export async function writeSubmitEpic(canvasKey, pageUrl, tool, record) {
  const key = submitEpicStorageKey(canvasKey, pageUrl, tool);
  if (!key || !record || !TICKET_KEY_RE.test(String(record.key || ''))) return null;
  const stored = {
    key: String(record.key),
    projectKey: typeof record.projectKey === 'string' ? record.projectKey.toUpperCase() : '',
    updatedAt: new Date().toISOString(),
  };
  try {
    await kvsSet(key, stored);
    return stored;
  } catch (e) {
    console.error('[JiraTack] QA submit epic write failed:', e && e.message ? e.message : e);
    return null;
  }
}

export async function deleteSubmitEpic(canvasKey, pageUrl, tool) {
  const key = submitEpicStorageKey(canvasKey, pageUrl, tool);
  if (!key) return false;
  try {
    await kvsDelete(key);
    return true;
  } catch (e) {
    console.error('[JiraTack] QA submit epic delete failed:', e && e.message ? e.message : e);
    return false;
  }
}

export async function readDraft(accountId, canvasKey, pageUrl, tool) {
  const key = draftStorageKey(accountId, canvasKey, pageUrl, tool);
  if (!key) return null;
  let stored;
  try {
    stored = await kvsGet(key);
  } catch (e) {
    console.error('[JiraTack] QA draft read failed:', e && e.message ? e.message : e);
    return null;
  }
  if (!stored || typeof stored !== 'object') return null;
  return {
    version: RECORD_VERSION,
    tool: cleanTool(tool),
    ticket: stored.ticket && typeof stored.ticket === 'object' ? stored.ticket : null,
    staged: Array.isArray(stored.staged) ? stored.staged : [],
    skippedWords: Array.isArray(stored.skippedWords) ? stored.skippedWords : [],
    descriptionText: typeof stored.descriptionText === 'string' ? stored.descriptionText : '',
    descriptionEdited: stored.descriptionEdited === true,
    scanAt: typeof stored.scanAt === 'string' ? stored.scanAt : null,
    cycleAt: typeof stored.cycleAt === 'string' ? stored.cycleAt : null,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

export async function writeDraft(accountId, canvasKey, pageUrl, tool, record) {
  const key = draftStorageKey(accountId, canvasKey, pageUrl, tool);
  if (!key) return null;
  const updatedAt = new Date().toISOString();
  const stored = {
    version: RECORD_VERSION,
    tool: cleanTool(tool),
    ticket: record && record.ticket ? record.ticket : null,
    staged: Array.isArray(record && record.staged) ? record.staged : [],
    skippedWords: Array.isArray(record && record.skippedWords) ? record.skippedWords : [],
    descriptionText: typeof (record && record.descriptionText) === 'string' ? record.descriptionText : '',
    descriptionEdited: Boolean(record && record.descriptionEdited),
    scanAt: typeof (record && record.scanAt) === 'string' ? record.scanAt : null,
    cycleAt: typeof (record && record.cycleAt) === 'string' ? record.cycleAt : null,
    updatedAt,
  };
  try {
    await kvsSet(key, stored, { ttl: { value: DRAFT_TTL_DAYS, unit: 'DAYS' } });
    return stored;
  } catch (e) {
    console.error('[JiraTack] QA draft write failed:', e && e.message ? e.message : e);
    return null;
  }
}

export async function deleteDraft(accountId, canvasKey, pageUrl, tool) {
  const key = draftStorageKey(accountId, canvasKey, pageUrl, tool);
  if (!key) return false;
  try {
    await kvsDelete(key);
    return true;
  } catch (e) {
    console.error('[JiraTack] QA draft delete failed:', e && e.message ? e.message : e);
    return false;
  }
}

export async function listDrafts(accountId, canvasKey, pageUrl) {
  let entries;
  try {
    entries = await kvsQueryAll(draftScopePrefix(accountId, canvasKey, pageUrl), { max: 60 });
  } catch (e) {
    console.error('[JiraTack] QA draft list failed:', e && e.message ? e.message : e);
    return [];
  }
  return entries
    .map((entry) => entry && entry.value)
    .filter((value) => value && typeof value === 'object' && cleanTool(value.tool))
    .map((value) => ({
      tool: value.tool,
      ticket: value.ticket && typeof value.ticket === 'object' ? value.ticket : null,
      staged: Array.isArray(value.staged) ? value.staged : [],
      skippedWords: Array.isArray(value.skippedWords) ? value.skippedWords : [],
      descriptionText: typeof value.descriptionText === 'string' ? value.descriptionText : '',
      descriptionEdited: value.descriptionEdited === true,
      scanAt: typeof value.scanAt === 'string' ? value.scanAt : null,
      cycleAt: typeof value.cycleAt === 'string' ? value.cycleAt : null,
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    }));
}

export async function readWizardTicket(canvasKey, pageUrl, tool, label = '') {
  const key = wizardStorageKey(canvasKey, pageUrl, tool, label);
  if (!key) return null;
  let stored;
  try {
    stored = await kvsGet(key);
  } catch (e) {
    console.error('[JiraTack] QA wizard ticket read failed:', e && e.message ? e.message : e);
    return null;
  }
  if (!stored || typeof stored !== 'object' || !stored.key) return null;
  return {
    version: RECORD_VERSION,
    key: stored.key,
    tool: cleanTool(stored.tool) || cleanTool(tool),
    label: typeof stored.label === 'string' ? stored.label : (typeof label === 'string' ? label : ''),
    ticket: stored.ticket && typeof stored.ticket === 'object' ? stored.ticket : null,
    staged: Array.isArray(stored.staged) ? stored.staged : [],
    skippedWords: Array.isArray(stored.skippedWords) ? stored.skippedWords : [],
    descriptionText: typeof stored.descriptionText === 'string' ? stored.descriptionText : '',
    descriptionEdited: stored.descriptionEdited === true,
    scanAt: typeof stored.scanAt === 'string' ? stored.scanAt : null,
    cycleAt: typeof stored.cycleAt === 'string' ? stored.cycleAt : null,
    submittedAt: typeof stored.submittedAt === 'string' ? stored.submittedAt : null,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

export async function writeWizardTicket(canvasKey, pageUrl, tool, label, record) {
  const key = wizardStorageKey(canvasKey, pageUrl, tool, label);
  if (!key || !record || !record.key) return null;
  const updatedAt = new Date().toISOString();
  const stored = {
    version: RECORD_VERSION,
    key: record.key,
    tool: cleanTool(tool),
    label: typeof label === 'string' ? label.trim().slice(0, MAX_LABEL) : '',
    ticket: record.ticket && typeof record.ticket === 'object' ? record.ticket : null,
    staged: Array.isArray(record.staged) ? record.staged : [],
    skippedWords: Array.isArray(record.skippedWords) ? record.skippedWords : [],
    descriptionText: typeof record.descriptionText === 'string' ? record.descriptionText : '',
    descriptionEdited: Boolean(record.descriptionEdited),
    scanAt: typeof record.scanAt === 'string' ? record.scanAt : null,
    cycleAt: typeof record.cycleAt === 'string' ? record.cycleAt : null,
    submittedAt: typeof record.submittedAt === 'string' && record.submittedAt
      ? record.submittedAt
      : updatedAt,
    updatedAt,
  };
  try {
    await kvsSet(key, stored);
    return stored;
  } catch (e) {
    console.error('[JiraTack] QA wizard ticket write failed:', e && e.message ? e.message : e);
    return null;
  }
}

export async function listWizardTickets(canvasKey, pageUrl) {
  let entries;
  try {
    entries = await kvsQueryAll(wizardScopePrefix(canvasKey, pageUrl), { max: 100 });
  } catch (e) {
    console.error('[JiraTack] QA wizard ticket list failed:', e && e.message ? e.message : e);
    return [];
  }
  return entries
    .map((entry) => entry && entry.value)
    .filter((value) => value && typeof value === 'object' && value.key && cleanTool(value.tool))
    .map((value) => ({
      tool: value.tool,
      label: typeof value.label === 'string' ? value.label : '',
      key: value.key,
      ticket: value.ticket && typeof value.ticket === 'object' ? value.ticket : null,
      staged: Array.isArray(value.staged) ? value.staged : [],
      skippedWords: Array.isArray(value.skippedWords) ? value.skippedWords : [],
      descriptionText: typeof value.descriptionText === 'string' ? value.descriptionText : '',
      descriptionEdited: value.descriptionEdited === true,
      scanAt: typeof value.scanAt === 'string' ? value.scanAt : null,
      cycleAt: typeof value.cycleAt === 'string' ? value.cycleAt : null,
      submittedAt: typeof value.submittedAt === 'string' ? value.submittedAt : null,
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    }));
}

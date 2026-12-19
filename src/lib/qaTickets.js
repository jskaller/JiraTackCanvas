import crypto from 'node:crypto';
import { kvsGet, kvsQueryAll, kvsSet } from './kvs.js';
import { normalizeUrl } from '../shared/urlNormalize.js';

/**
 * The link between a QA work item and the Jira ticket it was raised to.
 *
 * This is what makes a ticket updateable: the panel sends back the key it was
 * given last time, and the raise action updates that ticket instead of creating
 * another one. The link has to live on the server, because it must survive a
 * reload and be shared by every reviewer of the canvas.
 *
 * Keys are hashed rather than embedded: a canvas name and a URL should not sit
 * in a storage key where logs and debug output can read them. One record per
 * ticket rather than one per page, so two reviewers raising at the same time
 * cannot overwrite each other's map.
 */

const EPIC_PREFIX = 'qaEpic:';
const WORK_PREFIX = 'qaWork:';
const WORK_ITEM_PREFIX = 'qaWorkItem:';
const RECORD_VERSION = 2;

const TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_WORK_FINDINGS = 100;
const MAX_FINDING_TEXT = 300;
const MAX_EVIDENCE_JSON = 700;

/** Jira's key shape. Anything else is refused rather than used in a key. */
const TICKET_KEY_RE = /^[A-Z][A-Z0-9_]{0,15}-\d{1,9}$/;

function digest(value, length) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value)).digest('hex').slice(0, length);
}

export function isTicketKey(value) {
  return TICKET_KEY_RE.test(String(value == null ? '' : value).trim());
}

/** The numeric part of a key, used for "newest ticket first". */
export function keyNumber(ticketKey) {
  const match = String(ticketKey || '').match(/-(\d+)$/);
  return match ? Number(match[1]) : 0;
}

/**
 * Newest first. The selector after a reload should offer the ticket you made a
 * moment ago, not the oldest one in the project.
 */
export function sortTickets(tickets) {
  return (Array.isArray(tickets) ? tickets : []).slice().sort((left, right) => {
    const byNumber = keyNumber(right && right.key) - keyNumber(left && left.key);
    if (byNumber !== 0) return byNumber;
    const byTime = Date.parse((right && right.updatedAt) || 0) - Date.parse((left && left.updatedAt) || 0);
    if (Number.isFinite(byTime) && byTime !== 0) return byTime;
    return String((right && right.key) || '').localeCompare(String((left && left.key) || ''));
  });
}

export function epicStorageKey(canvasKey) {
  return `${EPIC_PREFIX}${digest(canvasKey, 12)}`;
}

/**
 * The round a canvas is raising into.
 *
 * A round is a container: an epic, or a project when the reviewer wants
 * parentless tasks. Its id is derived from the container rather than stored, so
 * it cannot drift from the thing it names, and changing the epic changes the
 * id — which is what makes a new round start with no associated work.
 */
export function roundIdFor({ mode, epicKey, projectKey } = {}) {
  if (mode === 'epic') {
    const key = String(epicKey == null ? '' : epicKey).trim();
    return isTicketKey(key) ? `epic:${key}` : null;
  }
  const project = String(projectKey == null ? '' : projectKey).trim().toUpperCase();
  return mode === 'project' && project ? `project:${project}` : null;
}

export function roundIsEpic(roundId) {
  return String(roundId == null ? '' : roundId).startsWith('epic:');
}

export function epicKeyOfRound(roundId) {
  return roundIsEpic(roundId) ? String(roundId).slice('epic:'.length) : null;
}

/**
 * The container this canvas raises into, or null when none was chosen.
 */
export async function readContainer(canvasKey) {
  let stored;
  try {
    stored = await kvsGet(epicStorageKey(canvasKey));
  } catch (e) {
    console.error('[JiraTack] QA container read failed:', e && e.message ? e.message : e);
    return null;
  }
  if (!stored || typeof stored !== 'object') return null;

  const mode = stored.mode === 'project' ? 'project' : 'epic';
  const epicKey = mode === 'epic' && isTicketKey(stored.epicKey) ? stored.epicKey : null;
  const projectKey = typeof stored.projectKey === 'string' && stored.projectKey
    ? stored.projectKey.toUpperCase()
    : null;
  if (mode === 'epic' && !epicKey) return null;
  if (mode === 'project' && !projectKey) return null;

  return {
    mode,
    epicKey,
    projectKey,
    assigneeId: typeof stored.assigneeId === 'string' && stored.assigneeId ? stored.assigneeId : null,
    assigneeName: typeof stored.assigneeName === 'string' && stored.assigneeName
      ? stored.assigneeName
      : null,
    url: typeof stored.url === 'string' ? stored.url : '',
    roundId: mode === 'epic' ? `epic:${epicKey}` : `project:${projectKey}`,
    startedAt: typeof stored.startedAt === 'string' ? stored.startedAt : null,
    startedBy: typeof stored.startedBy === 'string' ? stored.startedBy : null,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

/**
 * Bind the canvas to a container.
 *
 * Re-binding the same container preserves its start time (the round has not
 * changed). Binding a different one starts a new round without touching any
 * ticket: the association is derived from the round id, so old work item
 * records simply stop matching.
 */
export async function writeContainer(canvasKey, {
  mode,
  epicKey,
  projectKey,
  assigneeId,
  assigneeName,
  url,
  startedAt,
  startedBy,
} = {}) {
  const roundId = roundIdFor({ mode, epicKey, projectKey });
  if (!roundId) return false;
  const epic = roundIsEpic(roundId);

  let previous = null;
  try {
    previous = await readContainer(canvasKey);
  } catch (e) {
    previous = null;
  }
  const sameRound = Boolean(previous && previous.roundId === roundId);
  const project = typeof projectKey === 'string' && projectKey.trim()
    ? projectKey.trim().toUpperCase()
    : (sameRound ? previous.projectKey : null);

  const record = {
    version: RECORD_VERSION,
    mode: epic ? 'epic' : 'project',
    epicKey: epic ? epicKeyOfRound(roundId) : null,
    projectKey: project,
    assigneeId: typeof assigneeId === 'string' && assigneeId.trim() ? assigneeId.trim() : null,
    // Kept beside the id so the panel can say "assigned to Josh" without a
    // second lookup, and so a reviewer recognises the person they picked.
    assigneeName: typeof assigneeName === 'string' && assigneeName.trim()
      ? assigneeName.trim().slice(0, 80)
      : null,
    url: typeof url === 'string' ? url : '',
    roundId,
    startedAt: sameRound && previous.startedAt
      ? previous.startedAt
      : (typeof startedAt === 'string' && startedAt ? startedAt : new Date().toISOString()),
    startedBy: sameRound && previous.startedBy
      ? previous.startedBy
      : (typeof startedBy === 'string' && startedBy ? startedBy : null),
    updatedAt: new Date().toISOString(),
  };

  try {
    await kvsSet(epicStorageKey(canvasKey), record);
    return true;
  } catch (e) {
    console.error('[JiraTack] QA container write failed:', e && e.message ? e.message : e);
    return false;
  }
}

/** The epic of the current round, in the shape the older callers expected. */
export async function readEpic(canvasKey) {
  const container = await readContainer(canvasKey);
  if (!container || !container.epicKey) return null;
  return { key: container.epicKey, url: container.url, updatedAt: container.updatedAt };
}

export async function writeEpic(canvasKey, { key, url }) {
  const existing = await readContainer(canvasKey);
  return writeContainer(canvasKey, {
    mode: 'epic',
    epicKey: key,
    url,
    projectKey: existing && existing.epicKey === key ? existing.projectKey : null,
    assigneeId: existing && existing.epicKey === key ? existing.assigneeId : null,
  });
}

function pageScope(canvasKey, pageUrl) {
  return `${WORK_PREFIX}${digest(canvasKey, 12)}:${digest(normalizeUrl(pageUrl) || pageUrl, 16)}:`;
}

export function workStorageKey(canvasKey, pageUrl, ticketKey) {
  return `${pageScope(canvasKey, pageUrl)}${String(ticketKey || '').trim()}`;
}

function roundScope(canvasKey, roundId) {
  return `${WORK_ITEM_PREFIX}${digest(canvasKey, 12)}:${digest(roundId, 12)}:`;
}

/**
 * One work item's record: the identity that makes a ticket updateable.
 *
 * Keyed by (canvas, round, page, tool) rather than by ticket key, so asking
 * "does this work item have a ticket?" is one deterministic read. That is the
 * question the per-row action asks on every click.
 */
export function workItemStorageKey(canvasKey, roundId, pageUrl, tool, label = '') {
  const round = String(roundId == null ? '' : roundId).trim();
  const id = String(tool == null ? '' : tool).trim();
  if (!round || !TOOL_RE.test(id)) return null;
  const workLabel = typeof label === 'string' ? label.trim() : '';
  const labelPart = workLabel ? `:${digest(workLabel, 12)}` : '';
  return `${roundScope(canvasKey, round)}${digest(normalizeUrl(pageUrl) || pageUrl, 16)}:${id}${labelPart}`;
}

export async function readWorkItem(canvasKey, roundId, pageUrl, tool, label = '') {
  const storageKey = workItemStorageKey(canvasKey, roundId, pageUrl, tool, label);
  if (!storageKey) return null;
  let stored;
  try {
    stored = await kvsGet(storageKey);
  } catch (e) {
    console.error('[JiraTack] QA work item read failed:', e && e.message ? e.message : e);
    return null;
  }
  if (!stored || typeof stored !== 'object') return null;
  return {
    key: isTicketKey(stored.key) ? stored.key : null,
    roundId: typeof stored.roundId === 'string' ? stored.roundId : roundId,
    tool: String(tool || ''),
    label: typeof stored.label === 'string' ? stored.label : (typeof label === 'string' ? label : ''),
    pageUrl: normalizeUrl(pageUrl) || String(pageUrl || ''),
    status: stored.status === 'creating' ? 'creating' : 'ready',
    findings: compactFindings(stored.findings),
    skippedWords: Array.isArray(stored.skippedWords)
      ? stored.skippedWords.map((word) => String(word || '').slice(0, 40)).filter(Boolean).slice(0, 20)
      : [],
    bodyHash: typeof stored.bodyHash === 'string' ? stored.bodyHash : '',
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

export async function writeWorkItem(canvasKey, roundId, pageUrl, tool, {
  key,
  status,
  label,
  findings,
  skippedWords,
  bodyHash,
} = {}) {
  const workLabel = typeof label === 'string' ? label.trim().slice(0, 120) : '';
  const storageKey = workItemStorageKey(canvasKey, roundId, pageUrl, tool, workLabel);
  if (!storageKey) return false;
  const record = {
    version: RECORD_VERSION,
    roundId,
    key: isTicketKey(key) ? key : null,
    tool: String(tool || ''),
    label: workLabel,
    status: status === 'creating' ? 'creating' : 'ready',
    pageUrl: normalizeUrl(pageUrl) || String(pageUrl || ''),
    findings: compactFindings(findings),
    skippedWords: (Array.isArray(skippedWords) ? skippedWords : [])
      .map((word) => String(word || '').slice(0, 40))
      .filter(Boolean)
      .slice(0, 20),
    bodyHash: String(bodyHash || '').slice(0, 64),
    updatedAt: new Date().toISOString(),
  };
  try {
    await kvsSet(storageKey, record);
    return true;
  } catch (e) {
    console.error('[JiraTack] QA work item write failed:', e && e.message ? e.message : e);
    return false;
  }
}

/**
 * This page's work items for a round: one per tool, with the ticket key and
 * the finding keys currently on it. The panel needs the keys after a reload,
 * or every row would look unticketed and the first click would file a second
 * ticket.
 */
export async function listWorkItems(canvasKey, roundId, pageUrl) {
  const scope = `${roundScope(canvasKey, roundId)}${digest(normalizeUrl(pageUrl) || String(pageUrl || ''), 16)}:`;
  let entries;
  try {
    entries = await kvsQueryAll(scope, { max: 100 });
  } catch (e) {
    console.error('[JiraTack] QA work item list failed:', e && e.message ? e.message : e);
    return [];
  }
  return entries
    .map((entry) => (entry && entry.value) || null)
    .filter((value) => value && typeof value === 'object' && isTicketKey(value.key))
    .map((value) => ({
      tool: typeof value.tool === 'string' ? value.tool : '',
      label: typeof value.label === 'string' ? value.label : '',
      key: value.key,
      findings: compactFindings(value.findings).map((finding) => finding.key),
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    }));
}

function clean(value, limit = MAX_FINDING_TEXT) {
  if (value == null) return '';
  const text = typeof value === 'string' ? value : String(value);
  return text.length > limit ? `${text.slice(0, limit - 1)}\u2026` : text;
}

function compactEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  const out = {};
  [
    'context', 'sentence', 'actual', 'expected', 'word', 'placement', 'percent',
    'selector', 'label', 'help', 'wcag', 'impact', 'reason', 'fix', 'helpUrl',
    'comparison', 'status', 'url', 'anchor', 'redirect', 'filename', 'src',
    'property', 'scheme', 'section',
  ].forEach((name) => {
    const value = evidence[name];
    if (typeof value === 'string' && value) out[name] = clean(value, 300);
  });
  if (typeof evidence.bytes === 'number' && Number.isFinite(evidence.bytes) && evidence.bytes > 0) {
    out.bytes = evidence.bytes;
  }
  ['intrinsic', 'rendered'].forEach((name) => {
    const value = evidence[name];
    if (!value || typeof value !== 'object') return;
    const width = Number(value.width);
    const height = Number(value.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      out[name] = { width: Math.round(width), height: Math.round(height) };
    }
  });
  if (Array.isArray(evidence.suggestions)) {
    out.suggestions = evidence.suggestions.slice(0, 6).map((item) => clean(item, 40));
  }
  if (Array.isArray(evidence.segments)) {
    const merged = [];
    evidence.segments
      .filter((segment) => segment && typeof segment === 'object' && typeof segment.text === 'string')
      .slice(0, 240)
      .forEach((segment) => {
        const type = segment.type === 'removed' || segment.type === 'added' ? segment.type : 'same';
        const text = clean(segment.text, 300);
        if (!text) return;
        const last = merged[merged.length - 1];
        if (last && last.type === type) {
          last.text = clean(`${last.text} ${text}`, 300);
        } else {
          merged.push({ type, text });
        }
      });
    if (merged.length > 0) out.segments = merged;
  }
  if (evidence.lowConfidence === true) out.lowConfidence = true;
  if (Object.keys(out).length === 0) return null;
  const jsonLength = (value) => {
    try {
      return JSON.stringify(value).length;
    } catch (e) {
      return Infinity;
    }
  };
  if (jsonLength(out) > MAX_EVIDENCE_JSON) {
    // Segments are the longest part; the actual/expected sentences still
    // render the change without them.
    delete out.segments;
  }
  if (jsonLength(out) > MAX_EVIDENCE_JSON) {
    if (out.actual || out.expected) {
      const condensed = {};
      if (out.actual) condensed.actual = clean(out.actual, 220);
      if (out.expected) condensed.expected = clean(out.expected, 220);
      if (out.comparison) condensed.comparison = clean(out.comparison, 80);
      if (jsonLength(condensed) <= MAX_EVIDENCE_JSON) return condensed;
    }
    // Keep what a reader needs to find the text; drop the rest rather than
    // store a record too large to write.
    const context = out.context || out.sentence || '';
    return context ? { context } : null;
  }
  return out;
}

/** A finding reduced to what the ticket body renders, and capped. */
export function compactFinding(finding) {
  if (!finding || typeof finding !== 'object') return null;
  const key = clean(finding.key, 200).trim();
  if (!key) return null;
  return {
    key,
    rule: clean(finding.rule, 80),
    severity: clean(finding.severity, 20) || 'warning',
    message: clean(finding.message),
    target: clean(finding.target, 200),
    fix: clean(finding.fix),
    placement: clean(finding.placement, 40),
    evidence: compactEvidence(finding.evidence),
  };
}

export function compactFindings(list) {
  return (Array.isArray(list) ? list : [])
    .map(compactFinding)
    .filter(Boolean)
    .slice(0, MAX_WORK_FINDINGS);
}

/** The ticket a work item was raised to, or null when it has never been raised. */
export async function readTicket(canvasKey, pageUrl, ticketKey) {
  if (!isTicketKey(ticketKey)) return null;
  let stored;
  try {
    stored = await kvsGet(workStorageKey(canvasKey, pageUrl, ticketKey));
  } catch (e) {
    console.error('[JiraTack] QA work read failed:', e && e.message ? e.message : e);
    return null;
  }
  if (!stored || typeof stored !== 'object' || !isTicketKey(stored.key)) return null;
  return {
    key: stored.key,
    tool: typeof stored.tool === 'string' ? stored.tool : '',
    label: typeof stored.label === 'string' ? stored.label : '',
    bodyHash: typeof stored.bodyHash === 'string' ? stored.bodyHash : '',
    roundId: typeof stored.roundId === 'string' ? stored.roundId : null,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

export async function writeTicket(canvasKey, pageUrl, { key, tool, label, bodyHash, roundId }) {
  if (!isTicketKey(key)) return false;
  const record = {
    version: RECORD_VERSION,
    key,
    pageUrl: normalizeUrl(pageUrl) || String(pageUrl || ''),
    tool: String(tool || '').slice(0, 32),
    label: String(label || '').slice(0, 120),
    bodyHash: String(bodyHash || '').slice(0, 64),
    // Which round filed this ticket. Absent on records written before rounds
    // existed, which is how the panel tells "this round" from "earlier".
    roundId: typeof roundId === 'string' && roundId ? roundId : null,
    updatedAt: new Date().toISOString(),
  };
  try {
    await kvsSet(workStorageKey(canvasKey, pageUrl, key), record);
    return true;
  } catch (e) {
    console.error('[JiraTack] QA work write failed:', e && e.message ? e.message : e);
    return false;
  }
}

/** Every ticket this page has been raised to, newest key first. */
export async function listTickets(canvasKey, pageUrl) {
  let entries;
  try {
    entries = await kvsQueryAll(pageScope(canvasKey, pageUrl), { max: 500 });
  } catch (e) {
    console.error('[JiraTack] QA work list failed:', e && e.message ? e.message : e);
    return [];
  }
  return sortTickets(entries.map(ticketOf).filter(Boolean));
}

/** Every ticket on the canvas, for the epic's index body. */
export async function listCanvasTickets(canvasKey, { strict = false } = {}) {
  let entries;
  try {
    entries = await kvsQueryAll(`${WORK_PREFIX}${digest(canvasKey, 12)}:`, { max: 2000 });
  } catch (e) {
    console.error('[JiraTack] QA canvas work list failed:', e && e.message ? e.message : e);
    if (strict) throw e;
    return [];
  }
  return entries.map(ticketOf).filter(Boolean);
}

function ticketOf(entry) {
  const value = entry && entry.value;
  if (!value || !isTicketKey(value.key)) return null;
  return {
    key: value.key,
    url: typeof value.url === 'string' ? value.url : '',
    pageUrl: typeof value.pageUrl === 'string' ? value.pageUrl : '',
    tool: typeof value.tool === 'string' ? value.tool : '',
    label: typeof value.label === 'string' ? value.label : '',
    roundId: typeof value.roundId === 'string' ? value.roundId : null,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
  };
}

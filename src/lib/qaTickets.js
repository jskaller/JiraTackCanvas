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
const RECORD_VERSION = 1;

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

function pageScope(canvasKey, pageUrl) {
  return `${WORK_PREFIX}${digest(canvasKey, 12)}:${digest(normalizeUrl(pageUrl) || pageUrl, 16)}:`;
}

export function workStorageKey(canvasKey, pageUrl, ticketKey) {
  return `${pageScope(canvasKey, pageUrl)}${String(ticketKey || '').trim()}`;
}

export async function readEpic(canvasKey) {
  let stored;
  try {
    stored = await kvsGet(epicStorageKey(canvasKey));
  } catch (e) {
    console.error('[JiraTack] QA epic read failed:', e && e.message ? e.message : e);
    return null;
  }
  if (!stored || typeof stored !== 'object' || !isTicketKey(stored.key)) return null;
  return {
    key: stored.key,
    url: typeof stored.url === 'string' ? stored.url : '',
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

export async function writeEpic(canvasKey, { key, url }) {
  if (!isTicketKey(key)) return false;
  const record = {
    version: RECORD_VERSION,
    key,
    url: typeof url === 'string' ? url : '',
    updatedAt: new Date().toISOString(),
  };
  try {
    await kvsSet(epicStorageKey(canvasKey), record);
    return true;
  } catch (e) {
    console.error('[JiraTack] QA epic write failed:', e && e.message ? e.message : e);
    return false;
  }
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
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

export async function writeTicket(canvasKey, pageUrl, { key, tool, label, bodyHash }) {
  if (!isTicketKey(key)) return false;
  const record = {
    version: RECORD_VERSION,
    key,
    pageUrl: normalizeUrl(pageUrl) || String(pageUrl || ''),
    tool: String(tool || '').slice(0, 32),
    label: String(label || '').slice(0, 120),
    bodyHash: String(bodyHash || '').slice(0, 64),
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
export async function listCanvasTickets(canvasKey) {
  let entries;
  try {
    entries = await kvsQueryAll(`${WORK_PREFIX}${digest(canvasKey, 12)}:`, { max: 2000 });
  } catch (e) {
    console.error('[JiraTack] QA canvas work list failed:', e && e.message ? e.message : e);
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
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
  };
}

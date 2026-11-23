import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

/**
 * Phase 1 usage counters (revised data flow doc §3).
 *
 * Logs-only attribution: per-action KVS bytes and a static Jira-points
 * estimate on one console line. No KVS writes for the counters themselves,
 * so measuring never adds metered writes to the path being measured.
 * Identity is hashed; raw ids never reach the log.
 */

const store = new AsyncLocalStorage();

function current() {
  try {
    return store.getStore() || null;
  } catch (e) {
    return null;
  }
}

export function runWithUsage(fn) {
  return store.run(
    { kvsReadBytes: 0, kvsWriteBytes: 0, kvsReads: 0, kvsWrites: 0, kvsQueries: 0, installHash: '', canvasHash: '' },
    fn,
  );
}

export function setUsageContext({ claims, payload } = {}) {
  const s = current();
  if (!s) return;
  try {
    const install = (claims && (claims.installationId || claims.installation || claims.iss)) || '';
    const canvas = (payload && (payload.canvasId || payload.canvasName)) || (claims && claims.canvasName) || '';
    if (install) s.installHash = hashId(install);
    if (canvas) s.canvasHash = hashId(canvas);
  } catch (e) {
    // never break the request for attribution
  }
}

function add(field, n) {
  const s = current();
  if (!s) return;
  try {
    s[field] += Number(n) || 0;
  } catch (e) {
    // ignore
  }
}

export function recordKvsRead(bytes) {
  add('kvsReadBytes', bytes);
  add('kvsReads', 1);
}

export function recordKvsWrite(bytes) {
  add('kvsWriteBytes', bytes);
  add('kvsWrites', 1);
}

export function recordKvsQuery(count, bytes) {
  add('kvsQueries', count);
  add('kvsReads', count);
  add('kvsReadBytes', bytes);
}

export function usageSnapshot() {
  const s = current();
  if (!s) {
    return { kvsReadBytes: 0, kvsWriteBytes: 0, kvsReads: 0, kvsWrites: 0, kvsQueries: 0, installHash: '', canvasHash: '' };
  }
  return { ...s };
}

/** Billed-size estimate of one KVS value. Empty reads bill a 1KB minimum. */
export function valueBytes(value) {
  if (value === undefined || value === null) return 1024;
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    if (!raw) return 1024;
    return Buffer.byteLength(raw, 'utf8');
  } catch (e) {
    return 0;
  }
}

export function hashId(value) {
  const raw = String(value || '');
  if (!raw) return '';
  try {
    return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
  } catch (e) {
    return '';
  }
}

/**
 * Static Jira-points estimate per action. Writes are a flat 1 point each;
 * the read estimate for getPins assumes one full page (1 + 100 objects).
 * This is an estimate for attribution, not a meter reading — the repair and
 * read-model work will replace the getPins row with a measured count.
 */
export const JIRA_POINTS = {
  getPinsForCanvasAndUrl: 101,
  createIssue: 3,
  updateIssue: 1,
  updatePinPosition: 2,
  beginScreenshotUpload: 0,
  uploadScreenshotChunk: 0,
  qaRaise: 1,
  qaToggleFinding: 1,
  qaContainer: 1,
  attachmentLimits: 0,
  exchangeToken: 0,
  exchangeLoginCode: 0,
  exchangeGuestCode: 0,
};

export function jiraEstimate(action) {
  if (Object.prototype.hasOwnProperty.call(JIRA_POINTS, action)) return JIRA_POINTS[action];
  return 1;
}

export function logUsage({ action, ok, durationMs }) {
  try {
    const s = usageSnapshot();
    const parts = [
      '[JiraTack] usage',
      `action=${action}`,
      `ok=${ok ? '1' : '0'}`,
      `ms=${Math.round(Number(durationMs) || 0)}`,
      `kvsReadB=${s.kvsReadBytes}`,
      `kvsWriteB=${s.kvsWriteBytes}`,
      `kvsReads=${s.kvsReads}`,
      `kvsWrites=${s.kvsWrites}`,
      `kvsQueries=${s.kvsQueries}`,
      `jiraEst=${jiraEstimate(action)}`,
    ];
    if (s.installHash) parts.push(`install=${s.installHash}`);
    if (s.canvasHash) parts.push(`canvas=${s.canvasHash}`);
    console.log(parts.join(' '));
  } catch (e) {
    // logging must never fail the request
  }
}

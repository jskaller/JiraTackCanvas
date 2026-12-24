import api, { route } from '@forge/api';
import { errorResult, internalError } from '../../lib/errors.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { METADATA_PROPERTY_KEY, metadataFromIssue } from '../../lib/metadata.js';
import { readCanvasRecord } from '../../lib/canvasRegistry.js';
import { kvsGet, kvsSet } from '../../lib/kvs.js';

function escapeJql(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function fetchJiraBaseUrl() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/serverInfo`);
    if (res.ok) {
      const data = await res.json();
      return data && data.baseUrl ? data.baseUrl : null;
    }
  } catch (e) {
    return null;
  }
  return null;
}

const TOTAL_SCAN_CAP = 2000;
const EPIC_TRUNCATED_WARNING = 'Epic tickets may be incomplete: the ticket scan hit its cap.';

async function searchIssues(jql, fields) {
  const issues = [];
  let nextPageToken = null;
  let scanned = 0;
  let truncated = false;
  do {
    const body = {
      jql,
      fields,
      properties: [METADATA_PROPERTY_KEY],
      maxResults: 100,
    };
    if (nextPageToken) body.nextPageToken = nextPageToken;
    const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`JQL query failed with HTTP ${res.status}.`);
    }
    const data = await res.json();
    const batch = (data && data.issues) || [];
    issues.push(...batch);
    scanned += batch.length;
    nextPageToken = data && !data.isLast ? data.nextPageToken : null;
    truncated = scanned >= TOTAL_SCAN_CAP && Boolean(nextPageToken);
    if (!nextPageToken || batch.length === 0) break;
  } while (scanned < TOTAL_SCAN_CAP);
  return { issues, truncated };
}

// The totals scan is up to 20 Jira requests. The panel resolves on every render
// of an epic, so the result is cached per viewer for the same window the
// dashboard summary uses (D95, CONTRACTS 4.2) rather than paid for each time. It
// is per viewer because the scan runs as that user, and its permissions are part
// of the answer.
const TOTALS_CACHE_TTL_MINUTES = 10;
const TOTALS_CACHE_TTL_MS = TOTALS_CACHE_TTL_MINUTES * 60 * 1000;
const TOTALS_CACHE_PREFIX = 'epicCanvasTotals:';

function totalsCacheKey(context) {
  const accountId = context && (context.accountId || context.userId);
  return accountId ? `${TOTALS_CACHE_PREFIX}${accountId}` : null;
}

/**
 * Returns a cached totals result, or null when there is nothing usable. The age
 * is checked as well as the TTL: Forge removes expired keys asynchronously, so a
 * stale record can still be read after its nominal expiry (D108).
 *
 * A record that cannot be read whole is rejected rather than partially used.
 * Dropping an unusable entry would show the epic count as the canvas total for
 * the rest of the window with no warning, which is exactly the silent-wrong-
 * number this panel must not produce; rescanning is the cheaper mistake.
 */
function readCachedTotals(cached) {
  if (!cached || !Number.isFinite(cached.at)) return null;
  if (Date.now() - cached.at >= TOTALS_CACHE_TTL_MS) return null;

  const stored = cached.totals;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;

  const totals = new Map();
  for (const [canvasKey, count] of Object.entries(stored)) {
    if (!Number.isFinite(count) || count < 0) return null;
    totals.set(canvasKey, count);
  }
  return { ok: true, totals, truncated: cached.truncated === true };
}

/**
 * Counts tickets per canvas across the whole installation, so the panel can
 * show "N of TOTAL" rather than repeating the epic count. Runs as the viewer,
 * so Jira applies project permissions to the totals too.
 */
async function countCanvasTotals() {
  const totals = new Map();
  let nextPageToken = null;
  let scanned = 0;
  let truncated = false;

  try {
    do {
      const body = {
        jql: 'labels = "jiratack"',
        fields: ['key'],
        properties: [METADATA_PROPERTY_KEY],
        maxResults: 100,
      };
      if (nextPageToken) body.nextPageToken = nextPageToken;

      const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) return { ok: false, totals, truncated: false };

      const data = await res.json();
      const issues = (data && data.issues) || [];
      for (const issue of issues) {
        const metadata = metadataFromIssue(issue);
        if (!metadata || !metadata.pin.canvasId) continue;
        const canvasKey = metadata.pin.canvasId;
        totals.set(canvasKey, (totals.get(canvasKey) || 0) + 1);
      }

      scanned += issues.length;
      nextPageToken = data && !data.isLast ? data.nextPageToken : null;
      truncated = scanned >= TOTAL_SCAN_CAP && Boolean(nextPageToken);
      if (!nextPageToken || issues.length === 0) break;
    } while (scanned < TOTAL_SCAN_CAP);

    return { ok: true, totals, truncated };
  } catch (e) {
    return { ok: false, totals, truncated: false };
  }
}

/**
 * Cached totals for this viewer. A failed scan is not cached, so a transient Jira
 * error cannot pin "totals unavailable" for the cache window; a failed cache
 * read or write is not an error at all, because the cache only exists to avoid
 * repeating a scan this request is willing to run.
 */
async function loadCanvasTotals(context) {
  const cacheKey = totalsCacheKey(context);

  if (cacheKey) {
    try {
      const cached = readCachedTotals(await kvsGet(cacheKey));
      if (cached) return cached;
    } catch (e) {
      // Fall through to the live scan.
    }
  }

  const result = await countCanvasTotals();
  if (cacheKey && result.ok) {
    try {
      await kvsSet(cacheKey, {
        at: Date.now(),
        totals: Object.fromEntries(result.totals),
        truncated: result.truncated,
      }, { ttl: { value: TOTALS_CACHE_TTL_MINUTES, unit: 'MINUTES' } });
    } catch (e) {
      // The scan succeeded; a cache write failure must not fail the panel.
    }
  }
  return result;
}

export async function epicPanelData(context, payload) {
  const epicKey = payload && payload.epicKey;
  if (typeof epicKey !== 'string' || epicKey.length === 0) {
    return errorResult('BAD_REQUEST', 'epicKey is required.');
  }

  const escapedEpic = escapeJql(epicKey);

  const companyJql = `"Epic Link" = "${escapedEpic}"`;
  const teamJql = `parent = "${escapedEpic}"`;

  const issuesByKey = new Map();
  const warnings = [];
  let epicScanTruncated = false;

  try {
    const company = await searchIssues(companyJql, ['project']);
    if (company.truncated) epicScanTruncated = true;
    company.issues.forEach((issue) => issuesByKey.set(issue.key, issue));
  } catch (e) {
    // Raw error text stays in the log (D98): the client gets fixed copy.
    console.error('[JiraTack] Company-managed epic query failed:', e);
    warnings.push('Company-managed query failed.');
  }

  try {
    const team = await searchIssues(teamJql, ['project']);
    if (team.truncated) epicScanTruncated = true;
    team.issues.forEach((issue) => issuesByKey.set(issue.key, issue));
  } catch (e) {
    console.error('[JiraTack] Team-managed epic query failed:', e);
    warnings.push('Team-managed query failed.');
  }

  if (warnings.length === 2) {
    return internalError(new Error('Both epic queries failed.'), 'epicPanelData');
  }
  if (epicScanTruncated) warnings.push(EPIC_TRUNCATED_WARNING);

  const canvases = new Map();

  for (const issue of issuesByKey.values()) {
    const metadata = metadataFromIssue(issue);
    if (!metadata) continue;
    const canvasKey = metadata.pin.canvasId;
    if (!canvasKey) continue;

    let entry = canvases.get(canvasKey);
    if (!entry) {
      entry = { canvasKey, epicTicketCount: 0, urls: new Set() };
      canvases.set(canvasKey, entry);
    }

    entry.epicTicketCount += 1;
    if (metadata.pin.url) {
      entry.urls.add(normalizeUrl(metadata.pin.url));
    }
  }

  const totalsResult = await loadCanvasTotals(context);
  if (!totalsResult.ok) {
    warnings.push('Canvas totals are unavailable right now; showing epic counts only.');
  } else if (totalsResult.truncated) {
    warnings.push('Canvas totals may be incomplete: the ticket scan hit its cap.');
  }

  const summaries = await Promise.all(Array.from(canvases.values()).map(async (entry) => {
    const record = await readCanvasRecord(entry.canvasKey);
    return {
      canvasKey: entry.canvasKey,
      // The label a person reads. A key with no record means the canvas was
      // deleted; the tickets are still real, so show the key rather than hide it.
      canvasName: record ? record.name : entry.canvasKey,
      epicTicketCount: entry.epicTicketCount,
      // The canvas certainly holds at least this epic's tickets, so a cached
      // total can be stale but must not read below the live count: without the
      // floor, tickets filed inside the cache window render "6 of 5".
      totalTicketCount: totalsResult.ok && totalsResult.totals.has(entry.canvasKey)
        ? Math.max(totalsResult.totals.get(entry.canvasKey), entry.epicTicketCount)
        : entry.epicTicketCount,
      urlCount: entry.urls.size,
    };
  }));

  summaries.sort((a, b) => a.canvasName.localeCompare(b.canvasName));

  return {
    ok: true,
    data: {
      canvases: summaries,
      warnings,
      jiraBaseUrl: await fetchJiraBaseUrl(),
    },
  };
}

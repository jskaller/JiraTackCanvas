import api, { route } from '@forge/api';
import { getInstallationConfig } from '../../lib/config.js';
import { errorResult, internalError } from '../../lib/errors.js';
import { canonicalUrl, normalizeUrl } from '../../shared/urlNormalize.js';
import { isFilteredStatus, isRemovedStatus } from '../../lib/statusFilter.js';
import { canAccessCanvas, canAccessProject } from '../middleware/scope.js';
import { METADATA_PROPERTY_KEY, metadataFromIssue } from '../../lib/metadata.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { projectOfSeedKey } from '../../lib/canvasTickets.js';
import { setUsageRepair } from '../../lib/usage.js';
import {
  urlIndexKey,
  canvasIndexKey,
  readUrlEntry,
  readCanvasEntry,
  isCompleteUrlBucket,
  isCompleteCanvasEntry,
  healUrlBucket,
  healCanvasEntry,
  repairBudgetAllows,
} from '../../lib/readModel.js';

const PAGE_SIZE = 100;
const MAX_SCANNED = 2000;
const KEY_IN_CHUNK = 100;

function mapUser(user) {
  if (!user) return null;
  return {
    accountId: user.accountId || null,
    displayName: user.displayName || null,
    avatarUrl: (user.avatarUrls && user.avatarUrls['48x48']) || null,
  };
}

function mapPin(issue, metadata, projectConfig) {
  const fields = issue.fields || {};
  const status = fields.status || {};
  const category = status.statusCategory || {};

  return {
    key: issue.key,
    summary: fields.summary || '',
    projectKey: fields.project && fields.project.key ? fields.project.key : null,
    status: {
      name: status.name || '',
      category: category.key || '',
      colorName: category.colorName || '',
    },
    priority: fields.priority ? { id: fields.priority.id, name: fields.priority.name } : null,
    priorityId: fields.priority && fields.priority.id ? String(fields.priority.id) : null,
    issueTypeId: fields.issuetype && fields.issuetype.id ? String(fields.issuetype.id) : null,
    assignee: mapUser(fields.assignee),
    reporter: mapUser(fields.reporter),
    pinPosition: metadata.pin.position,
    selector: metadata.pin.selector,
    textChange: metadata.textChange || null,
    issueType: fields.issuetype ? { name: fields.issuetype.name } : null,
    parentKey: fields.parent && fields.parent.key ? fields.parent.key : null,
    filtered: isFilteredStatus(status, projectConfig),
    createdAt: fields.created || null,
    url: metadata.pin.url,
    guest: metadata.guest || null,
  };
}

const FIELDS_PARAM = [
  'summary',
  'status',
  'priority',
  'assignee',
  'reporter',
  'issuetype',
  'parent',
  'created',
  'project',
];

async function searchPage(jql, nextPageToken) {
  const body = {
    jql,
    fields: FIELDS_PARAM,
    properties: [METADATA_PROPERTY_KEY],
    maxResults: PAGE_SIZE,
  };
  if (nextPageToken) body.nextPageToken = nextPageToken;

  const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    return { ok: false, status: res.status };
  }
  return { ok: true, data: await res.json() };
}

export async function getPinsForCanvasAndUrl(payload, claims) {
  const canvasId = payload && payload.canvasId;
  const url = payload && payload.url;
  if (typeof canvasId !== 'string' || canvasId.length === 0) {
    return errorResult('BAD_REQUEST', 'canvasId is required.');
  }
  if (typeof url !== 'string' || url.length === 0) {
    return errorResult('BAD_REQUEST', 'url is required.');
  }

  if (!canAccessCanvas(claims, canvasId)) {
    return errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.');
  }

  const config = await getInstallationConfig();

  // The request id is the canvas key; tickets carry the same key. No label
  // matching, no scan.
  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');
  const canvasKey = canvas.key;
  const canvasHasThumbnail = Boolean(canvas.thumbnailVersion === 2 && canvas.thumbnail);
  const belongsToCanvas = (metadata) => metadata.pin.canvasId === canvasKey;

  const normalizedUrl = normalizeUrl(url);
  const wantAll = Boolean(payload && payload.all);

  const pins = [];
  // The read-model index is shared by every user of the installation, so the
  // keys it heals must not depend on this caller's permittedProjects (S3-01).
  // Project filtering applies only to the response pins.
  const scannedKeys = [];
  const scannedPairKeys = [];
  const considerIssue = (issue) => {
    const metadata = metadataFromIssue(issue);
    if (!metadata) return;
    if (!belongsToCanvas(metadata)) return;

    const issueUrl = metadata.pin.url;
    if (!wantAll) {
      if (!issueUrl) return;
      if (normalizeUrl(issueUrl) !== normalizedUrl) return;
    }

    const issueFields = issue.fields || {};
    // "Removed" is a permanent exclusion (D38): the client never sees it,
    // whatever the status filter toggle says.
    if (isRemovedStatus(issueFields.status)) return;

    if (issue.key) {
      scannedKeys.push(issue.key);
      if (issueUrl && normalizeUrl(issueUrl) === normalizedUrl) scannedPairKeys.push(issue.key);
    }

    const projectKey = issueFields.project && issueFields.project.key;
    if (!canAccessProject(claims.permittedProjects, projectKey)) return;

    const projectConfig = (config.projects && config.projects[projectKey]) || null;
    pins.push(mapPin(issue, metadata, projectConfig));
  };

  const result = (extra) => ({
    ok: true,
    data: {
      pins,
      canvasKey: canvasKey || null,
      // The canvas's home project for the pin form's project default (D62):
      // a seed-key record carries its Jira project; generated keys have none.
      seedProject: projectOfSeedKey(canvasKey),
      canvasHasThumbnail,
      // The record's current label wins: a client that sent a key still sees
      // the name the canvas has today, even after a rename.
      canvasName: canvas.name,
      configVersion: config.configVersion || '',
      // Scan caps can silently drop pins; tell the client the list may be partial.
      truncated: false,
      ...(extra || {}),
    },
  });

  // The index key MUST use canonicalUrl: createIssue stored it that way, and
  // normalizeUrl (used for matching below) is a different granularity.
  const canonical = canonicalUrl(url);
  const [urlEntry, canvasEntry] = await Promise.all([readUrlEntry(canonical), readCanvasEntry(canvasKey)]);

  const completeKeys = wantAll
    ? isCompleteCanvasEntry(canvasEntry)
    : isCompleteUrlBucket(urlEntry, canvasKey);

  if (completeKeys !== null) {
    if (completeKeys.length === 0) {
      // A complete entry with no keys: no pins, zero Jira points.
      setUsageRepair('index-hit');
      return result();
    }
    setUsageRepair('index-hit');
    const fetched = await fetchKeysIn(completeKeys, considerIssue);
    if (!fetched.ok) return fetched.error;
    if (fetched.truncated) {
      setUsageRepair('storm');
      return result({ truncated: true });
    }
    return result();
  }

  // No usable entry: repair once from Jira and heal the index, unless this
  // installation already spent its hourly repair budget — then serve nothing
  // rather than join a JQL storm.
  const installId = (claims && claims.aud) || '';
  if (!(await repairBudgetAllows(installId))) {
    setUsageRepair('repair-denied');
    console.log('[JiraTack] getPins repair budget exhausted; serving truncated.');
    return result({ truncated: true });
  }

  setUsageRepair('repair');
  const scanned = await runFullScan(considerIssue);
  if (!scanned.ok) {
    // A storm is not a bug: the pool said no, so serve nothing rather than
    // fail the render. The next trigger retries; the index heals then.
    if (Number(scanned.status) === 429) {
      setUsageRepair('storm');
      console.log('[JiraTack] getPins repair hit a rate limit; serving truncated.');
      return result({ truncated: true });
    }
    return scanned.error;
  }

  // Heal from what the scan saw — every matching pin, not just the ones this
  // caller may see. The scan always sees every pin for this (canvas, url)
  // pair, so the bucket completes. Only a wantAll scan sees every canvas pin,
  // so only it completes the canvas entry.
  try {
    await healUrlBucket(canonical, canvasKey, scannedPairKeys, !scanned.truncated);
    await healCanvasEntry(canvasKey, scannedKeys, wantAll && !scanned.truncated);
  } catch (e) {
    // Healing is best-effort; the pins are already in hand.
    console.error('[JiraTack] Read-model heal failed:', e && e.message ? e.message : e);
  }
  return result({ truncated: scanned.truncated });
}

async function runFullScan(considerIssue) {
  const jql = `labels = "jiratack" ORDER BY created ASC`;
  let nextPageToken = null;
  let scanned = 0;

  try {
    do {
      const page = await searchPage(jql, nextPageToken);
      if (!page.ok) {
        return { ok: false, status: page.status, error: errorResult('INTERNAL', `Jira search failed with HTTP ${page.status}.`) };
      }
      const data = page.data || {};
      const issues = data.issues || [];
      for (const issue of issues) considerIssue(issue);
      scanned += issues.length;
      nextPageToken = data && !data.isLast ? data.nextPageToken : null;
      if (!nextPageToken || issues.length === 0) break;
    } while (scanned < MAX_SCANNED);
  } catch (e) {
    return { ok: false, error: internalError(e, 'runFullScan') };
  }
  return { ok: true, truncated: scanned >= MAX_SCANNED && Boolean(nextPageToken) };
}

async function fetchKeysIn(issueKeys, considerIssue) {
  const unique = Array.from(new Set((issueKeys || []).filter(Boolean)));
  try {
    for (let offset = 0; offset < unique.length; offset += KEY_IN_CHUNK) {
      const chunk = unique.slice(offset, offset + KEY_IN_CHUNK);
      const quoted = chunk.map((key) => `"${String(key).replace(/"/g, '')}"`).join(',');
      const jql = `labels = "jiratack" AND key in (${quoted}) ORDER BY created ASC`;
      let nextPageToken = null;
      for (;;) {
        const page = await searchPage(jql, nextPageToken);
        if (!page.ok) {
          // A storm mid-render keeps what already arrived and says partial.
          if (Number(page.status) === 429) return { ok: true, truncated: true };
          return { ok: false, error: errorResult('INTERNAL', `Jira search failed with HTTP ${page.status}.`) };
        }
        const data = page.data || {};
        for (const issue of data.issues || []) considerIssue(issue);
        if (data.isLast || !data.nextPageToken) break;
        nextPageToken = data.nextPageToken;
      }
    }
  } catch (e) {
    return { ok: false, error: internalError(e, 'fetchKeysIn') };
  }
  return { ok: true, truncated: false };
}

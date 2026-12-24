import api, { route } from '@forge/api';
import { mergeFolderNames, readCanvasFolders } from '../../lib/canvasFolders.js';
import { getInstallationConfig } from '../../lib/config.js';
import { qaAccountAllowed } from '../../lib/qaAccess.js';
import { errorResult, internalError } from '../../lib/errors.js';
import { normalizeUrl, stripDeepLinkParams } from '../../shared/urlNormalize.js';
import { trackLicensedUser } from '../../lib/license.js';
import { METADATA_PROPERTY_KEY, metadataFromIssue } from '../../lib/metadata.js';
import { isSeedTicketKey, projectOfSeedKey, readMasterTicketKey } from '../../lib/canvasTickets.js';
import {
  clearPreviewMarker,
  ensurePreviewCache,
  loadCanvasRecords,
  loadPreviewCache,
} from '../../lib/canvasRegistry.js';
import { kvsGet, kvsSet } from '../../lib/kvs.js';
import { countActive } from '../../lib/metering.js';

const PAGE_SIZE = 100;
const MAX_TICKETS = 2000;
const MAX_PARTICIPANTS = 5;
// The scan is expensive; a short per-user cache keeps a dashboard refresh from
// paying for it again (D43). It is per user because the scan runs as the user.
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_PREFIX = 'canvasSummary:';
const METER_CACHE_KEY = 'dashboardMeterCache';
const METER_TTL_MS = 60 * 1000;
const BASE_URL_CACHE_KEY = 'jiraBaseUrlCache';
const BASE_URL_TTL_MS = 24 * 60 * 60 * 1000;
const CREATE_PROJECTS_PREFIX = 'dashboardCreateProjects:';
const CREATE_PROJECTS_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_CHARS = 220000;

async function fetchJiraBaseUrl() {
  try {
    const cached = await kvsGet(BASE_URL_CACHE_KEY);
    if (cached && cached.at && Date.now() - cached.at < BASE_URL_TTL_MS) {
      return cached.baseUrl || null;
    }
  } catch (e) {
    // Fall through to the live call.
  }
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/serverInfo`);
    if (res.ok) {
      const data = await res.json();
      const baseUrl = data && data.baseUrl ? data.baseUrl : null;
      try {
        await kvsSet(BASE_URL_CACHE_KEY, { at: Date.now(), baseUrl });
      } catch (e) {
        // Caching the base URL is an optimisation.
      }
      return baseUrl;
    }
  } catch (e) {
    return null;
  }
  return null;
}

/**
 * The New-canvas project list changes only when Jira projects or settings do,
 * and it is per user because Jira enforces create access. An hour is enough.
 */
async function loadCreateProjects(context, config) {
  const accountId = (context && (context.accountId || context.userId)) || 'unknown';
  const key = `${CREATE_PROJECTS_PREFIX}${accountId}:${config.configVersion || ''}`;
  try {
    const cached = await kvsGet(key);
    // Age is checked on read, not left to the KVS TTL: expiry is asynchronous
    // (D108), so a stale project list could otherwise be served for hours.
    if (cached && Array.isArray(cached.projects)
      && Number.isFinite(cached.at) && Date.now() - cached.at < CREATE_PROJECTS_TTL_MS) {
      return cached.projects;
    }
  } catch (e) {
    // Fall through.
  }

  const disabledProjects = new Set(Object.keys(config.projects || {})
    .filter((keyName) => {
      const entry = config.projects[keyName];
      return entry && entry.enabled === false;
    }).map((keyName) => String(keyName).toUpperCase()));

  let liveProjects = null;
  try {
    const projectRes = await api.asUser().requestJira(route`/rest/api/3/project/search?action=create&maxResults=100`);
    if (projectRes && projectRes.ok) {
      const projectData = await projectRes.json();
      const values = (projectData && projectData.values)
        || (Array.isArray(projectData) ? projectData : []);
      if (Array.isArray(values)) {
        liveProjects = values
          .map((entry) => entry && entry.key)
          .filter((value) => typeof value === 'string' && value.length > 0)
          .map((value) => value.toUpperCase());
      }
    }
  } catch (e) {
    liveProjects = null;
  }

  const configuredProjects = Object.keys(config.projects || {}).filter((keyName) => {
    const entry = config.projects[keyName];
    return !entry || entry.enabled !== false;
  }).map((keyName) => String(keyName).toUpperCase());
  const ticketProject = typeof config.canvasTicketProject === 'string' && config.canvasTicketProject.trim()
    ? config.canvasTicketProject.trim().toUpperCase()
    : null;
  const createProjects = Array.from(new Set(
    [...(ticketProject ? [ticketProject] : []), ...(liveProjects || []), ...configuredProjects],
  )).filter((project) => !disabledProjects.has(project) || project === ticketProject)
    .sort((a, b) => (a === ticketProject ? -1 : b === ticketProject ? 1 : a.localeCompare(b)));

  try {
    await kvsSet(key, { at: Date.now(), projects: createProjects }, { ttl: { value: 1, unit: 'HOURS' } });
  } catch (e) {
    // Caching the option list is an optimisation.
  }
  return createProjects;
}

async function readMeterCached() {
  try {
    const cached = await kvsGet(METER_CACHE_KEY);
    if (cached && cached.at && Date.now() - cached.at < METER_TTL_MS && cached.value) {
      return cached.value;
    }
  } catch (e) {
    // Fall through.
  }
  const value = await countActive();
  try {
    await kvsSet(METER_CACHE_KEY, { at: Date.now(), value }, { ttl: { value: 5, unit: 'MINUTES' } });
  } catch (e) {
    // The meter is display only.
  }
  return value;
}

/** A canvas with no review tickets yet, in the dashboard's summary shape. */
export function emptyCanvasSummary(record) {
  const target = record && record.targetUrl
    ? normalizeUrl(stripDeepLinkParams(record.targetUrl))
    : null;
  return {
    canvasKey: record.key,
    canvasName: record.name,
    folder: record.folder || null,
    names: Array.isArray(record.names) ? record.names : [record.name],
    seedKey: isSeedTicketKey(record.key) ? record.key : null,
    seedProject: projectOfSeedKey(record.key),
    ticketCount: 0,
    openCount: 0,
    urlCount: target ? 1 : 0,
    urls: target ? [{ url: target, ticketCount: 0 }] : [],
    targetUrl: record.targetUrl || null,
    lastUpdated: null,
    projectKeys: [],
    participants: [],
    archived: record.archived === true,
  };
}

async function computeIsAdmin(context) {
  if (context && context.userAccess && typeof context.userAccess.isAdmin === 'boolean') {
    return context.userAccess.isAdmin;
  }
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
    if (res.ok) {
      const data = await res.json();
      const permission = data && data.permissions && data.permissions.ADMINISTER;
      return Boolean(permission && permission.havePermission);
    }
  } catch (e) {
    return false;
  }
  return false;
}

function mapUser(user) {
  if (!user || !user.accountId) return null;
  return {
    accountId: user.accountId,
    displayName: user.displayName || null,
    avatarUrl: (user.avatarUrls && user.avatarUrls['48x48']) || null,
  };
}

/**
 * Rebuild the preview map from the records, then store it. The marker is cleared
 * *before* the read, so the map this writes covers every capture that preceded
 * it; a capture that lands during the read writes a fresh marker and the write
 * is refused, costing one retry rather than a missing preview (D110).
 */
async function rebuildPreviews() {
  let previews = {};
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await clearPreviewMarker();
    let records;
    try {
      records = await loadCanvasRecords();
    } catch (e) {
      return { unavailable: true };
    }
    previews = {};
    for (const [recordKey, record] of records) {
      if (record.thumbnailVersion === 2 && record.thumbnail) previews[recordKey] = record.thumbnail;
    }
    const saved = await ensurePreviewCache(previews);
    if (!saved.rebuild) return { previews: saved.previews };
  }
  // Two captures during two builds: serve what was just read. The marker is
  // still in place, so the next view rebuilds again.
  return { previews };
}

async function computeAggregate(context) {
  const startedAt = Date.now();
  const config = await getInstallationConfig();
  const jiraBasePromise = fetchJiraBaseUrl();
  const createProjectsPromise = loadCreateProjects(context, config);
  // A deleted canvas leaves a key tombstone; its tickets stay in Jira. Archived
  // state lives on the record, so there is no second list to keep in step.
  const deletedKeys = new Set(
    Array.isArray(config.deletedCanvasKeys) ? config.deletedCanvasKeys : [],
  );

  // Identity is the key on the ticket (`pin.canvasId`). A ticket without one is
  // not attributable and is ignored; nothing is resolved by display name.
  const recordsStarted = Date.now();
  let records;
  try {
    records = await loadCanvasRecords();
  } catch (e) {
    return errorResult('REGISTRY_UNAVAILABLE', 'The canvas registry is unavailable; try again in a moment.');
  }
  const recordsMs = Date.now() - recordsStarted;
  const isAdmin = await computeIsAdmin(context);

  // The preview map rides alongside the summary but not inside it: data URLs
  // would blow the cache document (see canvasRegistry.ensurePreviewCache).
  const previews = {};
  for (const [recordKey, record] of records) {
    if (record.thumbnailVersion === 2 && record.thumbnail) previews[recordKey] = record.thumbnail;
  }

  const fields = ['status', 'updated', 'assignee', 'reporter', 'project'];
  const jql = 'labels = "jiratack" ORDER BY created DESC';

  const canvases = new Map();
  const scanStarted = Date.now();
  const pages = { count: 0 };
  const blankEntry = (canvasKey, record) => ({
    canvasKey,
    canvasName: record.name,
    names: record.names || [record.name],
    folder: record.folder || null,
    targetUrl: record.targetUrl || null,
    registryArchived: record.archived === true,
    ticketCount: 0,
    openCount: 0,
    urls: new Map(),
    lastUpdated: null,
    projectKeys: new Set(),
    participants: new Map(),
  });

  // A canvas is a record, not a side effect of a ticket search. Jira's property
  // index can lag a new seed ticket by minutes, which is exactly when the
  // creator is looking at the list: the canvas they just made would be absent.
  // Admins (the only people who can create one) see record-only canvases
  // immediately; everyone else still sees only canvases with visible tickets.
  if (isAdmin) {
    for (const [recordKey, record] of records) {
      if (deletedKeys.has(recordKey)) continue;
      canvases.set(recordKey, blankEntry(recordKey, record));
    }
  }
  let nextPageToken = null;
  let fetched = 0;
  let scanTruncated = false;

  try {
    do {
      const body = {
        jql,
        fields,
        properties: [METADATA_PROPERTY_KEY],
        maxResults: PAGE_SIZE,
      };
      if (nextPageToken) body.nextPageToken = nextPageToken;

      const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        return errorResult('INTERNAL', `Jira search failed with HTTP ${res.status}.`);
      }

      const data = await res.json();
      const issues = (data && data.issues) || [];

      for (const issue of issues) {
        const metadata = metadataFromIssue(issue);
        if (!metadata) continue;
        const canvasKey = metadata.pin && metadata.pin.canvasId;
        if (!canvasKey) continue;
        const record = records.get(canvasKey);
        if (!record) continue;

        let entry = canvases.get(canvasKey);
        if (!entry) {
          entry = blankEntry(canvasKey, record);
          canvases.set(canvasKey, entry);
        }

        // The seed ticket is JiraTack's own bookkeeping ("Canvas created") and
        // carries the canvas key. Counting it made every new canvas start at
        // one ticket and put the target URL in the list as if it were a
        // finding. It is still how the canvas is discovered; it just is not a
        // review ticket.
        if (issue.key === entry.canvasKey) continue;

        entry.ticketCount += 1;

        const issueFields = issue.fields || {};
        const statusCategory = issueFields.status && issueFields.status.statusCategory
          ? issueFields.status.statusCategory.key
          : null;
        if (statusCategory !== 'done') {
          entry.openCount += 1;
        }

        const urlValue = metadata.pin.url;
        if (urlValue) {
          const normalized = normalizeUrl(stripDeepLinkParams(urlValue));
          entry.urls.set(normalized, (entry.urls.get(normalized) || 0) + 1);
        }

        if (issueFields.updated && (!entry.lastUpdated || issueFields.updated > entry.lastUpdated)) {
          entry.lastUpdated = issueFields.updated;
        }

        if (issueFields.project && issueFields.project.key) {
          entry.projectKeys.add(issueFields.project.key);
        }

        for (const user of [issueFields.assignee, issueFields.reporter]) {
          const mapped = mapUser(user);
          if (mapped && entry.participants.size < MAX_PARTICIPANTS && !entry.participants.has(mapped.accountId)) {
            entry.participants.set(mapped.accountId, mapped);
          }
        }
      }

      fetched += issues.length;
      pages.count += 1;
      nextPageToken = data && !data.isLast ? data.nextPageToken : null;
      if (fetched >= MAX_TICKETS && nextPageToken) scanTruncated = true;
      if (!nextPageToken || issues.length === 0) break;
    } while (fetched < MAX_TICKETS);

    const summaries = Array.from(canvases.values())
      .filter((entry) => !deletedKeys.has(entry.canvasKey))
      .map((entry) => ({
        canvasKey: entry.canvasKey,
        canvasName: entry.canvasName,
        folder: entry.folder,
        names: entry.names,
        // Ticket linkage, read from KVS only (Phase 5): the record key is the
        // seed ticket key for created canvases, so no Jira lookup is needed.
        seedKey: isSeedTicketKey(entry.canvasKey) ? entry.canvasKey : null,
        seedProject: projectOfSeedKey(entry.canvasKey),
        ticketCount: entry.ticketCount,
        openCount: entry.openCount,
        urlCount: (() => {
          const target = entry.targetUrl
            ? normalizeUrl(stripDeepLinkParams(entry.targetUrl))
            : null;
          return entry.urls.size + (target && !entry.urls.has(target) ? 1 : 0);
        })(),
        urls: (() => {
          const list = Array.from(entry.urls.entries());
          // A brand-new canvas has no review tickets; show the page it was
          // created for anyway, at zero.
          if (entry.targetUrl) {
            const target = normalizeUrl(stripDeepLinkParams(entry.targetUrl));
            if (!entry.urls.has(target)) list.push([target, 0]);
          }
          return list
            .map(([url, ticketCount]) => ({ url, ticketCount }))
            .sort((a, b) => {
              if (b.ticketCount !== a.ticketCount) return b.ticketCount - a.ticketCount;
              return a.url.localeCompare(b.url);
            })
            .slice(0, 100);
        })(),
        targetUrl: entry.targetUrl || null,
        lastUpdated: entry.lastUpdated,
        projectKeys: Array.from(entry.projectKeys),
        participants: Array.from(entry.participants.values()),
        archived: entry.registryArchived === true,
      }))
      .sort((a, b) => {
        if (a.lastUpdated === b.lastUpdated) return a.canvasName.localeCompare(b.canvasName);
        if (!a.lastUpdated) return 1;
        if (!b.lastUpdated) return -1;
        return a.lastUpdated < b.lastUpdated ? 1 : -1;
      });

    const scanMs = Date.now() - scanStarted;
    const hasAccess = !(context && context.userAccess && context.userAccess.hasAccess === false);
    // The QA pack is an installation switch plus the admin's explicit
    // allowlist (D51, D144). The dashboard uses this to keep QA-only surfaces
    // out of the way of everyone else.
    const qaPackEnabled = config.qaPackEnabled === true;
    const accountId = (context && (context.accountId || context.userId)) || '';
    const qaAvailable = hasAccess && qaAccountAllowed(config, accountId);
    const [jiraBaseUrl, createProjects] = await Promise.all([jiraBasePromise, createProjectsPromise]);

    // Master linkage, read from KVS only (Phase 5): the guard row written at
    // setup maps the configured project to its index ticket. Display only —
    // a missing guard never fails the list.
    const ticketProject = typeof config.canvasTicketProject === 'string' && config.canvasTicketProject.trim()
      ? config.canvasTicketProject.trim().toUpperCase()
      : null;
    const masterKey = await readMasterTicketKey(ticketProject);
    const masterTicket = masterKey && ticketProject ? { key: masterKey, project: ticketProject } : null;
    const ticketProjects = Array.from(new Set(
      summaries.map((canvas) => canvas.seedProject).filter(Boolean),
    )).sort();

    // Folders exist independently of the canvases that use them (D90): the
    // registry carries empty ones, and canvas labels carry the rest.
    const registryFolders = await readCanvasFolders();
    const folders = mergeFolderNames([
      registryFolders,
      summaries.map((entry) => entry.folder),
    ]);

    console.log('[JiraTack] dashboard scan', {
      recordsMs,
      scanMs,
      pages: pages.count,
      issues: fetched,
      canvases: summaries.length,
      totalMs: Date.now() - startedAt,
    });

    return {
      ok: true,
      data: {
        canvases: summaries,
        folders,
        previews,
        truncated: scanTruncated,
        configVersion: config.configVersion || '',
        hasAccess,
        isAdmin,
        qaPackEnabled,
        qaAvailable,
        jiraBaseUrl,
        masterTicket,
        ticketProject,
        ticketProjects,
        createProjects,
      },
    };
  } catch (e) {
    return internalError(e, 'computeAggregate');
  }
}

/**
 * Update this user's cached summary in place after a small write.
 *
 * Folder and move actions used to delete the cache, so the dashboard's next
 * read re-ran the whole Jira search — a slow round trip for moving one canvas.
 * Patching keeps the acting user's view correct without a rescan; another
 * user's cache catches up on its TTL, which is fine for a folder name.
 */
export async function patchCanvasSummary(accountId, patch) {
  if (!accountId) return;
  const cacheKey = `${CACHE_PREFIX}${accountId}`;
  try {
    const cached = await kvsGet(cacheKey);
    if (!cached || typeof cached !== 'object') return;
    const next = patch({ ...cached });
    if (!next) return;
    await kvsSet(cacheKey, next, { ttl: { value: 1, unit: 'HOURS' } });
  } catch (e) {
    // The cache is an optimisation; a failed patch only costs a rescan.
  }
}

/**
 * The tickets on one canvas, for its Tickets tab (D92).
 *
 * Jira has no queryable "canvas" field — the pointer lives in an issue property
 * — so this reads the same labelled set the aggregate does and keeps the ones
 * whose metadata names this canvas. Rows are capped; the tab says when there
 * are more rather than pretending it listed them all.
 */
export async function canvasTickets(context, payload) {
  const canvasKey = payload && typeof payload.canvasKey === 'string' ? payload.canvasKey.trim() : '';
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');

  const max = Math.min(300, Math.max(1, Number(payload && payload.max) || 100));
  const fields = ['summary', 'status', 'updated', 'assignee', 'reporter', 'project'];
  const jql = 'labels = "jiratack" ORDER BY updated DESC';

  const tickets = [];
  let nextPageToken = null;
  let fetched = 0;
  let scanTruncated = false;
  try {
    do {
      const body = { jql, fields, properties: [METADATA_PROPERTY_KEY], maxResults: 100 };
      if (nextPageToken) body.nextPageToken = nextPageToken;
      const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) return errorResult('INTERNAL', `Jira search failed with HTTP ${res.status}.`);
      const page = await res.json();
      const issues = (page && page.issues) || [];
      fetched += issues.length;
      for (const issue of issues) {
        const metadata = metadataFromIssue(issue);
        if (!metadata) continue;
        const pin = metadata.pin || {};
        if (pin.canvasId !== canvasKey) continue;
        // The seed ticket is the canvas's own bookkeeping, not review work:
        // list only the tickets a reviewer raised.
        if (issue.key === canvasKey) continue;
        const issueFields = issue.fields || {};
        const statusCategory = issueFields.status && issueFields.status.statusCategory
          ? issueFields.status.statusCategory.key
          : null;
        tickets.push({
          key: issue.key,
          summary: issueFields.summary || '',
          status: (issueFields.status && issueFields.status.name) || '',
          statusCategory,
          updated: issueFields.updated || null,
          assignee: mapUser(issueFields.assignee),
          reporter: mapUser(issueFields.reporter),
          project: (issueFields.project && issueFields.project.key) || null,
          url: pin.url || null,
        });
        if (tickets.length >= max) break;
      }
      nextPageToken = page && !page.isLast ? page.nextPageToken : null;
      if (fetched >= 2000 && nextPageToken) scanTruncated = true;
      if (tickets.length >= max) break;
    } while (nextPageToken && fetched < 2000);

    return {
      ok: true,
      data: { tickets, truncated: tickets.length >= max || scanTruncated },
    };
  } catch (e) {
    return internalError(e, 'canvasTickets');
  }
}

export async function dashboardAggregate(context, payload) {
  // The dashboard carries installation-wide data (the activity meter, folder
  // registry, QA/config flags), not only the viewer's Jira-visible tickets.
  // Refuse callers without a seat before any read or write (S3-05).
  if (context && context.userAccess && context.userAccess.hasAccess === false) {
    return errorResult('LICENSE_INACTIVE', 'JiraTack license is not active.');
  }
  await trackLicensedUser(context);

  const startedAt = Date.now();
  const config = await getInstallationConfig();
  const accountId = (context && (context.accountId || context.userId)) || 'unknown';
  const cacheKey = `${CACHE_PREFIX}${accountId}`;
  const force = payload && payload.refresh === true;
  const allowStale = payload && payload.allowStale === true;

  let cached = null;
  try {
    cached = await kvsGet(cacheKey);
  } catch (e) {
    cached = null;
  }

  // Settings can change between cache writes; a cached summary that predates
  // the change must not keep showing the old QA gate or project list.
  const configTicketProject = typeof config.canvasTicketProject === 'string' && config.canvasTicketProject.trim()
    ? config.canvasTicketProject.trim().toUpperCase()
    : null;
  const hasAccessNow = !(context && context.userAccess && context.userAccess.hasAccess === false);
  const qaAvailableNow = hasAccessNow && qaAccountAllowed(config, accountId);
  const configChanged = Boolean(cached && (
    cached.configVersion !== (config.configVersion || '')
    || (cached.qaPackEnabled === true) !== (config.qaPackEnabled === true)
    || (cached.qaAvailable === true) !== qaAvailableNow
    || (cached.ticketProject || null) !== configTicketProject
    || (cached.store && cached.store.chrome || '') !== (config.chromeStoreUrl || '')
    || (cached.store && cached.store.firefox || '') !== (config.firefoxXpiUrl || '')
  ));
  const age = cached && cached.at ? Date.now() - cached.at : Infinity;
  let stale = Boolean(cached && age >= CACHE_TTL_MS);
  let snapshot = cached && !force && !configChanged && (age < CACHE_TTL_MS || allowStale) ? cached : null;
  let previews = null;

  if (!snapshot) {
    console.log('[JiraTack] dashboard cache', { hit: false, force, allowStale, ageMs: age });
    const computed = await computeAggregate(context);
    if (!computed.ok) return computed;
    const { previews: computedPreviews, ...summary } = computed.data;
    previews = computedPreviews || {};
    snapshot = { at: Date.now(), ...summary };
    stale = false;
    const serialized = JSON.stringify(snapshot);
    if (serialized.length > CACHE_MAX_CHARS) {
      console.error('[JiraTack] dashboard summary too large to cache', {
        chars: serialized.length,
        canvases: snapshot.canvases ? snapshot.canvases.length : 0,
      });
    } else {
      try {
        await kvsSet(cacheKey, snapshot, { ttl: { value: 1, unit: 'HOURS' } });
      } catch (e) {
        console.error('[JiraTack] dashboard summary cache write failed:', e && e.message ? e.message : e);
      }
    }
    // Written after computing, so a preview adopted during the aggregate is
    // included. A cache that appeared while this request was computing is
    // fresher and wins; a capture that outran the records read above asks for a
    // rebuild, which costs one scan here rather than a stale preview.
    const saved = await ensurePreviewCache(previews);
    previews = saved.rebuild ? (await rebuildPreviews()).previews : saved.previews;
  } else {
    console.log('[JiraTack] dashboard cache', {
      hit: true,
      ageMs: age,
      stale,
      chars: JSON.stringify(cached).length,
      totalMs: Date.now() - startedAt,
    });
  }

  const search = payload && typeof payload.search === 'string' ? payload.search.trim().toLowerCase() : '';

  // Previews live on the canvas records. Reading every record on every page
  // view cost ~40 queries at the record cap, so they are cached as one map and
  // a thumbnail write patches its own entry (D110). The records are read only
  // when no map exists at all — the first view, or an install too large to
  // store — never because something was written (M-15).
  if (!previews) {
    const cachedPreviews = await loadPreviewCache();
    if (cachedPreviews && !cachedPreviews.rebuild && !cachedPreviews.failed) {
      previews = cachedPreviews.previews;
    } else {
      const rebuilt = await rebuildPreviews();
      if (rebuilt.unavailable) {
        return errorResult('REGISTRY_UNAVAILABLE', 'The canvas registry is unavailable; try again in a moment.');
      }
      previews = rebuilt.previews;
    }
  }

  let list = snapshot.canvases.map((canvas) => ({
    ...canvas,
    thumbnail: previews[canvas.canvasKey] || null,
  }));

  if (search) {
    list = list.filter((canvas) => String(canvas.canvasName || '').toLowerCase().includes(search)
      || String(canvas.canvasKey || '').toLowerCase().includes(search));
  }

  const pageSize = Math.min(500, Math.max(1, Number(payload && payload.pageSize) || 500));
  const page = Math.max(1, Number(payload && payload.page) || 1);
  const total = list.length;
  const start = (page - 1) * pageSize;

  return {
    ok: true,
    data: {
      canvases: list.slice(start, start + pageSize),
      total,
      page,
      pageSize,
      hasMore: start + pageSize < total,
      accountId,
      cachedAt: snapshot.at,
      stale,
      truncated: snapshot.truncated === true,
      configVersion: snapshot.configVersion,
      hasAccess: snapshot.hasAccess,
      isAdmin: snapshot.isAdmin,
      qaPackEnabled: snapshot.qaPackEnabled === true,
      qaAvailable: snapshot.qaAvailable === true,
      jiraBaseUrl: snapshot.jiraBaseUrl,
      masterTicket: snapshot.masterTicket || null,
      ticketProject: snapshot.ticketProject || null,
      ticketProjects: Array.isArray(snapshot.ticketProjects) ? snapshot.ticketProjects : [],
      createProjects: Array.isArray(snapshot.createProjects) ? snapshot.createProjects : [],
      // Registry folders travel with the summary, so an empty folder survives
      // the cache and the list can offer it (D90).
      folders: Array.isArray(snapshot.folders) ? snapshot.folders : [],
      store: {
        chrome: config.chromeStoreUrl || '',
        firefox: config.firefoxXpiUrl || '',
      },
      // D47: distinct identities seen inside the activity window. Measurement
      // only, and only admins receive it (S3-05): the usage meter is global.
      meter: snapshot.isAdmin === true ? await readMeterCached() : null,
    },
  };
}

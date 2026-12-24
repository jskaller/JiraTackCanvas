import api, { route } from '@forge/api';
import { getInstallationConfig } from '../../lib/config.js';
import { errorResult, internalError } from '../../lib/errors.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { METADATA_PROPERTY_KEY, metadataFromIssue } from '../../lib/metadata.js';
import { isSeedTicketKey, projectOfSeedKey } from '../../lib/canvasTickets.js';
import {
  loadCanvasRecords,
  loadRegistrySnapshot,
  saveRegistrySnapshot,
} from '../../lib/canvasRegistry.js';

const PAGE_SIZE = 100;
const MAX_TICKETS = 2000;

/**
 * The launcher's confinement is minted at exchange (D43/D46). A verified JWT
 * without those claims is not an unrestricted launcher: deny before reading
 * the registry or Jira rather than defaulting to '*' / 'all'.
 */
function mintedClaims(claims) {
  if (!claims || typeof claims.sub !== 'string' || claims.sub.length === 0) return null;
  if (typeof claims.scope !== 'string' || claims.scope.length === 0) return null;
  if (claims.permittedProjects !== '*' && !Array.isArray(claims.permittedProjects)) return null;
  if (claims.permittedCanvasKeys !== 'all' && !Array.isArray(claims.permittedCanvasKeys)) return null;
  return {
    permittedProjects: claims.permittedProjects,
    permittedCanvasKeys: claims.permittedCanvasKeys,
  };
}

export async function listCanvasesForUser(payload, claims) {
  const minted = mintedClaims(claims);
  if (!minted) {
    return errorResult('INSUFFICIENT_SCOPE', 'A valid launcher session with canvas and project permissions is required.');
  }
  const { permittedProjects, permittedCanvasKeys } = minted;

  const config = await getInstallationConfig();
  const deletedKeys = new Set(
    Array.isArray(config.deletedCanvasKeys) ? config.deletedCanvasKeys : [],
  );

  const jql = 'labels = "jiratack" ORDER BY created DESC';
  const fields = ['project'];

  // Renaming only changes the registry record; tickets keep the name from
  // capture time. Group by the stable key and show the CURRENT name (D43).
  // The registry is rebuilt on every open otherwise — up to 140 queries at the
  // caps — so it is served from a stamped snapshot when one is valid.
  let registry = await loadRegistrySnapshot();
  if (!registry) {
    let freshRecords;
    try {
      freshRecords = await loadCanvasRecords();
    } catch (e) {
      return errorResult('REGISTRY_UNAVAILABLE', 'The canvas registry is unavailable; try again in a moment.');
    }
    registry = { records: freshRecords };
    await saveRegistrySnapshot(freshRecords);
  }
  const { records } = registry;
  const canvases = new Map();
  const blankEntry = (canvasKey, record) => ({
    canvasKey,
    canvasName: record.name,
    names: new Set(record.names || [record.name]),
    folder: record.folder || null,
    archived: record.archived === true,
    // The page this canvas was created for (D43/D92). Older records have
    // none; the first recorded URL is the fallback below.
    targetUrl: typeof record.targetUrl === 'string' && record.targetUrl ? record.targetUrl : null,
    urls: new Set(),
    projectKeys: new Set(),
  });

  // A canvas exists when its record does, not when Jira finishes indexing its
  // seed ticket. An admin's own launcher shows record-only canvases at once; a
  // seed key names its project, so the project filter still applies. Other
  // users see a canvas through the tickets they can read, as before.
  if (claims && claims.isAdmin === true) {
    for (const [recordKey, record] of records) {
      if (deletedKeys.has(recordKey)) continue;
      const entry = blankEntry(recordKey, record);
      const projectKey = projectOfSeedKey(recordKey);
      if (projectKey) entry.projectKeys.add(projectKey);
      canvases.set(recordKey, entry);
    }
  }
  let nextPageToken = null;
  let fetched = 0;

  try {
    do {
      const body = {
        jql,
        fields,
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
        return errorResult('INTERNAL', `Jira search failed with HTTP ${res.status}.`);
      }

      const data = await res.json();
      const issues = (data && data.issues) || [];

      for (const issue of issues) {
        const metadata = metadataFromIssue(issue);
        if (!metadata) continue;

        const issueFields = issue.fields || {};
        const projectKey = issueFields.project && issueFields.project.key;
        // A launcher only learns page URLs and project keys from tickets in
        // projects the viewer may browse (S2-05); mixed-project canvases must
        // not leak the inaccessible side through the count or target URL.
        if (typeof projectKey !== 'string' || !projectKey) continue;
        if (permittedProjects !== '*' && !permittedProjects.includes(projectKey)) continue;

        // Identity is the key on the ticket. A ticket without one is not
        // attributable and is ignored.
        const canvasKey = metadata.pin && metadata.pin.canvasId;
        if (!canvasKey) continue;
        const record = records.get(canvasKey);
        if (!record) continue;

        let entry = canvases.get(canvasKey);
        if (!entry) {
          entry = blankEntry(canvasKey, record);
          canvases.set(canvasKey, entry);
        }

        entry.projectKeys.add(projectKey);

        if (metadata.pin.url) {
          entry.urls.add(normalizeUrl(metadata.pin.url));
        }
      }

      fetched += issues.length;
      nextPageToken = data && !data.isLast ? data.nextPageToken : null;
      if (!nextPageToken || issues.length === 0) break;
    } while (fetched < MAX_TICKETS);

    // Selected-canvases bookmarks (D43): a list restricts the launcher to those
    // keys; 'all' keeps every accessible canvas. Both are minted claims; a
    // missing or foreign-shaped claim was refused before any read.
    const canvasAllowed = (entry) => {
      if (permittedCanvasKeys === 'all') return true;
      return permittedCanvasKeys.includes(entry.canvasKey);
    };
    const canAccess = (entry) => {
      if (permittedProjects === '*') return true;
      if (entry.projectKeys.size === 0) return true;
      return Array.from(entry.projectKeys).some((key) => permittedProjects.includes(key));
    };

    const result = Array.from(canvases.values())
      .filter((entry) => canvasAllowed(entry))
      .filter(canAccess)
      .filter((entry) => !entry.archived)
      .filter((entry) => !deletedKeys.has(entry.canvasKey))
      .map((entry) => {
        const urls = Array.from(entry.urls);
        return {
          canvasName: entry.canvasName,
          canvasKey: entry.canvasKey,
          folder: entry.folder || null,
          seedKey: isSeedTicketKey(entry.canvasKey) ? entry.canvasKey : null,
          urlCount: entry.urls.size,
          urls,
          // Same rule as the dashboard's Open canvas (D92): the stored
          // target, else the first URL this canvas has recorded.
          targetUrl: entry.targetUrl || urls[0] || null,
        };
      })
      .sort((a, b) => a.canvasName.localeCompare(b.canvasName));

    console.log('[JiraTack] listCanvasesForUser:', {
      scanned: fetched,
      totalCanvases: canvases.size,
      returned: result.length,
      permittedProjects,
    });

    return { ok: true, data: { canvases: result } };
  } catch (e) {
    return internalError(e, 'listCanvasesForUser');
  }
}

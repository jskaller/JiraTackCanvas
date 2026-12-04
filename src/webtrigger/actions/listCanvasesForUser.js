import api, { route } from '@forge/api';
import { getInstallationConfig } from '../../lib/config.js';
import { errorResult } from '../../lib/errors.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { METADATA_PROPERTY_KEY, metadataFromIssue } from '../../lib/metadata.js';
import { isSeedTicketKey } from '../../lib/canvasTickets.js';
import {
  loadCanvasNameIndex,
  loadCanvasRecords,
  loadRegistrySnapshot,
  saveRegistrySnapshot,
} from '../../lib/canvasRegistry.js';

const PAGE_SIZE = 100;
const MAX_TICKETS = 2000;

export async function listCanvasesForUser(payload, claims) {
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
    const freshRecords = await loadCanvasRecords();
    const freshIndex = await loadCanvasNameIndex();
    registry = { records: freshRecords, nameIndex: freshIndex };
    await saveRegistrySnapshot(freshRecords, freshIndex);
  }
  const { records, nameIndex } = registry;
  const canvases = new Map();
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
        const capturedName = metadata.pin.canvas;
        if (!capturedName) continue;

        // One resolver decides which canvas a ticket belongs to (D42). A
        // keyless group is what listed one canvas twice.
        const canvasKey = metadata.pin && metadata.pin.canvasId;
        if (!canvasKey) continue;
        const record = records.get(canvasKey);
        if (!record) continue;

        let entry = canvases.get(canvasKey);
        if (!entry) {
          entry = {
            canvasKey,
            canvasName: record.name,
            names: new Set(record.names || [record.name]),
            archived: record.archived === true,
            urls: new Set(),
            projectKeys: new Set(),
          };
          canvases.set(canvasKey, entry);
        }

        const issueFields = issue.fields || {};
        if (issueFields.project && issueFields.project.key) {
          entry.projectKeys.add(issueFields.project.key);
        }

        if (metadata.pin.url) {
          entry.urls.add(normalizeUrl(metadata.pin.url));
        }
      }

      fetched += issues.length;
      nextPageToken = data && !data.isLast ? data.nextPageToken : null;
      if (!nextPageToken || issues.length === 0) break;
    } while (fetched < MAX_TICKETS);

    const permittedProjects = (claims && claims.permittedProjects !== undefined)
      ? claims.permittedProjects
      : '*';

    // Selected-canvases bookmarks (D43): a list restricts the launcher to those
    // names; 'all' (or a missing claim) keeps every accessible canvas.
    const permittedCanvases = (claims && claims.permittedCanvases !== undefined)
      ? claims.permittedCanvases
      : 'all';
    const canvasAllowed = (entry) => {
      if (permittedCanvases === 'all' || !Array.isArray(permittedCanvases)) return true;
      if (permittedCanvases.includes(entry.canvasName)) return true;
      // A bookmark made before a rename still names the old label.
      return Array.from(entry.names || []).some((name) => permittedCanvases.includes(name));
    };
    const canAccess = (entry) => {
      if (permittedProjects === '*') return true;
      if (!Array.isArray(permittedProjects)) return false;
      if (entry.projectKeys.size === 0) return true;
      return Array.from(entry.projectKeys).some((key) => permittedProjects.includes(key));
    };

    const result = Array.from(canvases.values())
      .filter((entry) => canvasAllowed(entry))
      .filter(canAccess)
      .filter((entry) => !entry.archived)
      .filter((entry) => !deletedKeys.has(entry.canvasKey))
      .map((entry) => ({
        canvasName: entry.canvasName,
        canvasKey: entry.canvasKey,
        seedKey: isSeedTicketKey(entry.canvasKey) ? entry.canvasKey : null,
        urlCount: entry.urls.size,
        urls: Array.from(entry.urls),
      }))
      .sort((a, b) => a.canvasName.localeCompare(b.canvasName));

    console.log('[JiraTack] listCanvasesForUser:', {
      scanned: fetched,
      totalCanvases: canvases.size,
      returned: result.length,
      permittedProjects,
    });

    return { ok: true, data: { canvases: result } };
  } catch (e) {
    return errorResult('INTERNAL', e && e.message ? e.message : String(e));
  }
}

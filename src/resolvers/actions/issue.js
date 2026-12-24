import api, { route } from '@forge/api';
import { errorResult, internalError } from '../../lib/errors.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { METADATA_PROPERTY_KEY, metadataFromIssue, readMetadataBySearch } from '../../lib/metadata.js';
import { screenshotTimestamp } from '../../shared/pinMove.js';

const MAX_RELATED = 20;
const MAX_SCANNED = 2000;

function appendTicketParam(url, issueKey) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('jiratack_ticket', issueKey);
    return parsed.toString();
  } catch (e) {
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}jiratack_ticket=${encodeURIComponent(issueKey)}`;
  }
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

/**
 * The newest screenshot is the superseding one with the highest filename
 * timestamp (D33). Old attachments are never deleted, so ordering cannot rely
 * on the list order Jira returns. Tickets created before D33 have a single
 * `jiratack-<key>.<ext>` file, which falls back to the newest image by creation
 * time.
 */
function newestScreenshot(attachments, issueKey) {
  const images = (Array.isArray(attachments) ? attachments : [])
    .filter((item) => item && item.id && typeof item.mimeType === 'string' && item.mimeType.startsWith('image/'));

  let superseding = null;
  let supersedingAt = -1;

  images.forEach((image) => {
    const stamped = screenshotTimestamp(image.filename, issueKey);
    if (stamped === null) return;
    if (stamped > supersedingAt) {
      superseding = image;
      supersedingAt = stamped;
    }
  });

  return superseding;
}

async function loadScreenshot(attachments, issueKey) {
  const image = newestScreenshot(attachments, issueKey);
  if (!image) return null;

  try {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/attachment/content/${image.id}`,
    );
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    const mimeType = image.mimeType || 'image/png';
    return {
      filename: image.filename || null,
      mimeType,
      dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
    };
  } catch (e) {
    return null;
  }
}

async function loadRelatedTickets(issueKey, canvasId, url) {
  const empty = { tickets: [], truncated: false };
  // Canvas identity is the key (D42/D93). A label is a display value and is
  // never matched: a rename used to break every related-ticket list.
  if (!url || !canvasId) return empty;
  const results = [];
  let nextPageToken = null;
  let scanned = 0;
  let truncated = false;

  try {
    do {
      const body = {
        jql: 'labels = "jiratack" ORDER BY created ASC',
        fields: ['summary', 'status', 'issuetype'],
        properties: [METADATA_PROPERTY_KEY],
        maxResults: 100,
      };
      if (nextPageToken) body.nextPageToken = nextPageToken;

      const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) break;

      const data = await res.json();
      const issues = (data && data.issues) || [];
      nextPageToken = data && !data.isLast ? data.nextPageToken : null;
      scanned += issues.length;

      for (const issue of issues) {
        if (issue.key === issueKey) continue;
        const metadata = metadataFromIssue(issue);
        if (!metadata) continue;
        if (metadata.pin.canvasId !== canvasId) continue;
        // Stored URLs keep their query now, so compare page identity rather than
        // raw strings — otherwise page 1 and page 2 of the same URL stop relating.
        if (!url || normalizeUrl(metadata.pin.url) !== normalizeUrl(url)) continue;
        const fields = issue.fields || {};
        results.push({
          key: issue.key,
          summary: fields.summary || '',
          status: { name: (fields.status && fields.status.name) || '' },
          issueType: { name: (fields.issuetype && fields.issuetype.name) || '' },
        });
        if (results.length >= MAX_RELATED) {
          return { tickets: results, truncated: true };
        }
      }

      if (!nextPageToken || issues.length === 0) break;
    } while (scanned < MAX_SCANNED);
    truncated = scanned >= MAX_SCANNED && Boolean(nextPageToken);
  } catch (e) {
    return { tickets: results, truncated };
  }

  return { tickets: results, truncated };
}

export async function issuePanelData(context, payload) {
  const issueKey = payload && payload.issueKey;
  if (typeof issueKey !== 'string' || issueKey.length === 0) {
    return errorResult('BAD_REQUEST', 'issueKey is required.');
  }

  let issue;
  try {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,status,issuetype,attachment,project`,
    );
    if (!res.ok) {
      if (res.status === 404 || res.status === 403) {
        return errorResult('NOT_FOUND', 'Issue not found.');
      }
      return errorResult('INTERNAL', `Failed to read issue with HTTP ${res.status}.`);
    }
    issue = await res.json();
  } catch (e) {
    return internalError(e, 'issuePanelData');
  }

  // The viewer's issue read above is the permission gate. Only then may the
  // app-identity metadata lookup run: metadata carries guest name/email and
  // must not be readable for issues the viewer cannot browse.
  const metadataResult = await readMetadataBySearch(issueKey);
  if (metadataResult.lookupFailed) {
    return errorResult('INTERNAL', 'Could not load this ticket from Jira right now.');
  }
  const metadata = metadataResult.metadata;
  if (!metadata) {
    return { ok: true, data: { isJiraTack: false } };
  }

  const issueFields = (issue && issue.fields) || {};
  const canvasName = metadata.pin.canvas;
  const canvasId = metadata.pin.canvasId;
  const url = metadata.pin.url;

  const screenshot = await loadScreenshot(issueFields.attachment, issueKey);
  const related = await loadRelatedTickets(issueKey, canvasId, url);
  return {
    ok: true,
    data: {
      isJiraTack: true,
      canvasName,
      url,
      guest: metadata.guest || null,
      pin: metadata.pin,
      textChange: metadata.textChange || null,
      screenshot,
      relatedTickets: related.tickets,
      relatedTicketsTruncated: related.truncated,
      deepLink: appendTicketParam(url, issueKey),
      jiraBaseUrl: await fetchJiraBaseUrl(),
    },
  };
}

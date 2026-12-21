import api, { route } from '@forge/api';
import { loadCanvasRecords } from './canvasRegistry.js';
import { METADATA_PROPERTY_KEY, metadataFromIssue } from './metadata.js';
import { normalizeUrl } from '../shared/urlNormalize.js';

/**
 * Canvas pages for a guest's canvas access list.
 *
 * The launcher learns each canvas's pages from its tickets and the canvas's
 * stored targetUrl. Guests carry a snapshot of their permitted canvases, so the
 * same facts (root target + represented page URLs) are attached there too:
 * selecting a canvas opens its root unless the guest is already on one of its
 * pages. Failures are best-effort — an access list without URLs still works,
 * it just stays on the current page.
 */

const PAGE_SIZE = 100;
const MAX_TICKETS = 2000;

function cleanUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  const normalized = normalizeUrl(value);
  return /^https?:\/\//i.test(normalized) ? normalized : null;
}

async function loadPageUrls(keys) {
  const wanted = new Set((Array.isArray(keys) ? keys : []).filter(Boolean));
  const byKey = new Map();
  if (wanted.size === 0) return byKey;
  let nextPageToken = null;
  let fetched = 0;
  try {
    do {
      const body = {
        jql: 'labels = "jiratack" ORDER BY created DESC',
        fields: ['project'],
        properties: [METADATA_PROPERTY_KEY],
        maxResults: PAGE_SIZE,
      };
      if (nextPageToken) body.nextPageToken = nextPageToken;
      const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) break;
      const data = await res.json();
      const issues = (data && data.issues) || [];
      for (const issue of issues) {
        const metadata = metadataFromIssue(issue);
        if (!metadata || !metadata.pin) continue;
        const canvasKey = metadata.pin.canvasId;
        if (!wanted.has(canvasKey)) continue;
        const url = cleanUrl(metadata.pin.url);
        if (!url) continue;
        if (!byKey.has(canvasKey)) byKey.set(canvasKey, new Set());
        byKey.get(canvasKey).add(url);
      }
      fetched += issues.length;
      nextPageToken = data && !data.isLast ? data.nextPageToken : null;
      if (!nextPageToken || issues.length === 0) break;
    } while (fetched < MAX_TICKETS);
  } catch (e) {
    // A missing page list only means "stay on the current page" rather than
    // blocking the guest from opening the canvas at all.
  }
  return byKey;
}

export async function enrichCanvasAccess(canvasAccess) {
  const list = (Array.isArray(canvasAccess) ? canvasAccess : [])
    .filter((item) => item && typeof item.key === 'string' && item.key)
    .map((item) => ({
      key: item.key,
      name: typeof item.name === 'string' ? item.name : item.key,
      targetUrl: cleanUrl(item.targetUrl),
      urls: Array.isArray(item.urls)
        ? item.urls.map(cleanUrl).filter(Boolean)
        : [],
    }));
  if (list.length === 0) return [];

  let records = new Map();
  try {
    records = await loadCanvasRecords();
  } catch (e) {
    records = new Map();
  }

  const needsPages = list.some((item) => item.urls.length === 0);
  const pageUrls = needsPages ? await loadPageUrls(list.map((item) => item.key)) : new Map();

  return list.map((item) => {
    const record = records.get(item.key) || null;
    const recordTarget = cleanUrl(record && record.targetUrl);
    const found = pageUrls.get(item.key) ? Array.from(pageUrls.get(item.key)) : [];
    const urls = [];
    const add = (value) => {
      const safe = cleanUrl(value);
      if (safe && !urls.includes(safe)) urls.push(safe);
    };
    // The stored target is the canonical root, so it leads the list.
    add(item.targetUrl);
    add(recordTarget);
    item.urls.forEach(add);
    found.forEach(add);
    const targetUrl = urls[0] || null;
    const out = { key: item.key, name: item.name };
    if (targetUrl) out.targetUrl = targetUrl;
    if (urls.length > 0) out.urls = urls;
    return out;
  });
}

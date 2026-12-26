import api, { route } from '@forge/api';
import { kvsGet, kvsSet } from './kvs.js';

const BASE_URL_CACHE_KEY = 'jiraBaseUrlCache';
const BASE_URL_TTL_MS = 24 * 60 * 60 * 1000;

async function requestJiraBaseUrl(asApp) {
  try {
    const requester = asApp ? api.asApp() : api.asUser();
    const res = await requester.requestJira(route`/rest/api/3/serverInfo`);
    if (res.ok) {
      const data = await res.json();
      return { ok: true, baseUrl: data && data.baseUrl ? data.baseUrl : null };
    }
  } catch (e) {
    // Treat an unavailable serverInfo as unknown; callers already render without it.
  }
  return { ok: false, baseUrl: null };
}

/** Uncached serverInfo read as the current user. */
export async function fetchJiraBaseUrl() {
  return (await requestJiraBaseUrl(false)).baseUrl;
}

/** Dashboard read cached in KVS for 24 hours. */
export async function fetchCachedJiraBaseUrl() {
  try {
    const cached = await kvsGet(BASE_URL_CACHE_KEY);
    if (cached && cached.at && Date.now() - cached.at < BASE_URL_TTL_MS) {
      return cached.baseUrl || null;
    }
  } catch (e) {
    // Fall through to the live call.
  }
  const { ok, baseUrl } = await requestJiraBaseUrl(false);
  if (!ok) return null;
  try {
    await kvsSet(BASE_URL_CACHE_KEY, { at: Date.now(), baseUrl });
  } catch (e) {
    // Caching the base URL is an optimisation.
  }
  return baseUrl;
}

let cachedAppBaseUrl = null;

/** exchangeToken's asApp read, remembered for the life of the container. */
export async function fetchAppJiraBaseUrl() {
  if (cachedAppBaseUrl) return cachedAppBaseUrl;
  const { ok, baseUrl } = await requestJiraBaseUrl(true);
  if (ok) cachedAppBaseUrl = baseUrl;
  return cachedAppBaseUrl;
}

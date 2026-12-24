import api, { route } from '@forge/api';
import { readDisplayName, writeDisplayName } from './displayNameCache.js';

/**
 * Sponsor contact details for a guest invitation (D29).
 *
 * Jira privacy often hides `emailAddress` at issuance. Resolve the sponsor's
 * current profile on read for responses that show it; never write it back into
 * the invitation from a read path. The invitation is authoritative for state
 * and access — rewriting it from a stale snapshot could resurrect a concurrent
 * revoke or pause (S1-02).
 */
const MAX_CACHE = 200;
const cache = new Map();

function cacheGet(accountId) {
  if (!cache.has(accountId)) return null;
  const value = cache.get(accountId);
  cache.delete(accountId);
  cache.set(accountId, value);
  return value;
}

function cachePut(accountId, profile) {
  if (cache.has(accountId)) cache.delete(accountId);
  cache.set(accountId, profile);
  if (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function resetSponsorProfileCache() {
  cache.clear();
}

export async function resolveSponsorProfile(accountId) {
  const id = typeof accountId === 'string' ? accountId.trim() : '';
  if (!id) return { displayName: null, emailAddress: null };
  const cached = cacheGet(id);
  if (cached) return cached;
  const nameHit = readDisplayName(id);
  let profile = null;
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${id}`);
    if (res.ok) {
      const data = await res.json();
      profile = {
        displayName: (data && data.displayName) || null,
        emailAddress: (data && data.emailAddress) || null,
      };
    }
  } catch (e) {
    profile = null;
  }
  if (!profile) {
    return { displayName: nameHit.hit ? nameHit.name : null, emailAddress: null };
  }
  if (profile.displayName) writeDisplayName(id, profile.displayName);
  cachePut(id, profile);
  return profile;
}

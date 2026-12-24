import crypto from 'crypto';
import { kvsGet, kvsSet } from './kvs.js';
import { getUsageInstallId } from './usage.js';

const KEY = 'installationConfig';
const MUTATE_ATTEMPTS = 3;

// Function-memory cache: one entry per installation, 30 seconds. KVS is
// namespaced per installation by the platform, so the cache MUST be keyed by
// installation id — an unkeyed entry would serve one site's config to another
// when a container is reused. Outside a usage context (scripts, resolvers,
// tests) there is no install id and reads go straight through.
const CACHE_TTL_MS = 30 * 1000;
const CACHE_MAX_INSTALLS = 100;
const cache = new Map();

export function resetConfigCache() {
  cache.clear();
}

function cacheGet(installId) {
  if (!installId) return null;
  const hit = cache.get(installId);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    cache.delete(installId);
    return null;
  }
  return { ...hit.config };
}

function cachePut(installId, config) {
  if (!installId) return;
  if (cache.size >= CACHE_MAX_INSTALLS && !cache.has(installId)) {
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= Date.now()) cache.delete(key);
    }
    if (cache.size >= CACHE_MAX_INSTALLS) cache.clear();
  }
  cache.set(installId, { config: { ...config }, expiresAt: Date.now() + CACHE_TTL_MS });
}

const DEFAULT_CONFIG = {
  viewPermissionMode: 'per_user_projects',
  projects: {},
  // Archived state lives on the canvas record. Only deletion needs a tombstone,
  // because the record is gone while its tickets remain in Jira.
  deletedCanvasKeys: [],
  // Admin-chosen host project for canvas tickets (canvas-tickets plan).
  // Empty means canvas tickets are not created yet.
  canvasTicketProject: '',
  // Extension publication URLs (D43). Empty until the listings exist.
  chromeStoreUrl: '',
  firefoxXpiUrl: '',
  // QA pack availability (D51, D144). Stands in for the edition check until
  // App Editions exist. The allowlist is the only grant; empty means nobody.
  qaPackEnabled: false,
  qaAllowedUsers: [],
  // Languages the installation has installed permanently (D94). Codes only:
  // the dictionary bytes are fetched from the free catalogue, never stored.
  qaInstalledLanguages: [],
  configVersion: '',
  updatedAt: 0,
  schemaVersion: 1,
};

function computeConfigVersion(config) {
  const canonical = JSON.stringify({
    projects: config.projects || {},
    viewPermissionMode: config.viewPermissionMode,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * A KVS failure is deliberately distinguishable from "no config yet".
 * Returning defaults on a read error used to let the next write persist
 * defaults over the real configuration.
 */
export async function getInstallationConfig() {
  const installId = getUsageInstallId();
  const hit = cacheGet(installId);
  if (hit) return hit;
  const fresh = await readConfig();
  cachePut(installId, fresh);
  return fresh;
}

async function readConfig() {
  let existing;
  try {
    existing = await kvsGet(KEY);
  } catch (e) {    console.error('[JiraTack] Failed to read installation config:', e && e.message ? e.message : e);
    throw new Error('Installation config is unavailable.');
  }
  if (!existing) {
    return { ...DEFAULT_CONFIG, updatedAt: Date.now() };
  }
  return { ...DEFAULT_CONFIG, ...existing };
}

export async function setInstallationConfig(config) {
  const next = { ...DEFAULT_CONFIG, ...config };
  next.configVersion = computeConfigVersion(next);
  next.updatedAt = Date.now();
  if (!next.schemaVersion) next.schemaVersion = 1;
  await kvsSet(KEY, next);
  // The write is the invalidation: the cached copy is replaced, not dropped,
  // so a concurrent admin edit in the same container sees the newest write.
  cachePut(getUsageInstallId(), next);
  return next;
}

function cloneForMutation(config) {
  return {
    ...config,
    projects: { ...(config.projects || {}) },
    qaAllowedUsers: Array.isArray(config.qaAllowedUsers)
      ? config.qaAllowedUsers.map((entry) => ({ ...entry }))
      : [],
    deletedCanvasKeys: Array.isArray(config.deletedCanvasKeys) ? [...config.deletedCanvasKeys] : [],
  };
}

/**
 * Read the config and write the mutation back in one narrow window instead of
 * round-tripping a whole blob through the client. This shrinks the
 * read-modify-write race to milliseconds; true compare-and-set (KVS versions)
 * is tracked as follow-up work in the security review.
 */
export async function mutateInstallationConfig(mutator, attempts) {
  const max = typeof attempts === 'number' && attempts > 0 ? attempts : MUTATE_ATTEMPTS;
  let lastError = null;

  for (let attempt = 0; attempt < max; attempt += 1) {
    // Fresh read, never the cache: the mutation window must stay narrow or a
    // cached copy lets a concurrent admin edit get clobbered on write.
    const current = await readConfig();
    const draft = cloneForMutation(current);
    const proposed = await mutator(draft);
    try {
      return await setInstallationConfig(proposed);
    } catch (e) {
      lastError = e;
      console.error('[JiraTack] Config write failed, retrying:', attempt + 1, e && e.message ? e.message : e);
    }
  }

  throw lastError || new Error('Failed to update installation config.');
}

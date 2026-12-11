import crypto from 'node:crypto';
import { kvsGet, kvsSet, kvsQueryAll, kvsDelete } from './kvs.js';
import { normaliseCanvasName } from './canvasNames.js';
import { withLock } from './kvsLock.js';

/**
 * Canvas registry (D42).
 *
 * A canvas is identified by its **key** — the seed ticket's key (`KAN-123`)
 * when there is one, otherwise a generated `c-xxxxxxxx`. The name is a label:
 * it changes on rename, it is never used to resolve a record, and it is only
 * compared when refusing a duplicate label.
 *
 *   canvas:<key> → { key, name, names, folder, createdAt, createdBy, archived }
 *
 * Ticket metadata keeps `pin.canvas` (the label at capture time, for humans)
 * and `pin.canvasId` (the key, the identity).
 */

const RECORD_PREFIX = 'canvas:';
const RECORD_VERSION = 1;

// Card previews are data URLs (~40–90 KB each), so they cannot ride in the
// dashboard summary cache without risking the KVS document limit. They live in
// their own installation-level document, keyed by a stamp that changes whenever
// a preview is written or cleared.
const PREVIEW_STAMP_KEY = 'canvasPreviewStamp';
const PREVIEW_CACHE_KEY = 'canvasPreviewCache';
const PREVIEW_CACHE_MAX_CHARS = 120000;

// The launcher rebuilds the registry on every open (up to 140 KVS queries at the
// caps). Records are small once the preview payload is stripped, so the launch
// list can be served from one stamped document instead.
const REGISTRY_STAMP_KEY = 'canvasRegistryStamp';
const REGISTRY_CACHE_KEY = 'canvasRegistryCache';
const REGISTRY_CACHE_MAX_CHARS = 120000;

/**
 * A stamp is opaque and unique per write. A millisecond timestamp is not:
 * two writes in the same millisecond produced the same stamp, so the cached
 * launcher snapshot looked current and a new canvas stayed invisible.
 */
function newStamp() {
  return `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

/** Changes whenever a canvas record is written or deleted. */
export async function readRegistryStamp() {
  try {
    const value = await kvsGet(REGISTRY_STAMP_KEY);
    return typeof value === 'string' ? value : '';
  } catch (e) {
    return '';
  }
}

/**
 * Force the launcher snapshot to rebuild. Registry writes bump the stamp
 * themselves; this exists for repairs that touch the name index only.
 */
export async function invalidateRegistrySnapshot() {
  await bumpRegistryStamp();
}

async function bumpRegistryStamp() {
  try {
    await kvsSet(REGISTRY_STAMP_KEY, newStamp());
  } catch (e) {
    // A stale launcher cache only delays a new canvas by one open.
  }
}

/**
 * The launcher's registry, stripped of preview data and filed under a stamp.
 * Returns `{ records: Map }`, or null when absent, stale, or too large to have
 * been cached.
 */
export async function loadRegistrySnapshot() {
  try {
    const cached = await kvsGet(REGISTRY_CACHE_KEY);
    if (!cached || !Array.isArray(cached.records)) return null;
    const stamp = await readRegistryStamp();
    if (cached.stamp !== stamp) return null;
    return {
      records: new Map(cached.records.map((record) => [record.key, record])),
    };
  } catch (e) {
    return null;
  }
}

export async function saveRegistrySnapshot(records) {
  const stamp = await readRegistryStamp();
  const payload = {
    stamp,
    records: [...records.values()].map((record) => ({
      key: record.key,
      name: record.name,
      names: Array.isArray(record.names) ? record.names : [record.name],
      folder: record.folder || null,
      archived: record.archived === true,
    })),
  };
  try {
    if (JSON.stringify(payload).length > REGISTRY_CACHE_MAX_CHARS) {
      await kvsDelete(REGISTRY_CACHE_KEY);
      return false;
    }
    await kvsSet(REGISTRY_CACHE_KEY, payload);
    return true;
  } catch (e) {
    return false;
  }
}

/** Changes whenever any canvas preview is written or cleared. */
export async function readPreviewStamp() {
  try {
    const value = await kvsGet(PREVIEW_STAMP_KEY);
    return typeof value === 'string' ? value : '';
  } catch (e) {
    return '';
  }
}

async function bumpPreviewStamp() {
  const next = newStamp();
  try {
    await kvsSet(PREVIEW_STAMP_KEY, next);
  } catch (e) {
    // The stamp is an optimisation: a stale cache only delays a new preview.
  }
  return next;
}

/** The cached `{ key: dataUrl }` map, or null when absent. */
export async function loadPreviewCache() {
  try {
    const value = await kvsGet(PREVIEW_CACHE_KEY);
    if (!value || typeof value !== 'object' || !value.previews) return null;
    return value;
  } catch (e) {
    return null;
  }
}

/**
 * Cache the preview map, but only while it comfortably fits a KVS document.
 * A larger install falls back to reading the records, which is slower but never
 * wrong — the alternative is a cache write that fails on every request.
 */
export async function savePreviewCache(previews, stamp) {
  const payload = { stamp, previews };
  try {
    if (JSON.stringify(payload).length > PREVIEW_CACHE_MAX_CHARS) {
      await kvsDelete(PREVIEW_CACHE_KEY);
      return false;
    }
    await kvsSet(PREVIEW_CACHE_KEY, payload);
    return true;
  } catch (e) {
    return false;
  }
}

export { normaliseCanvasName };

export function generatedCanvasKey(name) {
  const digest = crypto.createHash('sha1').update(String(name)).digest('hex');
  return `c-${digest.slice(0, 8)}`;
}

export function canvasRecordKey(key) {
  return `${RECORD_PREFIX}${key}`;
}

/**
 * The index key is built from a KVS-safe suffix, not the raw name: names are
 * free text and characters such as `+` are rejected by the store, which is how
 * a canvas silently ended up with no index row.
 */
export async function readCanvasRecord(key) {
  if (!key) return null;
  try {
    const record = await kvsGet(canvasRecordKey(key));
    if (!record || typeof record !== 'object' || !record.key) return null;
    return {
      ...record,
      names: Array.isArray(record.names) ? record.names : [record.name],
    };
  } catch (e) {
    return null;
  }
}

async function writeCanvasRecord(record) {
  const names = Array.from(new Set(
    [record.name, ...(Array.isArray(record.names) ? record.names : [])]
      .map((name) => String(name || '').trim())
      .filter(Boolean),
  ));
  const next = {
    ...record,
    version: RECORD_VERSION,
    name: String(record.name || '').trim(),
    names,
  };
  await kvsSet(canvasRecordKey(next.key), next);
  await bumpRegistryStamp();
  return next;
}

/** The record for a name, creating one if this name has never been seen. */
export async function ensureCanvasRecord({ name, seedKey, createdBy, folder, targetUrl } = {}) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return null;

  const key = String(seedKey || '').trim() || generatedCanvasKey(trimmed);

  // The key is the identity: if a record already exists there, it is this
  // canvas, whatever label was passed.
  const existingAtKey = await readCanvasRecord(key);
  if (existingAtKey) return { record: existingAtKey, created: false };

  const record = {
    version: RECORD_VERSION,
    key,
    name: trimmed,
    names: [trimmed],
    folder: folder || null,
    // The page this canvas was created for. `Open canvas` uses it instead of
    // guessing from the ticket list; null when the canvas had no URL.
    targetUrl: typeof targetUrl === 'string' && targetUrl ? targetUrl : null,
    createdAt: Date.now(),
    createdBy: createdBy || null,
    archived: false,
  };
  try {
    const written = await writeCanvasRecord(record);
    return { record: written, created: true };
  } catch (e) {
    return { record, created: true };
  }
}

/** The key of the live canvas carrying this label, or null. */
export async function findCanvasKeyByLabel(name) {
  const target = normaliseCanvasName(name);
  if (!target) return null;
  const records = await loadCanvasRecords();
  const match = [...records.values()].find((candidate) => (
    candidate
    && candidate.archived !== true
    && normaliseCanvasName(candidate.name) === target
  ));
  return match ? match.key : null;
}

/**
 * Read-modify-write one canvas record under a per-record lock (D106).
 *
 * Every setter below used to read the record and write it back; two writers
 * touching different fields of the same canvas lost one of the changes. `mutate`
 * returns the next record, or `null` to make no change (so a no-op does not
 * bump the preview/registry stamps).
 */
export async function updateCanvasRecordResult(key, mutate) {
  if (!key) return { status: 'missing', record: null };
  const outcome = await withLock(`canvasRecord:${key}`, async () => {
    const record = await readCanvasRecord(key);
    if (!record) return { status: 'missing', record: null };
    const next = await mutate(record);
    if (!next) return { status: 'unchanged', record };
    return { status: 'written', record: await writeCanvasRecord(next) };
  });
  if (!outcome.locked) return { status: 'busy', record: null };
  return outcome.value;
}

export async function updateCanvasRecord(key, mutate) {
  const result = await updateCanvasRecordResult(key, mutate);
  return result.status === 'written' ? result.record : null;
}

/** Rename the label. Historical names stay indexed. */
export async function renameCanvasRecord(key, newName) {
  const record = await readCanvasRecord(key);
  if (!record) return { ok: false, reason: 'NOT_FOUND' };

  const trimmed = String(newName || '').trim();
  if (!trimmed) return { ok: false, reason: 'BAD_NAME' };

  // The clash scan is against *other* records, so a per-record lock is not
  // enough: two canvases renaming to one label would each pass. The label is
  // the contended resource, so it is locked first, then the record.
  // A canvas name is free text (`Shopify + Example.com`), and `+` is not a
  // legal KVS key character, so the label lock is keyed by its hash.
  const labelKey = crypto.createHash('sha1').update(normaliseCanvasName(trimmed)).digest('hex');
  // The label lock is held across a full registry scan, so its lease is longer
  // than the default: a scan at the caps is up to 40 KVS pages (D106).
  const outcome = await withLock(`canvasName:${labelKey}`, async () => withLock(`canvasRecord:${key}`, async () => {
    const fresh = await readCanvasRecord(key);
    if (!fresh) return { failed: { ok: false, reason: 'NOT_FOUND' } };
    try {
      const records = await loadCanvasRecords();
      // Compare with the same normalisation the lock key uses, so labels that
      // differ only in case or internal whitespace are the same label.
      const wanted = normaliseCanvasName(trimmed);
      const clash = [...records.values()].find((candidate) => (
        candidate.key !== key && normaliseCanvasName(candidate.name) === wanted
      ));
      if (clash) return { failed: { ok: false, reason: 'NAME_TAKEN', owner: clash.key } };
    } catch (e) {
      // Proceed; a duplicate label is recoverable, a failed rename is not.
    }
    return { written: await writeCanvasRecord({ ...fresh, name: trimmed }) };
  }, { ttlSeconds: 30 }));
  if (!outcome.locked || !outcome.value) return { ok: false, reason: 'BUSY' };
  if (!outcome.value.locked || !outcome.value.value) return { ok: false, reason: 'BUSY' };
  if (outcome.value.value.failed) return outcome.value.value.failed;
  return { ok: true, record: outcome.value.value.written };
}

export async function setCanvasFolder(key, folder) {
  return updateCanvasRecord(key, (record) => ({ ...record, folder: folder || null }));
}

/**
 * Attach one shared style guide (D91). Setting `null` detaches; there is no
 * inline guide and no fallback, so a detached canvas has none.
 */
export async function setCanvasStyleGuideId(key, styleGuideId) {
  return updateCanvasRecord(key, (record) => ({ ...record, styleGuideId: styleGuideId || null }));
}

/**
 * QA ignore list for a canvas (Q17): brand names, product names and values the
 * team has agreed are correct. Shared config, not a reviewer decision — a brand
 * name is a fact about the client, not an opinion — so it lives on the record
 * next to the style guide.
 */
export async function setCanvasIgnoreList(key, terms) {
  return updateCanvasRecord(key, (record) => ({ ...record, qaIgnore: cleanIgnoreTerms(terms) }));
}

/** The shared cleaning rule for the ignore list. */
export function cleanIgnoreTerms(terms) {
  return (Array.isArray(terms) ? terms : [])
    .map((entry) => {
      if (typeof entry === 'string') return { term: entry, by: null, at: null };
      if (entry && typeof entry.term === 'string') {
        return {
          term: entry.term,
          by: typeof entry.by === 'string' ? entry.by : null,
          at: typeof entry.at === 'string' ? entry.at : null,
        };
      }
      return null;
    })
    .filter(Boolean)
    .map((entry) => ({ ...entry, term: entry.term.trim().slice(0, 80) }))
    .filter((entry) => entry.term.length > 0)
    .slice(0, 300);
}

/** The canvas card preview lives on the record, so clearing cannot miss a key. */export async function setCanvasThumbnail(key, dataUrl) {
  const written = await updateCanvasRecord(key, (record) => {
    const next = {
      ...record,
      thumbnail: dataUrl,
      thumbnailAt: Date.now(),
      thumbnailVersion: 2,
    };
    delete next.thumbnailNote;
    return next;
  });
  if (written) await bumpPreviewStamp();
  return written;
}

/**
 * Pre-5.72 builds kept the card preview in its own KVS key. The record is the
 * only home now, so adopt whatever is still there and delete the old key: one
 * generation, nothing lost, and no read of the old key ever again.
 */

/** Why a canvas has no preview, so the dashboard can say rather than guess. */
export async function setCanvasThumbnailNote(key, note) {
  return updateCanvasRecord(key, (record) => {
    const next = { ...record };
    if (note) next.thumbnailNote = String(note).slice(0, 200);
    else delete next.thumbnailNote;
    return next;
  });
}

export async function clearCanvasThumbnailResult(key) {
  const result = await updateCanvasRecordResult(key, (record) => {
    const next = { ...record };
    delete next.thumbnail;
    delete next.thumbnailAt;
    delete next.thumbnailVersion;
    delete next.thumbnailNote;
    return next;
  });
  if (result.status === 'written') await bumpPreviewStamp();
  return result;
}

export async function clearCanvasThumbnail(key) {
  const result = await clearCanvasThumbnailResult(key);
  return result.status === 'written' ? result.record : null;
}

export async function setCanvasArchived(key, archived) {
  return updateCanvasRecord(key, (record) => ({ ...record, archived: archived === true }));
}

export async function deleteCanvasRecord(key) {
  if (!key) return;
  try {
    await kvsDelete(canvasRecordKey(key));
    // Name index entries are left in place: deleting them could make a
    // recreated canvas adopt old tickets silently.
    await bumpRegistryStamp();
    await bumpPreviewStamp();
  } catch (e) {
    // ignore
  }
}

/**
 * All records, one paged query. A failed read throws: an empty map is not
 * "no canvases", and consumers must say the registry is unavailable instead of
 * showing a list where every ticket looks unattributable.
 */
export async function loadCanvasRecords({ max = 2000 } = {}) {
  const map = new Map();
  const entries = await kvsQueryAll(RECORD_PREFIX, { max, pageSize: 50 });
  entries.forEach((row) => {
    const record = row && row.value;
    if (!record || !record.key) return;
    map.set(record.key, {
      ...record,
      names: Array.isArray(record.names) ? record.names : [record.name],
    });
  });
  return map;
}

/** Normalised name → key, one paged query. */

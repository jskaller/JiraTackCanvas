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
// their own installation-level document, patched per canvas when a preview is
// written or cleared, so a dashboard read never has to rebuild it (D110).
const PREVIEW_CACHE_KEY = 'canvasPreviewCache';
// The preview map is one document shared by every canvas, so it is written
// under a lock: a thumbnail write patches one entry while a cold dashboard
// builds the whole map, and neither may clobber the other (D110).
const PREVIEW_CACHE_LOCK = 'canvasPreviewCacheLock';
const PREVIEW_CACHE_MAX_CHARS = 120000;
// The map carries its own `at` and is served for the dashboard summary's hour
// (D95), checked on read rather than trusted to the KVS TTL (D108). The hour is
// the last-resort recovery: a capture that finds nothing to patch writes the
// rebuild marker below, and a patch that cannot be applied deletes the map, so
// this bound only has to cover a failure of both.
const PREVIEW_CACHE_TTL_MINUTES = 60;
const PREVIEW_CACHE_TTL_MS = PREVIEW_CACHE_TTL_MINUTES * 60 * 1000;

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

/**
 * The cached map, a rebuild marker, or null when there is nothing to serve.
 *
 * `{ rebuild: true }` is the tombstone a capture writes when it finds no map to
 * patch: it says "a preview is newer than any map", so the next read rebuilds
 * from the records instead of serving a map that is missing an entry. Without
 * it a capture landing during a cold build would be invisible until the hour
 * bound, and indefinitely on an install that keeps patching the map.
 */
export async function loadPreviewCache() {
  try {
    const value = await kvsGet(PREVIEW_CACHE_KEY);
    if (!value || typeof value !== 'object') return null;
    if (value.rebuild === true) return { rebuild: true };
    if (!value.previews) return null;
    // Same rule as the dashboard summary and the epic totals: the age is the
    // truth, because expired KVS values can still be read (D108).
    if (!Number.isFinite(value.at) || Date.now() - value.at >= PREVIEW_CACHE_TTL_MS) return null;
    return { previews: value.previews };
  } catch (e) {
    // Unreadable is not absent: a caller that treated a failed read as "no map"
    // would write its older copy over a fresher one (RA-3).
    return { failed: true };
  }
}

/**
 * Mark the map as older than a preview. Written when a capture has no map to
 * patch; every later read rebuilds once, so the capture cannot be stranded.
 */
async function markPreviewCacheStale() {
  try {
    await kvsSet(PREVIEW_CACHE_KEY, { rebuild: true }, { ttl: { value: PREVIEW_CACHE_TTL_MINUTES, unit: 'MINUTES' } });
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Drop the rebuild marker before reading the records, so the build that follows
 * covers every capture that preceded it. A capture that lands afterwards writes
 * a fresh marker, and `ensurePreviewCache` then refuses to overwrite it.
 */
export async function clearPreviewMarker() {
  try {
    const value = await kvsGet(PREVIEW_CACHE_KEY);
    if (value && value.rebuild === true) await kvsDelete(PREVIEW_CACHE_KEY);
  } catch (e) {
    // The marker or the hour bound still forces a rebuild.
  }
}

/**
 * Write the whole preview map when there is no cache, and return the map a
 * dashboard should render.
 *
 * A thumbnail write patches its own entry instead of invalidating the document
 * (see `setPreviewEntry`), so a cache that appeared while this request was
 * computing is fresher than what was computed here and wins. The records are
 * read only when there is no map, or when a marker says a capture outran the
 * read that built this one — in which case the caller retries with fresh ones.
 */
export async function ensurePreviewCache(previews) {
  const computed = previews && typeof previews === 'object' ? previews : {};
  let outcome;
  try {
    outcome = await withLock(PREVIEW_CACHE_LOCK, async () => {
    const existing = await loadPreviewCache();
    if (existing && existing.failed) {
      // Cannot tell what is stored: do not write over it. The caller renders
      // the map it computed from the records; the next view reads again.
      console.error('[JiraTack] preview cache unreadable; not overwriting it');
      return { previews: computed, rebuild: false };
    }
    if (existing && existing.rebuild) {
      // A capture outran the records this build read. Leave the marker in place
      // and tell the caller: it clears the marker, reads the records again and
      // calls back, and the two steps are serialised by this lock, so a map can
      // never be written over a capture that is not in it.
      return { previews: computed, rebuild: true };
    }
    if (existing) return { previews: existing.previews, rebuild: false };
    const payload = { at: Date.now(), previews: computed };
    try {
      if (JSON.stringify(payload).length > PREVIEW_CACHE_MAX_CHARS) {
        await kvsDelete(PREVIEW_CACHE_KEY);
        return { previews: computed, rebuild: false };
      }
      await kvsSet(PREVIEW_CACHE_KEY, payload, { ttl: { value: PREVIEW_CACHE_TTL_MINUTES, unit: 'MINUTES' } });
      return { previews: computed, rebuild: false };
    } catch (e) {
      return { previews: computed, rebuild: false };
    }
    });
  } catch (e) {
    // The store rejected the lock itself (not contention): degrade like a lock
    // miss. The caller already holds a correct map.
    console.error('[JiraTack] preview cache lock failed:', e && e.message ? e.message : e);
    return { previews: computed, rebuild: false };
  }
  // A lock miss is not a failure: the caller already has a correct map.
  if (!outcome.locked) return { previews: computed, rebuild: false };
  return outcome.value || { previews: computed, rebuild: false };
}

/**
 * `readCanvasRecord` answers null for both "no such record" and "could not read
 * it". The preview patch needs the difference: an unreadable record must ask for
 * a rebuild, not look like a canvas whose preview was cleared.
 */
async function readCanvasRecordForPatch(key) {
  try {
    const record = await kvsGet(canvasRecordKey(key));
    if (!record || typeof record !== 'object' || !record.key) return { record: null };
    return { record };
  } catch (e) {
    return { failed: true };
  }
}

/**
 * Patch one entry so a write or clear is visible without rebuilding the map.
 *
 * A patch that cannot be applied — no map, an unreadable record, a failed write
 * or a lock that will not come — asks for a rebuild instead of leaving a stale
 * entry behind: the marker when it can be written, otherwise the map is deleted
 * under the lock, and a plain delete is the fallback for a store that refuses
 * writes. Trading one scan for a silently wrong preview is the same choice the
 * lock-miss paths make elsewhere (D106, D110).
 */
async function setPreviewEntry(key, thumbnail) {
  if (!key) return false;
  let outcome;
  try {
    outcome = await withLock(PREVIEW_CACHE_LOCK, async () => {
    const existing = await loadPreviewCache();
    // No map, an unreadable one, an aged one, or a marker already saying "a
    // preview is newer": record that a rebuild is due, so this capture is not
    // lost. A marker replaces the map; the next view rebuilds it from records.
    if (!existing || existing.failed || existing.rebuild) {
      return markPreviewCacheStale();
    }

    // The record is the source of truth, and this patch runs after the record
    // lock was released — so a newer capture of the same canvas may already own
    // the record. Writing our (older) value would leave the card showing it
    // until the next write, which on a busy install can be never. Only write a
    // value the record still holds; the two orders then converge on the record.
    const read = await readCanvasRecordForPatch(key);
    if (read.failed) return markPreviewCacheStale();
    const record = read.record;
    const current = record && record.thumbnailVersion === 2 ? record.thumbnail : undefined;
    if (current !== (thumbnail || undefined)) return true;

    const map = { ...existing.previews };
    if (thumbnail) map[key] = thumbnail;
    else delete map[key];
    const payload = { at: Date.now(), previews: map };
    try {
      if (JSON.stringify(payload).length > PREVIEW_CACHE_MAX_CHARS) {
        await kvsDelete(PREVIEW_CACHE_KEY);
        // Not a failure, but worth naming: the cause of a dashboard that scans
        // on every view is otherwise invisible.
        console.log('[JiraTack] preview cache skipped (capacity):', key);
        return 'capacity';
      }
      await kvsSet(PREVIEW_CACHE_KEY, payload, { ttl: { value: PREVIEW_CACHE_TTL_MINUTES, unit: 'MINUTES' } });
      return true;
    } catch (e) {
      console.error('[JiraTack] preview cache patch failed:', key, e && e.message ? e.message : e);
      return false;
    }
    });
  } catch (e) {
    // The lock could not be taken because the store rejected the write, not
    // because someone holds it. Fall through to the recovery, which can still
    // drop the map (a delete may work where a set does not).
    console.error('[JiraTack] preview cache lock failed:', key, e && e.message ? e.message : e);
    outcome = { locked: false, value: null };
  }

  // `capacity` is not a failure: the map cannot hold this preview, so it was
  // dropped and every view will read the records — the documented trade, not a
  // fault worth logging.
  if (outcome.locked && (outcome.value === true || outcome.value === 'capacity')) return true;

  // The patch could not be applied. Drop the map *under the lock*, so a writer
  // that was stalled inside the critical section cannot restore it without our
  // entry; if even that cannot be taken, leave the marker, which asks for a
  // rebuild rather than claiming completeness.
  let recovery;
  try {
    recovery = await withLock(PREVIEW_CACHE_LOCK, async () => {
      try {
        await kvsDelete(PREVIEW_CACHE_KEY);
        return true;
      } catch (e) {
        return false;
      }
    }, { timeoutMs: 2000 });
  } catch (e) {
    recovery = { locked: false, value: null };
  }
  if (!recovery.locked || recovery.value !== true) {
    // Ask for a rebuild; if the store will not take that write either, drop the
    // map, which is the one recovery a store that refuses writes can still do.
    const marked = await markPreviewCacheStale();
    if (!marked) {
      try {
        await kvsDelete(PREVIEW_CACHE_KEY);
      } catch (e) {
        // Nothing is writable: the hour bound is the only recovery left.
      }
    }
  }
  console.error('[JiraTack] preview cache could not be patched:', key, outcome.locked ? 'write failed' : 'lock busy');
  return false;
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
  // A failed write is not a created canvas. Swallowing it made the caller
  // report success for a record that does not exist, and every later read
  // (dashboard list, pins, the seed ticket's canvasId) then pointed at nothing.
  const written = await writeCanvasRecord(record);
  return { record: written, created: true };
}

/** The key of the live canvas carrying this label, or null. */
export async function findCanvasKeyByLabel(name) {
  const target = normaliseCanvasName(name);
  if (!target) return null;
  // The clash check must see every record, not only the first 2,000: past that
  // cap a duplicate label would slip through (S4-03).
  const records = await loadCanvasRecords({ max: Infinity });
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
 * touch the preview cache or the registry stamp).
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
  // than the default: a scan at the caps is up to 40 KVS pages (D106). The
  // record lock inside is KVS only and keeps the default.
  const outcome = await withLock(`canvasName:${labelKey}`, async () => withLock(`canvasRecord:${key}`, async () => {
    const fresh = await readCanvasRecord(key);
    if (!fresh) return { failed: { ok: false, reason: 'NOT_FOUND' } };
    try {
      const records = await loadCanvasRecords({ max: Infinity });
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
  }), { ttlSeconds: 30 });
  if (!outcome.locked || !outcome.value) return { ok: false, reason: 'BUSY' };
  if (!outcome.value.locked || !outcome.value.value) return { ok: false, reason: 'BUSY' };
  if (outcome.value.value.failed) return outcome.value.value.failed;
  return { ok: true, record: outcome.value.value.written };
}

export async function setCanvasFolderResult(key, folder) {
  return updateCanvasRecordResult(key, (record) => ({ ...record, folder: folder || null }));
}

export async function setCanvasFolder(key, folder) {
  const result = await setCanvasFolderResult(key, folder);
  return result.status === 'written' ? result.record : null;
}

/**
 * Attach one shared style guide (D91). Setting `null` detaches; there is no
 * inline guide and no fallback, so a detached canvas has none.
 */
export async function setCanvasStyleGuideResult(key, styleGuideId) {
  return updateCanvasRecordResult(key, (record) => ({ ...record, styleGuideId: styleGuideId || null }));
}

export async function setCanvasStyleGuideId(key, styleGuideId) {
  const result = await setCanvasStyleGuideResult(key, styleGuideId);
  return result.status === 'written' ? result.record : null;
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

/** The canvas card preview lives on the record, so clearing cannot miss a key. */
export async function setCanvasThumbnailResult(key, dataUrl) {
  const result = await updateCanvasRecordResult(key, (record) => {
    const next = {
      ...record,
      thumbnail: dataUrl,
      thumbnailAt: Date.now(),
      thumbnailVersion: 2,
    };
    delete next.thumbnailNote;
    return next;
  });
  if (result.status === 'written') await setPreviewEntry(key, dataUrl);
  return result;
}

export async function setCanvasThumbnail(key, dataUrl) {
  const result = await setCanvasThumbnailResult(key, dataUrl);
  return result.status === 'written' ? result.record : null;
}

/** Why a canvas has no preview, so the dashboard can say rather than guess. */
export async function setCanvasThumbnailNoteResult(key, note) {
  return updateCanvasRecordResult(key, (record) => {
    const next = { ...record };
    if (note) next.thumbnailNote = String(note).slice(0, 200);
    else delete next.thumbnailNote;
    return next;
  });
}

export async function setCanvasThumbnailNote(key, note) {
  const result = await setCanvasThumbnailNoteResult(key, note);
  return result.status === 'written' ? result.record : null;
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
  if (result.status === 'written') await setPreviewEntry(key, null);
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
    await setPreviewEntry(key, null);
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

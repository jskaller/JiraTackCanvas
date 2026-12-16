import { kvsGet, kvsSet } from './kvs.js';
import { withLock } from './kvsLock.js';

/**
 * Folders are a registry, not just a label on each canvas.
 *
 * A label alone cannot express an empty folder — there is no canvas to carry
 * it — so a folder created before its first canvas, or left behind after its
 * last one moved, simply did not exist. The registry holds the names; the
 * canvas record still holds `folder`, and the two are merged for display, so
 * records written before the registry existed keep working.
 */

const KEY = 'canvasFolders';
const MAX_FOLDER = 60;
const MAX_FOLDERS = 200;

/** One name, whitespace collapsed and length bounded. Case is preserved. */
export function normaliseFolderName(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_FOLDER);
}

function shapeFolders(stored) {
  const names = Array.isArray(stored && stored.names) ? stored.names : [];
  const seen = new Set();
  const folders = [];
  names.forEach((value) => {
    const name = normaliseFolderName(value);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) return;
    seen.add(key);
    if (folders.length < MAX_FOLDERS) folders.push(name);
  });
  return folders;
}

/**
 * Strict read for the write path: null means "could not read", which must not
 * become "no folders" before a write (RA-6).
 */
async function readFoldersStrict() {
  try {
    return shapeFolders(await kvsGet(KEY));
  } catch (e) {
    console.error('[JiraTack] canvas folders read failed:', e && e.message ? e.message : e);
    return null;
  }
}

/** The registry, or an empty list when nothing (or an unreadable record) is stored. */
export async function readCanvasFolders() {
  const folders = await readFoldersStrict();
  return folders || [];
}

/** Merge registries and canvas labels, case-insensitively, first spelling wins. */
export function mergeFolderNames(lists) {
  const byKey = new Map();
  (Array.isArray(lists) ? lists : []).forEach((list) => {
    (Array.isArray(list) ? list : []).forEach((value) => {
      const name = normaliseFolderName(value);
      const key = name.toLowerCase();
      if (name && !byKey.has(key)) byKey.set(key, name);
    });
  });
  return Array.from(byKey.values()).sort((a, b) => a.localeCompare(b));
}

/**
 * Add a name to the registry. Idempotent: a duplicate (any case) is a success
 * rather than an error, because the caller's intent — "this folder exists" —
 * is already true.
 */
export async function addCanvasFolder(name, { by = null } = {}) {
  const folder = normaliseFolderName(name);
  if (!folder) return { error: 'A folder name is required.' };
  const outcome = await withLock('canvasFoldersLock', async () => {
    const current = await readFoldersStrict();
    if (!current) return { error: 'The folders could not be read. Try again.', failed: true };
    if (current.some((item) => item.toLowerCase() === folder.toLowerCase())) {
      return { folders: current, added: null };
    }
    if (current.length >= MAX_FOLDERS) {
      return { error: `There is room for ${MAX_FOLDERS} folders.` };
    }
    const next = current.concat(folder);
    try {
      await kvsSet(KEY, { names: next, updatedBy: by, updatedAt: new Date().toISOString() });
    } catch (e) {
      console.error('[JiraTack] canvas folders write failed:', e && e.message ? e.message : e);
      return { error: 'The folder could not be stored. Try again.', failed: true };
    }
    return { folders: next, added: folder };
  });
  return outcome.locked ? outcome.value : { error: 'Another folder change is in progress. Try again.', busy: true };
}

export async function removeCanvasFolder(name) {
  const folder = normaliseFolderName(name);
  if (!folder) return { error: 'A folder name is required.' };
  const outcome = await withLock('canvasFoldersLock', async () => {
    const current = await readFoldersStrict();
    if (!current) return { error: 'The folders could not be read. Try again.', failed: true };
    const next = current.filter((item) => item.toLowerCase() !== folder.toLowerCase());
    if (next.length === current.length) return { folders: current, removed: null };
    try {
      await kvsSet(KEY, { names: next, updatedAt: new Date().toISOString() });
    } catch (e) {
      console.error('[JiraTack] canvas folders write failed:', e && e.message ? e.message : e);
      return { error: 'The folder could not be stored. Try again.', failed: true };
    }
    return { folders: next, removed: folder };
  });
  return outcome.locked ? outcome.value : { error: 'Another folder change is in progress. Try again.', busy: true };
}

import { kvsGet, kvsSet } from './kvs.js';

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

/** The registry, or an empty list when nothing (or an unreadable record) is stored. */
export async function readCanvasFolders() {
  try {
    const stored = await kvsGet(KEY);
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
  } catch (e) {
    console.error('[JiraTack] canvas folders read failed:', e && e.message ? e.message : e);
    return [];
  }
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
  const current = await readCanvasFolders();
  if (current.some((item) => item.toLowerCase() === folder.toLowerCase())) {
    return { folders: current, added: null };
  }
  if (current.length >= MAX_FOLDERS) {
    return { error: `There is room for ${MAX_FOLDERS} folders.` };
  }
  const next = current.concat(folder);
  await kvsSet(KEY, { names: next, updatedBy: by, updatedAt: new Date().toISOString() });
  return { folders: next, added: folder };
}

export async function removeCanvasFolder(name) {
  const folder = normaliseFolderName(name);
  if (!folder) return { error: 'A folder name is required.' };
  const current = await readCanvasFolders();
  const next = current.filter((item) => item.toLowerCase() !== folder.toLowerCase());
  if (next.length === current.length) return { folders: current, removed: null };
  await kvsSet(KEY, { names: next, updatedAt: new Date().toISOString() });
  return { folders: next, removed: folder };
}

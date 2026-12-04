import crypto from 'node:crypto';
import { kvsGet, kvsSet } from './kvs.js';
import { listStyles } from './qaStyleGuideShape.js';
import {
  loadCanvasRecords,
  setCanvasStyleGuideId,
} from './canvasRegistry.js';

/**
 * Style guides are shared objects, not per-canvas blobs (D91).
 *
 * A QA team keeps one canonical guide per client or design system; a canvas
 * attaches one. Editing the guide then changes what every attached canvas is
 * checked against, which is the point. Canvases created before this stored the
 * colours and fonts inline; `migrateInlineGuides` turns each of those into a
 * guide once, reusing an identical one rather than making a copy per canvas.
 */

const KEY = 'qaStyleGuides';
const MAX_GUIDES = 50;
const MAX_NAME = 60;

export function normaliseGuideName(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
}

function newId() {
  return `sg-${crypto.randomBytes(6).toString('hex')}`;
}

export function sameGuideContent(a, b) {
  return JSON.stringify(listStyles(a)) === JSON.stringify(listStyles(b));
}

async function readRecord() {
  try {
    const stored = await kvsGet(KEY);
    const guides = stored && Array.isArray(stored.guides) ? stored.guides : [];
    return guides
      .filter((guide) => guide && typeof guide.id === 'string' && guide.id)
      .slice(0, MAX_GUIDES)
      .map((guide) => ({
        ...listStyles(guide),
        id: guide.id,
        name: normaliseGuideName(guide.name) || guide.id,
        createdBy: guide.createdBy || null,
        createdAt: guide.createdAt || null,
        updatedBy: guide.updatedBy || null,
        updatedAt: guide.updatedAt || null,
      }));
  } catch (e) {
    console.error('[JiraTack] style guides read failed:', e && e.message ? e.message : e);
    return [];
  }
}

async function writeRecord(guides) {
  await kvsSet(KEY, { guides, updatedAt: new Date().toISOString() });
  return guides;
}

export async function readStyleGuides() {
  return readRecord();
}

export async function readStyleGuide(id) {
  if (!id) return null;
  const guides = await readRecord();
  return guides.find((guide) => guide.id === id) || null;
}

export async function createStyleGuide({ name, colours, fonts, by = null } = {}) {
  const guides = await readRecord();
  if (guides.length >= MAX_GUIDES) {
    return { error: `There is room for ${MAX_GUIDES} style guides.` };
  }
  const guide = {
    id: newId(),
    name: normaliseGuideName(name) || 'Untitled style guide',
    ...listStyles({ colours, fonts }),
    createdBy: by,
    createdAt: new Date().toISOString(),
    updatedBy: by,
    updatedAt: new Date().toISOString(),
  };
  return { guides: await writeRecord(guides.concat(guide)), guide };
}

export async function updateStyleGuide(id, { name, colours, fonts, by = null } = {}) {
  const guides = await readRecord();
  const at = guides.findIndex((guide) => guide.id === id);
  if (at < 0) return { error: 'That style guide is not known.' };
  const next = {
    ...guides[at],
    ...(name === undefined ? {} : { name: normaliseGuideName(name) || guides[at].name }),
    ...(colours === undefined && fonts === undefined ? {} : listStyles({ colours, fonts })),
    updatedBy: by,
    updatedAt: new Date().toISOString(),
  };
  const copy = guides.slice();
  copy[at] = next;
  return { guides: await writeRecord(copy), guide: next };
}

export async function deleteStyleGuide(id) {
  const guides = await readRecord();
  const next = guides.filter((guide) => guide.id !== id);
  if (next.length === guides.length) return { guides, removed: null };
  return { guides: await writeRecord(next), removed: id };
}

/** How many canvases attach this guide. */
export async function guideUsage() {
  const records = await loadCanvasRecords();
  const counts = new Map();
  [...records.values()].forEach((record) => {
    const id = record && record.styleGuideId;
    if (id) counts.set(id, (counts.get(id) || 0) + 1);
  });
  return counts;
}

/**
 * Turn pre-registry inline guides into real guides, once.
 *
 * Idempotent: a canvas that already has `styleGuideId` is left alone, and
 * canvases whose colours and fonts are identical share one guide.
 */
export async function migrateInlineGuides({ by = null } = {}) {
  const guides = await readRecord();
  const records = await loadCanvasRecords();
  const pending = [...records.values()]
    .filter((record) => record && record.styleGuide && !record.styleGuideId)
    // Oldest canvas names a shared guide, so the name does not depend on the
    // order the store happens to return.
    .sort((a, b) => {
      const byCreated = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
      return byCreated !== 0 ? byCreated : String(a.name).localeCompare(String(b.name));
    });
  if (pending.length === 0) return guides;

  const next = guides.slice();
  let changed = false;
  for (const canvas of pending) {
    const styles = listStyles(canvas.styleGuide);
    if (styles.colours.length === 0 && styles.fonts.length === 0) {
      await setCanvasStyleGuideId(canvas.key, null);
      continue;
    }
    let guide = next.find((entry) => sameGuideContent(entry, styles));
    if (!guide) {
      guide = {
        id: newId(),
        name: normaliseGuideName(`${canvas.name} style guide`) || 'Style guide',
        ...styles,
        createdBy: by,
        createdAt: new Date().toISOString(),
        updatedBy: by,
        updatedAt: new Date().toISOString(),
      };
      next.push(guide);
      changed = true;
    }
    await setCanvasStyleGuideId(canvas.key, guide.id);
  }
  return changed ? writeRecord(next) : next;
}

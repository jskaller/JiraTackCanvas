import crypto from 'node:crypto';
import { kvsGet, kvsSet } from './kvs.js';
import { listStyles } from './qaStyleGuideShape.js';
import { loadCanvasRecords } from './canvasRegistry.js';

/**
 * Style guides are shared objects, not per-canvas blobs (D91).
 *
 * A QA team keeps one canonical guide per client or design system; a canvas
 * attaches one. Editing the guide then changes what every attached canvas is
 * checked against, which is the point. There is one shape; there is no inline
 * per-canvas blob and nothing to migrate.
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

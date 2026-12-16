import crypto from 'node:crypto';
import { kvsGet, kvsSet } from './kvs.js';
import { listStyles } from './qaStyleGuideShape.js';
import { loadCanvasRecords } from './canvasRegistry.js';
import { withLock } from './kvsLock.js';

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

function shapeGuides(stored) {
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
}

/** Strict read for the write path: null means "could not read" (RA-6). */
async function readRecordStrict() {
  try {
    return shapeGuides(await kvsGet(KEY));
  } catch (e) {
    console.error('[JiraTack] style guides read failed:', e && e.message ? e.message : e);
    return null;
  }
}

async function readRecord() {
  const guides = await readRecordStrict();
  return guides || [];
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

async function mutateGuides(fn) {
  const outcome = await withLock('qaStyleGuidesLock', async () => {
    const guides = await readRecordStrict();
    if (!guides) return { error: 'The style guides could not be read. Try again.', failed: true };
    return fn(guides);
  });
  return outcome.locked ? outcome.value : { error: 'Another style-guide change is in progress. Try again.', busy: true };
}

export async function createStyleGuide({ name, colours, fonts, by = null } = {}) {
  return mutateGuides(async (guides) => {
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
    try {
      return { guides: await writeRecord(guides.concat(guide)), guide };
    } catch (e) {
      console.error('[JiraTack] style guide write failed:', e && e.message ? e.message : e);
      return { error: 'The style guide could not be stored. Try again.', failed: true };
    }
  });
}

export async function updateStyleGuide(id, { name, colours, fonts, by = null } = {}) {
  return mutateGuides(async (guides) => {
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
    try {
      return { guides: await writeRecord(copy), guide: next };
    } catch (e) {
      console.error('[JiraTack] style guide write failed:', e && e.message ? e.message : e);
      return { error: 'The style guide could not be stored. Try again.', failed: true };
    }
  });
}

export async function deleteStyleGuide(id) {
  return mutateGuides(async (guides) => {
    const next = guides.filter((guide) => guide.id !== id);
    if (next.length === guides.length) return { guides, removed: null };
    try {
      return { guides: await writeRecord(next), removed: id };
    } catch (e) {
      console.error('[JiraTack] style guide write failed:', e && e.message ? e.message : e);
      return { error: 'The style guide could not be deleted. Try again.', failed: true };
    }
  });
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

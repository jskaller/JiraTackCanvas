import { kvsGet, kvsSet } from './kvs.js';
import crypto from 'node:crypto';

/**
 * Per-canvas QA configuration that is not the container: which shared lists
 * apply here. Scoped by canvas, because two canvases on one installation can be
 * different clients.
 */

const PREFIX = 'qaCanvas:';
const KEY = (canvasKey) => `${PREFIX}${crypto.createHash('sha256').update(String(canvasKey || '')).digest('hex').slice(0, 12)}`;

const DEFAULTS = {
  customTerms: true,
  packs: [],
  language: 'auto',
  updatedBy: null,
  updatedAt: null,
};

export async function readCanvasQaConfig(canvasKey) {
  let stored;
  try {
    stored = await kvsGet(KEY(canvasKey));
  } catch (e) {
    console.error('[JiraTack] QA canvas config read failed:', e && e.message ? e.message : e);
    return { ...DEFAULTS };
  }
  if (!stored || typeof stored !== 'object') return { ...DEFAULTS };
  return {
    customTerms: stored.customTerms !== false,
    packs: Array.isArray(stored.packs) ? stored.packs.filter((id) => typeof id === 'string') : [],
    language: typeof stored.language === 'string' && stored.language ? stored.language : 'auto',
    updatedBy: typeof stored.updatedBy === 'string' ? stored.updatedBy : null,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

export async function writeCanvasQaConfig(canvasKey, patch = {}, { by = null } = {}) {
  const current = await readCanvasQaConfig(canvasKey);
  const next = {
    customTerms: patch.customTerms == null ? current.customTerms : Boolean(patch.customTerms),
    packs: Array.isArray(patch.packs) ? patch.packs.filter((id) => typeof id === 'string') : current.packs,
    language: patch.language == null
      ? current.language
      : (String(patch.language).trim() || 'auto'),
    updatedBy: by || null,
    updatedAt: new Date().toISOString(),
  };
  try {
    await kvsSet(KEY(canvasKey), { version: 1, ...next });
    return next;
  } catch (e) {
    console.error('[JiraTack] QA canvas config write failed:', e && e.message ? e.message : e);
    return null;
  }
}

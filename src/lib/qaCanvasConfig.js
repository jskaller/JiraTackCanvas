import { kvsGet, kvsSet } from './kvs.js';
import crypto from 'node:crypto';
import { withLock } from './kvsLock.js';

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

function shape(stored) {
  if (!stored || typeof stored !== 'object') return { ...DEFAULTS };
  return {
    customTerms: stored.customTerms !== false,
    packs: Array.isArray(stored.packs) ? stored.packs.filter((id) => typeof id === 'string') : [],
    language: typeof stored.language === 'string' && stored.language ? stored.language : 'auto',
    updatedBy: typeof stored.updatedBy === 'string' ? stored.updatedBy : null,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
  };
}

/**
 * Strict read for the write path: `null` means the record could not be read,
 * which is not the same as "no settings yet" — writing the defaults over a
 * read blip would wipe the canvas's other settings (RA-6).
 */
async function readStored(canvasKey) {
  try {
    const stored = await kvsGet(KEY(canvasKey));
    return { ok: true, config: shape(stored) };
  } catch (e) {
    console.error('[JiraTack] QA canvas config read failed:', e && e.message ? e.message : e);
    return { ok: false, config: null };
  }
}

export async function readCanvasQaConfig(canvasKey) {
  const read = await readStored(canvasKey);
  return read.ok ? read.config : { ...DEFAULTS };
}

export async function writeCanvasQaConfig(canvasKey, patch = {}, { by = null } = {}) {
  // One document per canvas; serialise the read-modify-write (D106) and never
  // substitute defaults for a failed read inside it.
  let outcome;
  try {
    outcome = await withLock(`qaCanvasConfig:${KEY(canvasKey)}`, async () => {
      const read = await readStored(canvasKey);
      if (!read.ok) return { ok: false, failed: true, error: 'That setting could not be read. Try again.' };
      const current = read.config;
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
        await kvsSet(KEY(canvasKey), { ...next });
        return { config: next };
      } catch (e) {
        console.error('[JiraTack] QA canvas config write failed:', e && e.message ? e.message : e);
        return { ok: false, failed: true, error: 'That setting could not be stored.' };
      }
    });
  } catch (e) {
    console.error('[JiraTack] QA canvas config lock failed:', e && e.message ? e.message : e);
    return { ok: false, error: 'That setting could not be stored.' };
  }
  if (!outcome.locked) {
    return { ok: false, busy: true, error: 'Another change to this setting is in progress. Try again.' };
  }
  if (outcome.value && outcome.value.config) return { ok: true, config: outcome.value.config };
  return { ok: false, error: (outcome.value && outcome.value.error) || 'That setting could not be stored.' };
}

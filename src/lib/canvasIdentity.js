import { readCanvasRecord } from './canvasRegistry.js';

/**
 * Canvas identity is the key.
 *
 * A canvas is addressed by its record key — the seed ticket key for a created
 * canvas, or a generated `c-…` key where there is no seed. The display name is
 * a label: it can change, it can collide with history, and nothing resolves on
 * it. A request that carries a label simply does not resolve.
 */

export function isGeneratedCanvasKey(value) {
  return /^c-[a-f0-9]{8}$/i.test(String(value || '').trim());
}

function trim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The key out of a request payload. `canvasId` is the wire name for the same
 * value; both are keys, never labels.
 */
export function canvasIdsFromPayload(payload) {
  return { canvasKey: trim(payload && (payload.canvasKey || payload.canvasId)) };
}

/** The record for a key, or null. This is the whole resolver. */
export async function resolveCanvas({ canvasKey } = {}) {
  const key = trim(canvasKey);
  if (!key) return null;
  return readCanvasRecord(key);
}

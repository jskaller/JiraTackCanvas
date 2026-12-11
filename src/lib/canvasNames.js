/**
 * Canvas labels (D42).
 *
 * A canvas is addressed by its key. The name is a label shown to people, and
 * the only rule that concerns it is that two live canvases should not carry the
 * same label, because the dashboard and the picker would be ambiguous.
 *
 * Kept free of Forge imports so it can be unit-tested and used from both the
 * web triggers and the dashboard resolvers.
 */
/** Longest canvas label accepted on create or rename (the summary ceiling). */
export const MAX_CANVAS_NAME = 215;

export function normaliseCanvasName(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

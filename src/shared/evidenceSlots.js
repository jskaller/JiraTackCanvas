import { MAX_ATTACHMENTS_PER_TICKET } from './attachmentLimits.js';

/**
 * The evidence list the form can submit: selected files plus at most one
 * recording, together never more than `MAX_ATTACHMENTS_PER_TICKET` (D101).
 *
 * The arithmetic lives here rather than inline in the form so the invariant can
 * be unit tested without a DOM, and so the two ways a slot can be taken — a new
 * selection and a recording arriving after a slot was freed — cannot disagree.
 */

export function remainingSlots(fileCount, hasRecording) {
  const used = Math.max(0, Number(fileCount) || 0) + (hasRecording ? 1 : 0);
  return Math.max(0, MAX_ATTACHMENTS_PER_TICKET - used);
}

/** How many of `incoming` files fit now, and how many were skipped. */
export function takeNewFiles({ fileCount, hasRecording, incoming }) {
  const room = remainingSlots(fileCount, hasRecording);
  const taken = Math.max(0, Math.min(Number(incoming) || 0, room));
  return { taken, skipped: Math.max(0, (Number(incoming) || 0) - taken) };
}

/**
 * A recording occupies one slot, so a clip that arrives must evict files beyond
 * the last slot — a re-record started before a slot was freed used to produce
 * eleven uploads.
 */
export function clampFilesForRecording(fileCount) {
  const max = MAX_ATTACHMENTS_PER_TICKET - 1;
  const count = Math.max(0, Number(fileCount) || 0);
  return { keep: Math.min(count, max), dropped: Math.max(0, count - max) };
}

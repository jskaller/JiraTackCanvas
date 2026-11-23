/**
 * Client-side resubmit signature (revised data flow doc §3, Phase 4).
 *
 * The server dedupe only fires after the uploads have crossed the wire. This
 * signature lets the form refuse an identical resubmit — double click, retry
 * after a lost reply — before a single chunk is sent. Normalization mirrors
 * lib/issueDedupe's dedupeDetails so the client and server agree on what
 * "identical" means; byte-identity is not required because both comparisons
 * of this string happen on the client.
 */

export const RESUBMIT_WINDOW_MS = 30 * 60 * 1000;

export function submitSignature({ canvasId, url, summary, selector, pinPosition, textChange = null }) {
  return JSON.stringify({
    canvas: String(canvasId || ''),
    url: String(url || ''),
    summary: String(summary || '').trim().toLowerCase(),
    textChange: textChange
      ? {
        original: String(textChange.original || '').trim(),
        suggested: String(textChange.suggested || '').trim(),
      }
      : null,
    place: String(selector || pinPosition || ''),
  });
}

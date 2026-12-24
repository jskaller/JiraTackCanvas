/**
 * The canvas seed ticket is bookkeeping, not a pin. It is a real Jira ticket
 * with metadata and a position of `0,0`, so without this filter it appears as
 * a ticket card and a pin at the document origin.
 *
 * Identity is the key, not the summary label (S9-01): a user pin titled
 * "Canvas created" is a real pin, and a renamed seed ticket is still the seed.
 * `getPins` returns both the pin key and the canvas key, which match for a
 * seeded canvas.
 */
export function isSeedPin(pin, canvasKey) {
  if (!pin || typeof pin.key !== 'string' || pin.key.length === 0) return false;
  if (typeof canvasKey !== 'string' || canvasKey.length === 0) return false;
  return pin.key === canvasKey;
}

/**
 * Wire format for a pin's placement: "relX,relY" (percent of element) or
 * "absX,absY" (document pixels). Shared by creation, moves and metadata
 * normalisation so no writer can store an unbounded or malformed value.
 */
export const PIN_POSITION_RE = /^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/;
export const MAX_PIN_POSITION = 40;

export function isPinPosition(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_PIN_POSITION
    && PIN_POSITION_RE.test(value);
}

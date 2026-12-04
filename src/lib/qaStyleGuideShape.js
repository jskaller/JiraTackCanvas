/**
 * The shape of a style guide: colours and font families, cleaned and bounded.
 *
 * Kept in one place so the canvas attach path, the QA settings editor and the
 * extension fetch all agree on what a guide contains.
 */

const MAX_COLOURS = 200;
const MAX_FONTS = 50;
const MAX_VALUE = 80;

function cleanList(value, max) {
  const seen = new Set();
  const out = [];
  (Array.isArray(value) ? value : []).forEach((item) => {
    if (typeof item !== 'string') return;
    const text = item.replace(/\s+/g, ' ').trim().slice(0, MAX_VALUE);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) return;
    seen.add(key);
    if (out.length < max) out.push(text);
  });
  return out;
}

const HEX = /^#[0-9a-f]{3,8}$/i;
const RGB = /^rgba?\([\d\s,.%]+\)$/i;

/** `{ colours, fonts }` from anything, with duplicates and empties removed. */
export function listStyles(guide) {
  return {
    colours: cleanList(guide && guide.colours, MAX_COLOURS)
      .map((value) => value.toLowerCase())
      .filter((value) => HEX.test(value) || RGB.test(value)),
    fonts: cleanList(guide && guide.fonts, MAX_FONTS),
  };
}

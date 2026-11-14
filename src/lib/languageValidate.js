import nspell from 'nspell';

/**
 * Does this pair actually load as a Hunspell dictionary?
 *
 * Uploads are untrusted input parsed by the same library that runs in the
 * reviewer's browser, so a file that cannot parse is refused here rather than
 * discovered mid-review. We can't grade quality, only that it works.
 */
export function validateLanguagePair(aff, dic) {
  const affText = String(aff || '');
  const dicText = String(dic || '');

  // Structural checks first: nspell happily parses nonsense into an empty
  // dictionary rather than throwing, so "it did not throw" proves nothing.
  if (!/^\s*SET\s+\S+/m.test(affText)) {
    return { ok: false, reason: 'the .aff file has no SET directive' };
  }
  const lines = dicText.split(/\r?\n/);
  const declared = Number(String(lines[0] || '').trim());
  if (!Number.isFinite(declared) || declared <= 0) {
    return { ok: false, reason: 'the .dic file does not declare any words' };
  }
  const firstWord = String(lines[1] || '').split('/')[0].trim();
  if (!firstWord) {
    return { ok: false, reason: 'the .dic file has no words' };
  }

  try {
    const spell = nspell(affText, dicText);
    if (!spell || typeof spell.correct !== 'function') {
      return { ok: false, reason: 'it is not a Hunspell .aff/.dic pair' };
    }
    // It must recognise its own first word, and be able to suggest.
    if (!spell.correct(firstWord)) {
      return { ok: false, reason: 'it does not recognise its own words' };
    }
    const suggestions = spell.suggest('dictionery');
    if (!Array.isArray(suggestions)) {
      return { ok: false, reason: 'it cannot produce suggestions' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || 'the parser rejected it' };
  }
}

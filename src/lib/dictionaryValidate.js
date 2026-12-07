import nspell from 'nspell';
import { RUN_ENOUGH, commonWordReport, languageLabel } from '../shared/languageWords.js';

/**
 * Does this pair actually load as a Hunspell dictionary, and is it the
 * language it claims to be?
 *
 * Downloaded dictionaries are untrusted input parsed by the same library that
 * runs in the reviewer's browser, so a file that cannot parse is refused
 * before it is registered. `options.code` enables the canary check: a French
 * pack that does not know "que" is not going to check French.
 */
export function validateLanguagePair(aff, dic, options = {}) {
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
  // The first entry is not always line 2: several published dictionaries put
  // tab-indented metadata and blank lines before the words (the German pack
  // does). Skip anything that cannot be a headword.
  const firstEntry = lines
    .slice(1)
    .find((line) => line && !/^[\t#]/.test(line) && !/^\s*$/.test(line));
  const firstWord = String(firstEntry || '').split('/')[0].trim();
  if (!firstWord) {
    return { ok: false, reason: 'the .dic file has no words' };
  }

  try {
    const spell = nspell(affText, dicText);
    if (!spell || typeof spell.correct !== 'function') {
      return { ok: false, reason: 'it is not a Hunspell .aff/.dic pair' };
    }
    if (!spell.correct(firstWord)) {
      return { ok: false, reason: 'it does not recognise its own words' };
    }
    if (!Array.isArray(spell.suggest('dictionery'))) {
      return { ok: false, reason: 'it cannot produce suggestions' };
    }

    const code = String((options && options.code) || '').trim().toLowerCase();
    const report = commonWordReport(spell, code);
    if (report && report.known / report.total < RUN_ENOUGH) {
      return {
        ok: false,
        reason: `it knows only ${report.known} of ${report.total} common ${languageLabel(code)} words `
          + `(missing ${report.missing.slice(0, 4).map((word) => `"${word}"`).join(', ')}), so it is `
          + `not a usable ${languageLabel(code)} dictionary`,
      };
    }
    return {
      ok: true,
      // The parsed engine is handed back so registration does not have to
      // parse the same megabyte twice.
      engine: spell,
      missing: report ? report.missing : [],
      known: report ? report.known : null,
      total: report ? report.total : null,
    };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || 'the parser rejected it' };
  }
}

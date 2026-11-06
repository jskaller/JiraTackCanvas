/**
 * Diff check (QA pack, tool 4).
 *
 * Compares the text the reviewer selected with text they paste: the page is one
 * side, the expected copy is the other. Word-level LCS, no dependency.
 *
 * The comparison is deliberately shallow — whitespace-normalised words — because
 * a copy review is about wording, not markup. Tokens are capped so a full page
 * cannot turn into an O(n²) stall.
 */

const MAX_TOKENS = 1500;

function tokenize(text) {
  return String(text || '').match(/\S+/g) || [];
}

export function diffWords(actual, expected) {
  const a = tokenize(actual).slice(0, MAX_TOKENS);
  const b = tokenize(expected).slice(0, MAX_TOKENS);
  const rows = a.length + 1;
  const cols = b.length + 1;

  // LCS table, then walk it back into operations.
  const table = Array.from({ length: rows }, () => new Uint16Array(cols));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i].toLowerCase() === b[j].toLowerCase()
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const changes = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i].toLowerCase() === b[j].toLowerCase()) {
      changes.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      changes.push({ type: 'removed', text: a[i] });
      i += 1;
    } else {
      changes.push({ type: 'added', text: b[j] });
      j += 1;
    }
  }
  while (i < a.length) {
    changes.push({ type: 'removed', text: a[i] });
    i += 1;
  }
  while (j < b.length) {
    changes.push({ type: 'added', text: b[j] });
    j += 1;
  }

  // Merge consecutive operations of the same kind so the panel reads as phrases.
  const merged = [];
  changes.forEach((change) => {
    const last = merged[merged.length - 1];
    if (last && last.type === change.type) last.text += ` ${change.text}`;
    else merged.push({ type: change.type, text: change.text });
  });
  return merged;
}

export function collectDiffIssues() {
  if (typeof window === 'undefined') {
    return { ok: false, error: 'No window to read a selection from.' };
  }

  const selection = String((window.getSelection && window.getSelection().toString()) || '').trim();
  if (!selection) {
    return { ok: false, error: 'Select the text to compare first, then run again.' };
  }

  const expected = window.prompt('Paste the expected text to compare with the selection:');
  if (expected === null) {
    return { ok: false, error: 'Comparison cancelled.' };
  }

  const changes = diffWords(selection, expected).filter((change) => change.type !== 'same');
  if (changes.length === 0) {
    return { ok: true, count: 0, findings: [], note: 'The selection matches the pasted text.' };
  }

  return {
    ok: true,
    count: changes.length,
    findings: changes.map((change, index) => ({
      id: `diff:${index}`,
      message: `${change.type === 'removed' ? '\u2212' : '+'} ${change.text}`,
      target: change.type === 'removed' ? 'on the page' : 'expected',
      severity: 'warning',
    })),
  };
}

export function summariseDiff(result) {
  if (!result || result.ok !== true) return result && result.error ? 'Needs a selection' : 'Could not compare';
  if (result.note) return 'No differences';
  return `${result.count} ${result.count === 1 ? 'difference' : 'differences'}`;
}

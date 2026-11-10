/**
 * Diff check (QA pack, tool 4).
 *
 * Compares a passage the reviewer selected on the page with copy they supply:
 * the page is one side, the expected copy is the other. Sentence by sentence,
 * because that is the unit a reviewer triages and a developer acts on.
 *
 * Three things shape the engine:
 *
 *  - **Sentences align before words are compared.** A word-level diff over a
 *    whole passage produces a flat change list with no idea which sentence a
 *    change belongs to, and the ticket needs "current sentence -> proposed
 *    sentence". Sentences are aligned with a fuzzy LCS, so an edited sentence
 *    pairs with its counterpart instead of becoming a delete plus an insert.
 *  - **Comparison is case-sensitive.** Copy review cares about casing; the old
 *    engine lowercased both sides and hid it. A change that survives only as
 *    casing is reported separately so it can be muted as noise.
 *  - **Whitespace is always normalised.** That is noise suppression, not
 *    policy, and it keeps a reflowed paste from producing a hundred findings.
 *
 * Identity is (sentence on the page, expected sentence), so a re-run or a
 * second comparison proposing the same change lands on the same row and the
 * same Keep/Stet decision.
 */

import { makeFinding, normaliseText, sentenceBounds } from './qaFindings.js';
import {
  buildAnchor,
  resolveAnchor,
  subRange,
  textMap,
} from './textAnchor.js';

const MAX_TOKENS = 1500;
const MAX_SENTENCES = 200;
const MAX_FINDINGS = 100;
const MAX_LABEL = 80;

/** Two sentences are "the same sentence" above this token overlap. */
const MIN_SENTENCE_MATCH = 0.4;

/** Below this, the reference and the target are probably different passages. */
const LOW_OVERLAP = 0.25;

/** A reference this many times longer than the target is a paste mistake. */
const LONG_REFERENCE = 2.5;

function tokenize(text) {
  return String(text || '').match(/\S+/g) || [];
}

function tokenSet(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .match(/[a-z0-9']+/g) || [],
  );
}

function similarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  a.forEach((word) => {
    if (b.has(word)) shared += 1;
  });
  return shared / Math.max(a.size, b.size);
}

/**
 * Word-level LCS. `caseSensitive` exists because copy doc review wants the
 * old case-insensitive behaviour and diff check does not.
 */
export function diffWords(actual, expected, options = {}) {
  const caseSensitive = options.caseSensitive === true;
  const equal = caseSensitive
    ? (left, right) => left === right
    : (left, right) => left.toLowerCase() === right.toLowerCase();

  const a = tokenize(actual).slice(0, MAX_TOKENS);
  const b = tokenize(expected).slice(0, MAX_TOKENS);
  const rows = a.length + 1;
  const cols = b.length + 1;

  // LCS table, then walk it back into operations.
  const table = Array.from({ length: rows }, () => new Uint16Array(cols));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = equal(a[i], b[j])
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const changes = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (equal(a[i], b[j])) {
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

/**
 * Sentences with the offsets needed to map them back onto the page range.
 *
 * `sentenceBounds` is the same splitter every other text tool uses, so an
 * abbreviation or a decimal point cannot split a sentence here and not there.
 */
export function splitSentences(text) {
  const source = String(text || '');
  const out = [];
  let cursor = 0;
  while (cursor < source.length && out.length < MAX_SENTENCES) {
    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
    if (cursor >= source.length) break;
    const bounds = sentenceBounds(source, cursor, 0);
    const start = Math.max(0, Math.min(bounds.start, source.length));
    const end = Math.max(start, Math.min(bounds.end, source.length));
    const raw = source.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const trail = raw.length - raw.trimEnd().length;
    const from = start + lead;
    const to = Math.max(from, end - trail);
    const sentence = source.slice(from, to);
    if (sentence) out.push({ text: sentence, start: from, end: to });
    cursor = Math.max(end, cursor + 1);
  }
  return out;
}

/**
 * Pair the page's sentences with the reference's.
 *
 * A fuzzy LCS rather than greedy matching: order is preserved, so a sentence
 * inserted in the middle of a paragraph shifts the following pairs instead of
 * stealing the best match from further down.
 */
export function alignSentences(actual, expected) {
  const a = Array.isArray(actual) ? actual : [];
  const b = Array.isArray(expected) ? expected : [];
  const at = a.map((sentence) => tokenSet(sentence.text));
  const bt = b.map((sentence) => tokenSet(sentence.text));

  const rows = a.length + 1;
  const cols = b.length + 1;
  const score = Array.from({ length: rows }, () => new Float64Array(cols));
  const choice = Array.from({ length: rows }, () => new Array(cols).fill(''));

  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const sim = similarity(at[i], bt[j]);
      const match = sim >= MIN_SENTENCE_MATCH ? sim + score[i + 1][j + 1] : -1;
      const skipActual = score[i + 1][j];
      const skipExpected = score[i][j + 1];
      if (match >= skipActual && match >= skipExpected && match >= 0) {
        score[i][j] = match;
        choice[i][j] = 'match';
      } else if (skipActual >= skipExpected) {
        score[i][j] = skipActual;
        choice[i][j] = 'actual';
      } else {
        score[i][j] = skipExpected;
        choice[i][j] = 'expected';
      }
    }
  }

  const pairs = [];
  const onlyActual = [];
  const onlyExpected = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const step = choice[i][j];
    if (step === 'match') {
      pairs.push({ actual: a[i], expected: b[j] });
      i += 1;
      j += 1;
    } else if (step === 'actual') {
      onlyActual.push(a[i]);
      i += 1;
    } else {
      onlyExpected.push(b[j]);
      j += 1;
    }
  }
  while (i < a.length) {
    onlyActual.push(a[i]);
    i += 1;
  }
  while (j < b.length) {
    onlyExpected.push(b[j]);
    j += 1;
  }

  return { pairs, onlyActual, onlyExpected };
}

function cleanLabel(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_LABEL) return text;
  return `${text.slice(0, MAX_LABEL - 1).trimEnd()}\u2026`;
}

/**
 * Compare one target/reference pair. Pure apart from nothing: it takes text and
 * returns findings, so it can be unit-tested without a page.
 */
export function compareText({ actualText, referenceText, label, lowConfidence = false } = {}) {
  const actualSentences = splitSentences(actualText);
  const expectedSentences = splitSentences(referenceText);
  const { pairs, onlyActual, onlyExpected } = alignSentences(actualSentences, expectedSentences);

  const out = [];
  const occurrences = new Map();

  function occurrenceOf(text) {
    const key = normaliseText(text);
    const seen = occurrences.get(key) || 0;
    occurrences.set(key, seen + 1);
    return seen;
  }

  function push({ actual, expected, segments, rule, severity }) {
    const occurrence = occurrenceOf(actual);
    out.push({
      actual,
      expected,
      segments,
      rule,
      severity,
      occurrence,
      keyParts: [actual, expected, occurrence],
      target: label || '',
      lowConfidence,
    });
  }

  pairs.forEach((pair) => {
    const actual = pair.actual.text;
    const expected = pair.expected.text;
    const segments = diffWords(actual, expected, { caseSensitive: true });
    if (!segments.some((segment) => segment.type !== 'same')) return;

    // Casing-only: the same words, differently capitalised. Copy review cares,
    // but it is noise often enough that it gets its own muteable rule.
    const insensitive = diffWords(actual, expected);
    const casingOnly = !insensitive.some((segment) => segment.type !== 'same');

    push({
      actual,
      expected,
      segments,
      rule: casingOnly ? 'casing' : 'wording',
      severity: casingOnly ? 'suggestion' : 'warning',
    });
  });

  onlyActual.forEach((sentence) => {
    push({
      actual: sentence.text,
      expected: '',
      segments: [{ type: 'removed', text: sentence.text }],
      rule: 'wording',
      severity: 'warning',
    });
  });

  onlyExpected.forEach((sentence) => {
    push({
      actual: '',
      expected: sentence.text,
      segments: [{ type: 'added', text: sentence.text }],
      rule: 'wording',
      severity: 'warning',
    });
  });

  return out;
}

function targetRange(comparison) {
  const anchor = comparison && comparison.target && comparison.target.anchor;
  if (anchor) {
    const resolved = resolveAnchor(anchor);
    if (resolved) return resolved;
  }
  const range = comparison && comparison.target && comparison.target.range;
  if (range && range.startContainer && range.startContainer.isConnected) return range;
  return null;
}

/**
 * Run every comparison and merge the findings.
 *
 * Comparisons are inputs, not runs: one run diffs all of them and produces one
 * result set, which is what lets a second diff land in the same Diff subtask
 * without a second run state to keep in step.
 */
export function collectDiffIssues(input) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { ok: false, error: 'There is no page to compare against.' };
  }

  const listed = input && Array.isArray(input.comparisons) ? input.comparisons : [];
  const comparisons = listed.filter(
    (comparison) => comparison
      && comparison.target
      && typeof comparison.reference === 'string'
      && comparison.reference.trim(),
  );
  if (comparisons.length === 0) {
    return { ok: false, error: 'Add a reference to compare against.' };
  }

  const findings = [];
  const previews = {};
  const seen = new Set();
  const results = [];
  const warnings = [];
  let lowConfidenceAny = false;

  comparisons.forEach((comparison, index) => {
    const id = String(comparison.id || `c${index + 1}`);
    const label = cleanLabel(comparison.label) || `Comparison ${index + 1}`;
    const range = targetRange(comparison);
    if (!range) {
      results.push({
        id,
        label,
        status: 'failed',
        count: 0,
        error: 'The target text is no longer on the page.',
      });
      return;
    }

    const map = textMap(range);
    const actualText = map.text;
    if (!actualText.trim()) {
      results.push({ id, label, status: 'failed', count: 0, error: 'The target text is empty.' });
      return;
    }

    const referenceText = String(comparison.reference || '').trim();
    const targetWords = tokenSet(actualText).size;
    const referenceWords = tokenSet(referenceText).size;
    const overlap = targetWords === 0 || referenceWords === 0
      ? 0
      : similarity(tokenSet(actualText), tokenSet(referenceText));
    const lowConfidence = targetWords > 0
      && (overlap < LOW_OVERLAP || referenceWords > targetWords * LONG_REFERENCE);
    if (lowConfidence) {
      lowConfidenceAny = true;
      warnings.push(
        overlap < LOW_OVERLAP
          ? `\u201c${label}\u201d does not look like the same passage (${Math.round(overlap * 100)}% of words in common).`
          : `\u201c${label}\u201d is much longer than the target.`,
      );
    }

    const rows = compareText({ actualText, referenceText, label, lowConfidence });
    results.push({ id, label, status: 'ok', count: rows.length, error: '' });

    // Sentence offsets are looked up once per comparison and indexed by
    // occurrence, so two identical sentences preview the right locations.
    const byText = new Map();
    splitSentences(actualText).forEach((sentence) => {
      if (!byText.has(sentence.text)) byText.set(sentence.text, []);
      byText.get(sentence.text).push(sentence);
    });

    rows.forEach((row) => {
      const finding = makeFinding('diff', {
        rule: row.rule,
        severity: row.severity,
        target: row.target,
        message: row.rule === 'casing'
          ? 'Differs only in capitalisation'
          : (row.actual ? 'Differs from the reference' : 'Missing from the page'),
        keyParts: row.keyParts,
        evidence: {
          actual: row.actual,
          expected: row.expected,
          segments: row.segments,
          lowConfidence: row.lowConfidence === true,
        },
      });
      if (seen.has(finding.key)) return;
      seen.add(finding.key);
      if (findings.length >= MAX_FINDINGS) return;
      findings.push(finding);

      // Preview data stays client-side: an anchor is a node path, which is
      // noise on the wire and meaningless to the server.
      if (row.actual) {
        const candidates = byText.get(row.actual) || [];
        const sentence = candidates[row.occurrence] || candidates[0];
        const sentenceRange = sentence ? subRange(map, sentence.start, sentence.end) : null;
        const rawActual = sentenceRange ? sentenceRange.toString().trim() : row.actual;
        const anchor = sentenceRange ? buildAnchor(sentenceRange, rawActual) : null;
        if (anchor) previews[finding.key] = { anchor, rawActual };
      }
    });
  });

  const failed = results.filter((result) => result.status === 'failed');
  const note = warnings.join(' ');

  if (findings.length === 0 && failed.length === results.length && results.length > 0) {
    return {
      ok: false,
      error: failed[0].error || 'The comparison could not be run.',
      comparisons: results,
    };
  }

  return {
    ok: true,
    comparisons: results,
    count: findings.length,
    findings,
    previews,
    note,
    lowConfidence: lowConfidenceAny,
  };
}

export function summariseDiff(result) {
  if (!result || result.ok !== true) {
    return result && result.error ? result.error : 'Could not compare';
  }
  const count = Number(result.count) || 0;
  const comparisons = Array.isArray(result.comparisons)
    ? result.comparisons.filter((entry) => entry.status === 'ok').length
    : 0;
  if (count === 0) return 'No differences';
  const noun = count === 1 ? 'difference' : 'differences';
  if (comparisons > 1) return `${count} ${noun} across ${comparisons} comparisons`;
  return `${count} ${noun}`;
}

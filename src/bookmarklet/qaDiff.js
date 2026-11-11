/**
 * Copy diff (QA pack, tool 4, merged from diff check and copy doc review).
 *
 * One comparison is a reference document — pasted or loaded from a file —
 * aligned against the page, or against a selection when the reviewer made one.
 * The surgical case ("check this one paragraph") is just the small case: one
 * reference section against one page block.
 *
 * Three things shape the engine:
 *
 *  - **Sections align before sentences.** A document's section order rarely
 *    matches the rendered page, so sections are matched by overlap, unordered.
 *    Inside a pair, sentences almost never reorder, so they are aligned with an
 *    order-preserving LCS and a per-sentence word diff.
 *  - **Comparison is case-sensitive.** Copy review cares about casing; the old
 *    engine lowercased both sides and hid it. A change that survives only as
 *    casing gets its own rule so it can be muted as noise.
 *  - **Whitespace is always normalised.** That is noise suppression, not
 *    policy, and it keeps a reflowed paste from producing a hundred findings.
 *
 * Identity is (sentence on the page, expected sentence), so a re-run or a
 * second comparison proposing the same change lands on the same row and the
 * same Add to ticket / Leave as is decision.
 */

import { isOwnNode } from './qaDom.js';
import { makeFinding, normaliseText, sentenceBounds } from './qaFindings.js';
import { DEFAULT_BLOCK_SELECTOR, labelOf } from './qaText.js';
import {
  buildAnchor,
  resolveAnchor,
  subRange,
  textMap,
} from './textAnchor.js';

const MAX_TOKENS = 1500;
const MAX_SENTENCES = 200;
const MAX_SECTIONS = 200;
const MAX_BLOCKS = 800;
const MAX_FINDINGS = 100;
const MAX_LABEL = 80;

/** Two sentences are "the same sentence" above this token overlap. */
const MIN_SENTENCE_MATCH = 0.4;

/** Two blocks are "the same section" above this token overlap. */
const MIN_BLOCK_MATCH = 0.25;

/** Below this, the reference and the target are probably different passages. */
const LOW_OVERLAP = 0.25;

/** A reference this many times longer than the target is a paste mistake. */
const LONG_REFERENCE = 2.5;

function tokenize(text) {
  return String(text || '').match(/\S+/g) || [];
}

function collapse(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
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
 * How much of the reference section appears in the candidate block.
 *
 * Deliberately not `similarity`: a long page paragraph that contains the whole
 * section would score badly against a short reference under a max()-denominator
 * score, and lose to a shorter paragraph that shares a few words.
 */
function coverage(referenceSet, candidateSet) {
  if (referenceSet.size === 0) return 0;
  let shared = 0;
  referenceSet.forEach((word) => {
    if (candidateSet.has(word)) shared += 1;
  });
  return shared / referenceSet.size;
}

/**
 * Word-level LCS. `caseSensitive` exists because a copy review cares about
 * casing; the default stays case-insensitive for the older callers.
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
 * `sentenceBounds` is the splitter every other text tool uses, so an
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

/** Reference sections: blank-line separated paragraphs. */
export function splitSections(text) {
  return String(text || '')
    .split(/\n\s*\n/)
    .map((section) => section.trim())
    .filter(Boolean)
    .slice(0, MAX_SECTIONS);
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

/**
 * Pair reference sections with page blocks.
 *
 * Unordered on purpose: a briefing document's section order is not the rendered
 * order, so an order-preserving alignment would mispair everything after the
 * first reordering.
 */
export function alignSections(reference, pages) {
  const pageTokens = (pages || []).map(tokenSet);
  const used = new Set();
  const pairs = [];
  const unmatched = [];

  (reference || []).forEach((section, sectionIndex) => {
    const tokens = tokenSet(section);
    let best = -1;
    let score = 0;
    pageTokens.forEach((candidate, index) => {
      if (used.has(index)) return;
      const value = coverage(tokens, candidate);
      if (value > score) {
        score = value;
        best = index;
      }
    });

    if (best === -1 || score < MIN_BLOCK_MATCH) {
      unmatched.push({ text: section, index: sectionIndex });
      return;
    }
    used.add(best);
    pairs.push({ reference: section, pageIndex: best, score, sectionIndex });
  });

  return { pairs, unmatched };
}

function cleanLabel(value) {
  const text = collapse(value);
  if (text.length <= MAX_LABEL) return text;
  return `${text.slice(0, MAX_LABEL - 1).trimEnd()}\u2026`;
}

/**
 * Compare one aligned pair. `actualSentences` carry offsets so a changed
 * sentence can be located on the page; `occurrences` is shared across a
 * comparison so two identical sentences get distinct identities.
 */
export function compareSentences(actualSentences, expectedSentences, options = {}) {
  const label = options.label || '';
  const section = options.section || '';
  const lowConfidence = options.lowConfidence === true;
  const occurrences = options.occurrences || new Map();

  const { pairs, onlyActual, onlyExpected } = alignSentences(
    actualSentences,
    expectedSentences,
  );

  const out = [];

  function occurrenceOf(text) {
    const key = normaliseText(text);
    const seen = occurrences.get(key) || 0;
    occurrences.set(key, seen + 1);
    return seen;
  }

  function push({ actual, expected, segments, rule, severity, source }) {
    const occurrence = occurrenceOf(actual);
    out.push({
      actual,
      expected,
      segments,
      rule,
      severity,
      occurrence,
      keyParts: [actual, expected, occurrence],
      target: label,
      section,
      lowConfidence,
      source: source || null,
    });
  }

  pairs.forEach((pair) => {
    const actual = collapse(pair.actual.text);
    const expected = collapse(pair.expected.text);
    const segments = diffWords(actual, expected, { caseSensitive: true });
    if (!segments.some((segment) => segment.type !== 'same')) return;

    const insensitive = diffWords(actual, expected);
    const casingOnly = !insensitive.some((segment) => segment.type !== 'same');

    push({
      actual,
      expected,
      segments,
      rule: casingOnly ? 'casing' : 'wording',
      severity: casingOnly ? 'suggestion' : 'warning',
      source: pair.actual,
    });
  });

  onlyActual.forEach((sentence) => {
    const actual = collapse(sentence.text);
    push({
      actual,
      expected: '',
      segments: [{ type: 'removed', text: actual }],
      rule: 'wording',
      severity: 'warning',
      source: sentence,
    });
  });

  onlyExpected.forEach((sentence) => {
    const expected = collapse(sentence.text);
    push({
      actual: '',
      expected,
      segments: [{ type: 'added', text: expected }],
      rule: 'wording',
      severity: 'warning',
    });
  });

  return out;
}

/** Compare two strings. Kept for the tests and for a one-off comparison. */
export function compareText({ actualText, referenceText, label, lowConfidence = false } = {}) {
  return compareSentences(
    splitSentences(actualText),
    splitSentences(referenceText),
    { label, lowConfidence, section: '' },
  );
}

function targetRangeOf(target) {
  if (!target) return null;
  if (target.anchor) {
    const resolved = resolveAnchor(target.anchor);
    if (resolved) return resolved;
  }
  const range = target.range;
  if (range && range.startContainer && range.startContainer.isConnected) return range;
  return null;
}

/**
 * Page blocks with the text map needed to turn a sentence back into a Range.
 *
 * The block, not the sentence, is the unit the reference is aligned against; a
 * selection narrows which blocks are eligible rather than clipping one.
 */
function targetBlocks(targetRange) {
  const selector = DEFAULT_BLOCK_SELECTOR;
  const nodes = document.body ? Array.from(document.body.querySelectorAll(selector)) : [];
  const out = [];
  let matched = 0;

  for (const element of nodes) {
    if (isOwnNode(element)) continue;
    // A <p> inside a <td> would otherwise be compared twice.
    if (element.parentElement && element.parentElement.closest(selector)) continue;
    if (targetRange && !targetRange.intersectsNode(element)) continue;

    // Count every eligible block even past the cap, so a truncated scan can
    // say so instead of silently comparing the first N paragraphs of a long
    // page. A page of 200+ paragraphs is ordinary, and the paragraph that
    // matches the reference is often near the bottom.
    matched += 1;
    if (out.length >= MAX_BLOCKS) continue;

    let range;
    try {
      range = document.createRange();
      range.selectNodeContents(element);
    } catch (e) {
      continue;
    }
    const map = textMap(range);
    const text = collapse(map.text);
    if (text.length < 12) continue;
    out.push({ label: labelOf(element), text, map });
  }

  return { blocks: out, truncated: matched > out.length };
}

/**
 * Run every comparison and merge the findings.
 *
 * Comparisons are inputs, not runs: one run diffs all of them and produces one
 * result set, which is what puts several revisions on one page into the same
 * subtask without a second run state to keep in step.
 */
export function collectCopyDiff(input) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { ok: false, error: 'There is no page to compare against.' };
  }

  const listed = input && Array.isArray(input.comparisons) ? input.comparisons : [];
  const comparisons = listed.filter(
    (comparison) => comparison && typeof comparison.reference === 'string' && comparison.reference.trim(),
  );
  if (comparisons.length === 0) {
    return { ok: false, error: 'Paste or load a reference document first.' };
  }

  const findings = [];
  const previews = {};
  const seen = new Set();
  const results = [];
  const warnings = [];

  comparisons.forEach((comparison, index) => {
    const id = String(comparison.id || `c${index + 1}`);
    const label = cleanLabel(comparison.label) || `Comparison ${index + 1}`;

    let range = null;
    if (comparison.target) {
      range = targetRangeOf(comparison.target);
      if (!range) {
        results.push({
          id,
          label,
          status: 'failed',
          count: 0,
          error: 'The selected text is no longer on the page.',
        });
        return;
      }
    }

    const scanned = targetBlocks(range);
    const blocks = scanned.blocks;
    if (blocks.length === 0) {
      results.push({
        id,
        label,
        status: 'failed',
        count: 0,
        error: 'No page text was found to compare.',
      });
      return;
    }
    if (scanned.truncated) {
      warnings.push(`Only the first ${MAX_BLOCKS} paragraphs of this page were compared.`);
    }

    const sections = splitSections(comparison.reference);
    if (sections.length === 0) {
      results.push({ id, label, status: 'failed', count: 0, error: 'The reference is empty.' });
      return;
    }

    const { pairs, unmatched } = alignSections(sections, blocks.map((block) => block.text));
    const occurrences = new Map();
    const rows = [];

    pairs.forEach((pair) => {
      const block = blocks[pair.pageIndex];
      const targetWords = tokenSet(block.text).size;
      const referenceWords = tokenSet(pair.reference).size;
      const overlap = targetWords === 0 || referenceWords === 0
        ? 0
        : coverage(tokenSet(pair.reference), tokenSet(block.text));
      const lowConfidence = targetWords > 0
        && (overlap < LOW_OVERLAP || referenceWords > targetWords * LONG_REFERENCE);
      if (lowConfidence) {
        warnings.push(
          overlap < LOW_OVERLAP
            ? `\u201c${cleanLabel(pair.reference)}\u201d does not closely match ${block.label}.`
            : `\u201c${cleanLabel(pair.reference)}\u201d is much longer than ${block.label}.`,
        );
      }

      const compared = compareSentences(
        splitSentences(block.map.text),
        splitSentences(pair.reference),
        {
          label: block.label,
          section: cleanLabel(pair.reference),
          lowConfidence,
          occurrences,
        },
      );

      compared.forEach((row) => {
        rows.push({ row, block });
      });
    });

    unmatched.forEach((section) => {
      const text = collapse(section.text);
      rows.push({
        block: null,
        row: {
          actual: '',
          expected: text,
          segments: [{ type: 'added', text: text }],
          rule: 'wording',
          severity: 'warning',
          occurrence: 0,
          keyParts: ['', text, 0],
          target: '',
          section: cleanLabel(text),
          lowConfidence: false,
          source: null,
        },
      });
    });

    results.push({ id, label, status: 'ok', count: rows.length, error: '' });

    rows.forEach(({ row, block }) => {
      const finding = makeFinding('copy-diff', {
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
          section: row.section,
          // Which comparison produced this row: one work item, one ticket.
          comparison: id,
          lowConfidence: row.lowConfidence === true,
        },
      });
      if (seen.has(finding.key)) return;
      seen.add(finding.key);
      if (findings.length >= MAX_FINDINGS) return;
      findings.push(finding);

      // Preview data stays client-side: an anchor is a node path, which is
      // noise on the wire and meaningless to the server. A row with no anchor
      // still carries its sentence, so the preview can search for it.
      if (row.actual) {
        let anchor = null;
        let rawActual = row.actual;
        if (block && row.source) {
          const sentenceRange = subRange(block.map, row.source.start, row.source.end);
          if (sentenceRange) {
            rawActual = sentenceRange.toString().trim();
            anchor = buildAnchor(sentenceRange, rawActual);
          }
        }
        previews[finding.key] = { anchor, rawActual };
      }
    });
  });

  const failed = results.filter((result) => result.status === 'failed');
  if (findings.length === 0 && failed.length === results.length) {
    return { ok: false, error: failed[0].error || 'The comparison could not be run.', comparisons: results };
  }

  return {
    ok: true,
    comparisons: results,
    count: findings.length,
    findings,
    previews,
    note: warnings.join(' '),
  };
}

export function summariseDiff(result) {
  if (!result || result.ok !== true) {
    return result && result.error ? result.error : 'Could not compare';
  }
  const count = Number(result.count) || 0;
  const said = Array.isArray(result.comparisons)
    ? result.comparisons.filter((entry) => entry.status === 'ok').length
    : 0;
  if (count === 0) return 'No differences';
  const noun = count === 1 ? 'difference' : 'differences';
  if (said > 1) return `${count} ${noun} across ${said} comparisons`;
  return `${count} ${noun}`;
}

/**
 * Finding identity (QA pack, tranche 1).
 *
 * Every tool emits findings. The review layer needs to know whether the finding
 * in front of it is the same one it saw on the last run — otherwise a Keep/Stet
 * decision dies the moment the page is re-scanned, and nobody triages twice.
 *
 * Identity is a canonical string, not a hash: keys are stored in decisions,
 * printed in harness failures and shown in the panel's debug view, and a hash
 * would cost all of that for no benefit at these volumes.
 *
 * The discriminating parts are per tool (a sentence and a word for spelling, a
 * selector and two values for the style guide). This module owns the assembly
 * and normalisation so two tools cannot disagree about whitespace or case.
 */

/** Unit separator: cannot appear in normalised text, so parts cannot collide. */
export const KEY_SEPARATOR = '\u001f';

/** Context is capped so a decision key stays small; the tail is hashed. */
export const MAX_CONTEXT = 160;

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'vs', 'etc', 'inc', 'ltd', 'co',
  'st', 'no', 'fig', 'approx', 'e.g', 'i.e', 'a.m', 'p.m',
]);

function collapse(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();
}

/** FNV-1a, 32 bit. Only used to disambiguate truncated context. */
function shortHash(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Lowercases, collapses whitespace and trims. Longer text keeps its first
 * `maxLength` characters and a hash of the whole, so two sentences that share
 * an opening cannot be mistaken for each other.
 */
export function normaliseText(value, maxLength = MAX_CONTEXT) {
  const text = collapse(value);
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength).trimEnd()}~${shortHash(text)}`;
}

function part(value) {
  return normaliseText(value).split(KEY_SEPARATOR).join(' ');
}

/** Canonical key. `parts` are the tool's discriminating facts, in a fixed order. */
export function findingKey(tool, rule, parts = []) {
  const head = [part(tool), part(rule)];
  const tail = (Array.isArray(parts) ? parts : [parts]).map(part);
  return head.concat(tail).join(KEY_SEPARATOR);
}

/**
 * Builds a finding with a stable key.
 *
 * `keyParts` are the facts that make this finding distinct. A tool that omits
 * them gets target + message, which is predictable but changes when the copy
 * does — fine for a retrofit, not for a tool with a real identity to offer.
 */
export function makeFinding(tool, input = {}) {
  const rule = input.rule || input.id || 'finding';
  const target = input.target || '';
  const keyParts = Array.isArray(input.keyParts)
    ? input.keyParts
    : [target, input.message];
  return {
    key: input.key || findingKey(tool, rule, keyParts),
    tool,
    rule: String(rule),
    severity: input.severity || 'warning',
    target,
    message: input.message || '',
    fix: input.fix || '',
    evidence: input.evidence || null,
  };
}

/** Adds identity to an existing tool's finding without rewriting the tool. */
export function withKey(tool, finding) {
  if (finding && finding.key) return finding;
  return makeFinding(tool, finding || {});
}

/**
 * The word or phrase an ignore list would match, if this finding has one.
 *
 * Tools disagree about where they put it (spelling keeps `word`, grammar keeps
 * `snippet`, newer tools use `evidence`), so the lookup is centralised rather
 * than repeated in the panel and the filter.
 */
export function ignoredTermOf(finding) {
  if (!finding || typeof finding !== 'object') return '';
  const candidates = [
    finding.word,
    finding.evidence && finding.evidence.word,
    finding.evidence && finding.evidence.matched,
    finding.snippet,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim().toLowerCase();
    }
  }
  return '';
}

/**
 * Where a finding went, when it was suppressed rather than raised.
 *
 * `skipped` is returned instead of being thrown away: a dictionary word hides a
 * finding for everyone, and a wrong entry has to be visible somewhere. The panel
 * lists what was skipped on demand and the ticket records it.
 */
export function filterSuppressedResult(result, { dictionary = [], ignored = [] } = {}) {
  if (!result || result.ok !== true || !Array.isArray(result.findings)) return result;

  const toWord = (entry) => (entry && typeof entry === 'object' ? entry.word : entry);
  const dictionaryWords = new Set(
    (Array.isArray(dictionary) ? dictionary : [])
      .map(toWord)
      .map((word) => String(word || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const canvasTerms = new Set(
    (Array.isArray(ignored) ? ignored : [])
      .map((entry) => (entry && typeof entry === 'object' ? entry.term : entry))
      .map((term) => String(term || '').trim().toLowerCase())
      .filter(Boolean),
  );

  if (dictionaryWords.size === 0 && canvasTerms.size === 0) {
    return { ...result, skipped: [] };
  }

  const kept = [];
  const skipped = [];
  result.findings.forEach((finding) => {
    const term = ignoredTermOf(finding);
    if (term && dictionaryWords.has(term)) {
      skipped.push({ finding, term, source: 'dictionary' });
      return;
    }
    if (term && canvasTerms.has(term)) {
      skipped.push({ finding, term, source: 'canvas' });
      return;
    }
    kept.push(finding);
  });

  if (skipped.length === 0) return { ...result, skipped: [] };
  return { ...result, findings: kept, ignored: skipped.length, skipped };
}

/** Drops findings the canvas has already agreed to ignore (Q17). */
export function filterIgnoredResult(result, terms) {
  if (!result || result.ok !== true || !Array.isArray(result.findings)) return result;
  const ignored = new Set(
    (Array.isArray(terms) ? terms : [])
      .map((entry) => (entry && typeof entry === 'object' ? entry.term : entry))
      .filter((term) => typeof term === 'string' && term.trim().length > 0)
      .map((term) => term.trim().toLowerCase()),
  );
  if (ignored.size === 0) return result;

  const kept = result.findings.filter((finding) => !ignored.has(ignoredTermOf(finding)));
  if (kept.length === result.findings.length) return result;
  return { ...result, findings: kept, ignored: result.findings.length - kept.length };
}

function isTerminator(text, index) {
  const char = text[index];
  if (char !== '.' && char !== '!' && char !== '?') return false;
  const next = text[index + 1];
  if (next !== undefined && !/\s/.test(next)) return false;
  if (char === '.') {
    const before = text.slice(Math.max(0, index - 12), index).toLowerCase();
    const word = (before.match(/([a-z.]+)$/) || [])[1] || '';
    if (ABBREVIATIONS.has(word)) return false;
    if (/\d$/.test(before)) return false;
  }
  return true;
}

/** Start and end offsets of the sentence containing `index`. */
export function sentenceBounds(text, index, length = 0) {
  const source = String(text == null ? '' : text);
  const size = source.length;
  const start = Math.max(0, Math.min(index, size));
  const finish = Math.max(start, Math.min(start + length, size));

  let from = 0;
  for (let cursor = start - 1; cursor >= 0; cursor -= 1) {
    if (isTerminator(source, cursor)) {
      from = cursor + 1;
      break;
    }
  }

  let to = size;
  for (let cursor = finish; cursor < size; cursor += 1) {
    if (isTerminator(source, cursor)) {
      to = cursor + 1;
      break;
    }
  }

  while (from < size && /\s/.test(source[from])) from += 1;
  return { start: from, end: to };
}

export function sentenceAround(text, index, length = 0) {
  const source = String(text == null ? '' : text);
  const bounds = sentenceBounds(source, index, length);
  return source.slice(bounds.start, bounds.end);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** How many times `word` appears as a whole word before `index`. */
export function wordOccurrence(text, word, index) {
  const source = String(text == null ? '' : text).slice(0, Math.max(0, index));
  const needle = String(word == null ? '' : word).trim();
  if (!needle) return 0;
  const pattern = new RegExp(`(?:^|[^a-z0-9'])${escapeRegExp(needle.toLowerCase())}(?=[^a-z0-9']|$)`, 'gi');
  return (source.match(pattern) || []).length;
}

/**
 * Key parts for a text finding: the containing sentence, the matched word or
 * phrase, and its occurrence within that sentence.
 *
 * The sentence — not the whole block — is what makes Q17 behave: editing the
 * sentence produces a new finding, editing elsewhere in the paragraph does not.
 */
export function textFindingParts(text, index, length, matched) {
  const source = String(text == null ? '' : text);
  const bounds = sentenceBounds(source, index, length);
  const sentence = source.slice(bounds.start, bounds.end);
  const relative = Math.max(0, index - bounds.start);
  return [sentence, matched, wordOccurrence(sentence, matched, relative)];
}

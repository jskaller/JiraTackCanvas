/**
 * Spelling (QA pack, tool 1).
 *
 * The page world only extracts text. The dictionary and the checker live in
 * the extension: bundled languages in its own bundle, uploaded ones parsed in
 * the offscreen document (never on the page's main thread). The SDK stays
 * small and the bookmarklet never downloads words it may not use.
 *
 * Selection mode (tranche 3): with text selected the scan checks only that
 * text. Reviewers reach for this constantly — a headline, a legal paragraph —
 * and scanning the whole page instead turns a two-second check into a list of
 * issues they did not ask about.
 */

import { makeFinding, sentenceAround, textFindingParts } from './qaFindings.js';
import { collectTextBlocks, pagePositionOf, wordRange } from './qaText.js';
import { buildAnchor } from './textAnchor.js';

// A long page is checked in batches: one request per 150 blocks keeps each
// message small and lets the panel say how far it has got, and 2000 blocks is
// the whole of any page worth reviewing rather than the first screenful.
const BATCH_BLOCKS = 150;
const MAX_BLOCKS = 10000;
// After one batch, this share of unrecognised words means the dictionary does
// not match the page. Continuing produces thousands of false findings and
// takes a minute; saying so is the useful answer.
// A French page checked with English still recognises about a quarter of its
// distinct words, so the alarm sits at 40%: well above a jargon-heavy page in
// the right language, well below a page in the wrong one.
const MISMATCH_SHARE = 0.4;
const MISMATCH_MIN_WORDS = 40;
// A list backstop for memory, not a scan cap: the page is always read to the
// end, and the summary says how many findings were listed. Marking is capped
// separately in the panel, because every mark is DOM work.
const MAX_FINDINGS = 5000;

export const SPELLING_RULE_BY_ID = new Map([
  ['dictionary', {
    label: 'Misspelling',
    category: 'Dictionary',
    description: 'Not found in the selected dictionary or glossaries. Use Not a problem to ignore it here, or add a proper noun to Custom Terms.',
  }],
]);

function requestScan(blocks, packs, language, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const requestId = `spell-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve({ ok: false, error: 'The spelling scan timed out.' });
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'spelling-result') return;
      if (data.requestId !== requestId || settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data.result || { ok: false, error: 'No result from the extension.' });
    }

    window.addEventListener('message', onMessage);
    window.postMessage({
      source: 'jiratack',
      type: 'spelling-request',
      requestId,
      blocks,
      // Pack words are checked before the dictionary; they are data, not code.
      packs: Array.isArray(packs) ? packs : [],
      // Which base dictionary to check with. `auto` is resolved before this.
      // A downloaded pair is registered once in the extension and deliberately
      // not sent with each scan: it is megabytes per request.
      language: typeof language === 'string' ? language : 'en',
    }, '*');
  });
}

/**
 * Ask the extension for one catalogue dictionary.
 *
 * The extension fetches the pinned pair, verifies its size and digest, parses
 * it off the page thread and registers it for this session. The page never
 * sees the bytes, and a page CSP cannot block the download.
 */
export function downloadDictionary(entry, timeoutMs = 90000) {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !window.postMessage) {
      resolve({ ok: false, error: 'The dictionary can only be loaded in the browser extension.' });
      return;
    }
    const requestId = `dict-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve({ ok: false, error: 'The dictionary took too long to download.' });
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'dictionary-download-result') return;
      if (data.requestId !== requestId || settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data.result || { ok: false, error: 'No answer from the extension.' });
    }

    window.addEventListener('message', onMessage);
    window.postMessage({
      source: 'jiratack',
      type: 'dictionary-download-request',
      requestId,
      code: entry && entry.id,
      affUrl: entry && entry.affUrl,
      dicUrl: entry && entry.dicUrl,
      affBytes: entry && entry.affBytes,
      dicBytes: entry && entry.dicBytes,
      affSha256: entry && entry.affSha256,
      dicSha256: entry && entry.dicSha256,
    }, '*');
  });
}

/** Say what the scan is doing; the panel prefixes "Running…" and its timer. */
function announce(done, total, words) {
  if (typeof window === 'undefined' || !window.dispatchEvent) return;
  const count = words > 0 ? ` \u00b7 ${words.toLocaleString('en-US')} words` : '';
  const label = done <= 0
    ? `scanning ${total} ${total === 1 ? 'block' : 'blocks'}`
    : `${done} of ${total} blocks${count}`;
  window.dispatchEvent(new CustomEvent('jiratack:qa-phase', {
    detail: { tool: 'spelling', label, done, total, words: words || 0 },
  }));
}

/**
 * Turns a scan into findings.
 *
 * Identity is (sentence, word): a reworded sentence is a different finding,
 * while an edit elsewhere in the block leaves a stet intact. The bundle reports
 * one issue per distinct word per block, so the occurrence is always the first
 * one in that block.
 */
export function buildFindings(blocks, scanned) {
  const findings = [];
  const scannedBlocks = (scanned && scanned.blocks) || [];

  blocks.forEach((block, index) => {
    const scannedBlock = scannedBlocks[index];
    if (!scannedBlock) return;

    (scannedBlock.issues || []).forEach((issue) => {
      const word = String(issue.word || '');
      if (!word) return;
      const text = String(block.text || '');
      const at = text.toLowerCase().indexOf(word.toLowerCase());
      const parts = at >= 0
        ? textFindingParts(text, at, word.length, word)
        : [text, word, 0];
      const suggestions = Array.isArray(issue.suggestions) ? issue.suggestions : [];
      const suggestion = suggestions.length > 0 ? ` \u2192 ${suggestions.join(', ')}` : '';

      // An anchor lets the panel mark this word on the page, and lets the
      // ticket say where it is without a selector. `wordRange` is a page-world
      // concern, so it is resolved here rather than posted to the extension.
      let anchor = null;
      if (block.element) {
        const range = wordRange(block.element, word);
        if (range) {
          try {
            anchor = buildAnchor(range, word);
          } catch (e) {
            anchor = null;
          }
        }
      }

      // Measured here, for findings only. Measuring every block during
      // extraction forces a layout per block, which on a long page is the
      // difference between a second and a minute.
      const percent = block.element ? pagePositionOf(block.element) : null;
      findings.push(makeFinding('spelling', {
        rule: 'dictionary',
        severity: 'warning',
        target: block.label || '',
        placement: percent === null ? '' : `${percent}% down this page`,
        message: `"${word}"${suggestion}`,
        keyParts: parts,
        evidence: {
          word,
          suggestions,
          sentence: at >= 0 ? sentenceAround(text, at, word.length) : text,
          percent: percent === null ? null : String(percent),
          anchor,
        },
      }));
    });
  });

  return findings;
}

/**
 * One row per misspelled word, with every place it appears.
 *
 * A news page repeats "des" in fifty blocks. Fifty rows, fifty badges and
 * fifty identical tickets is noise; one row saying "des · 57 places" is the
 * finding. Marks still cover every occurrence, because seeing where matters.
 */
function groupByWord(findings) {
  const byWord = new Map();
  findings.forEach((finding) => {
    const evidence = finding.evidence || {};
    const word = String(evidence.word || '').toLowerCase();
    const key = word || finding.key;
    const occurrence = {
      sentence: evidence.sentence || '',
      percent: evidence.percent || null,
      anchor: evidence.anchor || null,
    };
    const existing = byWord.get(key);
    if (!existing) {
      byWord.set(key, {
        ...finding,
        count: 1,
        evidence: { ...evidence, occurrences: [occurrence] },
      });
      return;
    }
    existing.count += 1;
    if (Array.isArray(existing.evidence.occurrences)) {
      existing.evidence.occurrences.push(occurrence);
    }
  });

  return Array.from(byWord.values()).map((finding) => (
    finding.count > 1
      ? { ...finding, message: `${finding.message} \u00b7 ${finding.count} places` }
      : finding
  ));
}

export async function collectSpellingIssues(packWords, language, options = {}) {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }
  const languageName = String(options.name || language || '').trim()
    || String(language || '').toUpperCase();
  const languageWords = Number(options.words) > 0 ? Number(options.words) : null;

  // The page, not the top of it. The old 60-block cap is why a long page was
  // checked only as far as the fold and then reported as if it were complete.
  const blocks = collectTextBlocks({ maxBlocks: MAX_BLOCKS });
  const hidden = Number.isFinite(blocks.skipped) ? blocks.skipped : 0;
  const selection = blocks.length === 1 && blocks[0].selection === true;
  if (blocks.length === 0) {
    return { ok: true, blocks: 0, findings: [], note: 'No text to check.' };
  }

  const total = blocks.length;
  const findings = [];
  let checked = 0;
  let unknown = 0;
  let names = 0;
  let covered = 0;
  let capped = false;
  announce(0, total, 0);

  for (let start = 0; start < total; start += BATCH_BLOCKS) {
    const slice = blocks.slice(start, start + BATCH_BLOCKS);
    // DOM nodes cannot be structured-cloned, so the scan payload is text only;
    // the elements stay here to anchor the findings that come back.
    const payload = slice.map((block) => ({ label: block.label, text: block.text }));
    let result = await requestScan(payload, packWords, language);
    if ((!result || result.ok !== true)
      && /timed out/i.test(String((result && result.error) || ''))) {
      // A dropped message (a page or worker restarting) is not a slow scan.
      // One retry of the same batch is cheap; a reviewer should not lose a
      // whole run to it.
      result = await requestScan(payload, packWords, language);
    }
    if (!result || result.ok !== true) {
      const error = (result && result.error) || 'The spelling scan failed.';
      return {
        ok: false,
        blocks: total,
        // Say how far it got; a short result must not look like a whole page.
        error: total > BATCH_BLOCKS
          ? `${error} (checked ${Math.min(start, total)} of ${total} blocks)`
          : error,
      };
    }
    for (const finding of buildFindings(slice, result)) {
      if (findings.length >= MAX_FINDINGS) { capped = true; break; }
      findings.push(finding);
    }
    checked += Number(result.checked) || 0;
    unknown += Number(result.unknown) || 0;
    names += Number(result.names) || 0;
    covered = Math.min(start + slice.length, total);
    announce(covered, total, checked);

    // A wrong dictionary is visible in the first batch. Stop rather than
    // flagging every word on a long page; a page that starts clean but is
    // mostly unknown further down is the same problem.
    if (checked >= MISMATCH_MIN_WORDS && unknown / checked > MISMATCH_SHARE) {
      return {
        ok: false,
        error: `This page does not look like it is written in ${languageName}: `
          + `${Math.round((unknown / checked) * 100)}% of its words are not in the `
          + `${languageName} dictionary. If it is in another language, choose the right one `
          + 'with Dictionaries\u2026, or check that the uploaded pack is the language it says.',
      };
    }
  }

  return {
    ok: true,
    blocks: total,
    capped,
    dictionaryName: languageName,
    dictionaryWords: languageWords,
    truncated: blocks.truncated === true,
    checked,
    unknown,
    names,
    // `hidden` is blocks nobody can see; `skipped` on a result means findings
    // the dictionary or canvas ignore list suppressed. Different facts.
    hidden,
    selection,
    // One row per word; `places` is how many occurrences those rows cover.
    findings: groupByWord(findings),
    places: findings.reduce((sum, finding) => sum + (finding.count || 1), 0),
  };
}

export function summariseSpelling(result) {
  if (!result || result.ok !== true) return 'Could not check';
  if (result.note) return 'No text to check';
  // Thousands of hidden menu nodes produce a number nobody can use; past a
  // point, saying so is more useful than counting.
  const hidden = Number.isFinite(result.hidden) && result.hidden > 0
    ? (result.hidden > 200
      ? ' \u00b7 hidden text skipped'
      : ` \u00b7 ${result.hidden} hidden skipped`)
    : '';
  // Say how much of the page was read once it is more than a screenful: "no
  // misspellings" over 12 blocks and over 800 are different claims.
  const coverage = Number.isFinite(result.blocks) && result.blocks > 60
    ? ` \u00b7 ${result.blocks} blocks${result.truncated ? ' (rest of page not checked)' : ''}`
    : '';
  const capped = result.capped === true
    ? ` \u00b7 stopped at ${Number(result.findings.length).toLocaleString('en-US')} findings`
    : '';
  // Names are skipped on purpose; saying how many keeps that visible rather
  // than looking like words the checker silently missed.
  const names = Number.isFinite(result.names) && result.names > 0
    ? ` \u00b7 ${result.names} name${result.names === 1 ? '' : 's'} skipped`
    : '';
  if (!result.findings || result.findings.length === 0) {
    return `No misspellings${coverage}${names}${hidden}`;
  }
  const prefix = result.selection ? 'Selection: ' : '';
  const count = result.findings.length === 1 ? 'misspelling' : 'misspellings';
  // Grouped rows: say how many places those words occupy, or "des" looks like
  // one typo when the page has fifty.
  const places = Number(result.places) > result.findings.length
    ? ` \u00b7 ${Number(result.places).toLocaleString('en-US')} places`
    : '';
  return `${prefix}${result.findings.length} ${count}${places}${coverage}${capped}${names}${hidden}`;
}

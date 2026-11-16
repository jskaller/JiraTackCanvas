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
import { collectTextBlocks, wordRange } from './qaText.js';
import { buildAnchor } from './textAnchor.js';

export { collectTextBlocks };

// A long page is checked in batches: one request per 150 blocks keeps each
// message small and lets the panel say how far it has got, and 2000 blocks is
// the whole of any page worth reviewing rather than the first screenful.
const BATCH_BLOCKS = 150;
const MAX_BLOCKS = 2000;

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
      // An uploaded pair is registered once (see `registerDictionary`) and is
      // deliberately not sent with each scan: it is megabytes per request.
      language: typeof language === 'string' ? language : 'en',
    }, '*');
  });
}

/**
 * Parse an uploaded dictionary in the extension, once per session.
 *
 * This is the step that used to ride along with every scan. Registering it up
 * front means the scan request is text only, and a failure here is reported
 * instead of quietly checking a French page with the English words.
 */
export function registerDictionary(language, aff, dic, timeoutMs = 60000) {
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
      resolve({ ok: false, error: 'The dictionary took too long to load.' });
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'dictionary-result') return;
      if (data.requestId !== requestId || settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data.result || { ok: false, error: 'No answer from the extension.' });
    }

    window.addEventListener('message', onMessage);
    window.postMessage({
      source: 'jiratack',
      type: 'dictionary-request',
      requestId,
      language,
      aff,
      dic,
    }, '*');
  });
}

/** Say what the scan is doing; a long page takes several requests now. */
function announce(done, total) {
  if (typeof window === 'undefined' || !window.dispatchEvent) return;
  // Stays in the "Running" shape the panel and the harness use to mean "not
  // finished yet"; a bare count would read as a result.
  const label = done <= 0
    ? `Running\u2026 scanning ${total} ${total === 1 ? 'block' : 'blocks'}`
    : `Running\u2026 ${done} of ${total} blocks`;
  window.dispatchEvent(new CustomEvent('jiratack:qa-phase', {
    detail: { tool: 'spelling', label, done, total },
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

      const percent = Number.isFinite(block.position) ? block.position : null;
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

export async function collectSpellingIssues(packWords, language) {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  // The page, not the top of it. The old 60-block cap is why a long page was
  // checked only as far as the fold and then reported as if it were complete.
  const blocks = collectTextBlocks({ maxBlocks: MAX_BLOCKS });
  const hidden = Number.isFinite(blocks.skipped) ? blocks.skipped : 0;
  const selection = blocks.length === 1 && blocks[0].selection === true;
  if (blocks.length === 0) {
    return { ok: true, blocks: 0, findings: [], note: 'No text to check.' };
  }

  const total = blocks.length;
  const scanned = [];
  announce(0, total);

  for (let start = 0; start < total; start += BATCH_BLOCKS) {
    const slice = blocks.slice(start, start + BATCH_BLOCKS);
    // DOM nodes cannot be structured-cloned, so the scan payload is text only;
    // the elements stay here to anchor the findings that come back.
    const payload = slice.map((block) => ({ label: block.label, text: block.text }));
    const result = await requestScan(payload, packWords, language);
    if (!result || result.ok !== true) {
      const error = (result && result.error) || 'The spelling scan failed.';
      return {
        ok: false,
        blocks: total,
        // Say how far it got; a short result must not look like a whole page.
        error: total > BATCH_BLOCKS
          ? `${error} (checked ${scanned.length} of ${total} blocks)`
          : error,
      };
    }
    scanned.push(...(Array.isArray(result.blocks) ? result.blocks : []));
    announce(scanned.length, total);
  }

  return {
    ok: true,
    blocks: total,
    // `hidden` is blocks nobody can see; `skipped` on a result means findings
    // the dictionary or canvas ignore list suppressed. Different facts.
    hidden,
    selection,
    findings: buildFindings(blocks, { blocks: scanned }),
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
    ? ` \u00b7 ${result.blocks} blocks`
    : '';
  if (!result.findings || result.findings.length === 0) {
    return `No misspellings${coverage}${hidden}`;
  }
  const prefix = result.selection ? 'Selection: ' : '';
  const count = result.findings.length === 1 ? 'misspelling' : 'misspellings';
  return `${prefix}${result.findings.length} ${count}${coverage}${hidden}`;
}

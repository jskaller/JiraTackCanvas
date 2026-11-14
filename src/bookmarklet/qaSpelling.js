/**
 * Spelling (QA pack, tool 1).
 *
 * The page world only extracts text; the dictionary lives in the extension's
 * own bundle and is injected on demand, so the SDK stays small and the
 * bookmarklet never downloads 600 KB of words it may not use.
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

function requestScan(blocks, packs, language, dictionary, timeoutMs = 30000) {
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
      language: typeof language === 'string' ? language : 'en',
      // An uploaded language pair, fetched by the host. Bundled languages send
      // nothing here.
      dictionary: dictionary && typeof dictionary.aff === 'string' && typeof dictionary.dic === 'string'
        ? { aff: dictionary.aff, dic: dictionary.dic }
        : null,
    }, '*');
  });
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

export async function collectSpellingIssues(packWords, language, dictionary) {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const blocks = collectTextBlocks();
  if (blocks.length === 0) {
    return { ok: true, blocks: 0, findings: [], note: 'No text to check.' };
  }

  // DOM nodes cannot be structured-cloned, so the scan payload is text only;
  // the elements stay here to anchor the findings that come back.
  const payload = blocks.map((block) => ({ label: block.label, text: block.text }));
  const result = await requestScan(payload, packWords, language, dictionary);
  if (!result || result.ok !== true) return result;

  return {
    ok: true,
    blocks: blocks.length,
    // `hidden` is blocks nobody can see; `skipped` on a result means findings
    // the dictionary or canvas ignore list suppressed. Different facts.
    hidden: Number.isFinite(blocks.skipped) ? blocks.skipped : 0,
    selection: blocks.length === 1 && blocks[0].selection === true,
    findings: buildFindings(blocks, result).slice(0, 150),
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
  if (!result.findings || result.findings.length === 0) return `No misspellings${hidden}`;
  const prefix = result.selection ? 'Selection: ' : '';
  const count = result.findings.length === 1 ? 'misspelling' : 'misspellings';
  return `${prefix}${result.findings.length} ${count}${hidden}`;
}

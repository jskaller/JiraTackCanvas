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

import { isOwnNode } from './qaDom.js';
import { makeFinding, sentenceAround, textFindingParts } from './qaFindings.js';

const BLOCK_SELECTOR = 'p, li, blockquote, dd, figcaption, td, h1, h2, h3, h4, h5, h6';
const MAX_BLOCKS = 60;
const MIN_SELECTION = 8;
const MAX_BLOCK_TEXT = 4000;

function label(element) {
  const tag = element.tagName.toLowerCase();
  if (element.id) return `${tag}#${element.id}`;
  const cls = String(element.className || '').trim().split(/\s+/)[0];
  return cls ? `${tag}.${cls}` : tag;
}

export function selectedText() {
  if (typeof window === 'undefined' || !window.getSelection) return '';
  try {
    return String(window.getSelection().toString() || '').replace(/\s+/g, ' ').trim();
  } catch (e) {
    return '';
  }
}

export function collectTextBlocks() {
  const selection = selectedText();
  if (selection.length >= MIN_SELECTION) {
    return [{ label: 'selection', text: selection.slice(0, MAX_BLOCK_TEXT) }];
  }

  const blocks = [];
  const nodes = document.body ? document.body.querySelectorAll(BLOCK_SELECTOR) : [];
  for (let index = 0; index < nodes.length && blocks.length < MAX_BLOCKS; index += 1) {
    if (isOwnNode(nodes[index])) continue;
    const text = (nodes[index].textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 12) continue;
    blocks.push({ label: label(nodes[index]), text: text.slice(0, MAX_BLOCK_TEXT) });
  }
  return blocks;
}

function requestScan(blocks, timeoutMs = 30000) {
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
    window.postMessage({ source: 'jiratack', type: 'spelling-request', requestId, blocks }, '*');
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

      findings.push(makeFinding('spelling', {
        rule: 'dictionary',
        severity: 'warning',
        target: block.label,
        message: `"${word}"${suggestion}`,
        keyParts: parts,
        evidence: {
          word,
          suggestions,
          sentence: at >= 0 ? sentenceAround(text, at, word.length) : text,
        },
      }));
    });
  });

  return findings;
}

export async function collectSpellingIssues() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const blocks = collectTextBlocks();
  if (blocks.length === 0) {
    return { ok: true, blocks: 0, findings: [], note: 'No text to check.' };
  }

  const result = await requestScan(blocks);
  if (!result || result.ok !== true) return result;

  return {
    ok: true,
    blocks: blocks.length,
    selection: blocks.length === 1 && blocks[0].label === 'selection',
    findings: buildFindings(blocks, result).slice(0, 150),
  };
}

export function summariseSpelling(result) {
  if (!result || result.ok !== true) return 'Could not check';
  if (result.note) return 'No text to check';
  if (!result.findings || result.findings.length === 0) return 'No misspellings';
  const prefix = result.selection ? 'Selection: ' : '';
  return `${prefix}${result.findings.length} ${result.findings.length === 1 ? 'misspelling' : 'misspellings'}`;
}

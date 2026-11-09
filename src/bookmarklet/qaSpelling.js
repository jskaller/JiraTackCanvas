/**
 * Spelling (QA pack, tool 1).
 *
 * The page world only extracts text; the dictionary lives in the extension's
 * own bundle and is injected on demand, so the SDK stays small and the
 * bookmarklet never downloads 600 KB of words it may not use.
 */

import { isOwnNode } from './qaDom.js';
const BLOCK_SELECTOR = 'p, li, blockquote, dd, figcaption, td, h1, h2, h3, h4, h5, h6';
const MAX_BLOCKS = 60;

function label(element) {
  const tag = element.tagName.toLowerCase();
  if (element.id) return `${tag}#${element.id}`;
  const cls = String(element.className || '').trim().split(/\s+/)[0];
  return cls ? `${tag}.${cls}` : tag;
}

export function collectTextBlocks() {
  const blocks = [];
  const nodes = document.body ? document.body.querySelectorAll(BLOCK_SELECTOR) : [];
  for (let index = 0; index < nodes.length && blocks.length < MAX_BLOCKS; index += 1) {
    if (isOwnNode(nodes[index])) continue;
    const text = (nodes[index].textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 12) continue;
    blocks.push({ label: label(nodes[index]), text: text.slice(0, 4000) });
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

  const findings = [];
  (result.blocks || []).forEach((block) => {
    (block.issues || []).forEach((issue) => {
      const suggestion = issue.suggestions && issue.suggestions.length
        ? ` \u2192 ${issue.suggestions.join(', ')}`
        : '';
      findings.push({
        id: `spelling:${findings.length}`,
        message: `"${issue.word}"${suggestion}`,
        target: block.label,
        severity: 'warning',
        word: issue.word,
      });
    });
  });

  return { ok: true, blocks: blocks.length, findings: findings.slice(0, 150) };
}

export function summariseSpelling(result) {
  if (!result || result.ok !== true) return 'Could not check';
  if (result.note) return 'No text to check';
  if (!result.findings || result.findings.length === 0) return 'No misspellings';
  return `${result.findings.length} ${result.findings.length === 1 ? 'misspelling' : 'misspellings'}`;
}

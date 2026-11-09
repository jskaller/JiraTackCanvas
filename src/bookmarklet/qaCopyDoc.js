/**
 * Copy doc review (QA pack, tool 5).
 *
 * Compares a pasted reference document with the copy on the page. The hard part
 * is not the diff — that engine already exists — but deciding which paragraphs
 * correspond before comparing them, because a reference doc is usually
 * reorganised, reordered or abridged.
 *
 * Alignment is greedy: each reference block takes the page block with the
 * highest word overlap that is still unclaimed. That is good enough to catch
 * wording drift, and dishonest results (a block compared with an unrelated one)
 * are reported as unmatched instead of diffed.
 */

import { diffWords } from './qaDiff.js';

import { isOwnNode } from './qaDom.js';
const BLOCK_SELECTOR = 'p, li, blockquote, dd, figcaption, h1, h2, h3, h4, h5, h6';
const MIN_OVERLAP = 0.25;
const MAX_BLOCKS = 60;

function tokenSet(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .match(/[a-z0-9']+/g) || [],
  );
}

function overlap(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  a.forEach((word) => {
    if (b.has(word)) shared += 1;
  });
  return shared / Math.max(a.size, b.size);
}

export function splitBlocks(text) {
  const raw = String(text || '');
  const byParagraph = raw.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  if (byParagraph.length > 1) return byParagraph.slice(0, MAX_BLOCKS);
  // A single paragraph: fall back to sentences so alignment still has something
  // to work with.
  return raw
    .split(/(?<=[.!?])\s+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .slice(0, MAX_BLOCKS);
}

export function pageCopy() {
  const selection = String((window.getSelection && window.getSelection().toString()) || '').trim();
  if (selection) return selection;

  const blocks = [];
  const nodes = document.body ? document.body.querySelectorAll(BLOCK_SELECTOR) : [];
  for (let index = 0; index < nodes.length && blocks.length < MAX_BLOCKS; index += 1) {
    if (isOwnNode(nodes[index])) continue;
    const text = (nodes[index].textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length >= 12) blocks.push(text);
  }
  return blocks.join('\n\n');
}

export function alignBlocks(referenceBlocks, pageBlocks) {
  const pageTokens = pageBlocks.map(tokenSet);
  const used = new Set();
  const pairs = [];
  const unmatched = [];

  referenceBlocks.forEach((block) => {
    const tokens = tokenSet(block);
    let bestIndex = -1;
    let bestScore = 0;
    pageTokens.forEach((candidate, index) => {
      if (used.has(index)) return;
      const score = overlap(tokens, candidate);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    });

    if (bestIndex === -1 || bestScore < MIN_OVERLAP) {
      unmatched.push(block);
      return;
    }
    used.add(bestIndex);
    pairs.push({ reference: block, page: pageBlocks[bestIndex], score: bestScore });
  });

  return { pairs, unmatched };
}

export function collectCopyDocIssues(referenceText) {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }
  if (!String(referenceText || '').trim()) {
    return { ok: false, error: 'Paste the reference document first.' };
  }

  const page = pageCopy();
  if (!page) {
    return { ok: true, blocks: 0, findings: [], note: 'No copy found on the page.' };
  }

  const referenceBlocks = splitBlocks(referenceText);
  const pageBlocks = splitBlocks(page);
  const { pairs, unmatched } = alignBlocks(referenceBlocks, pageBlocks);

  const findings = [];

  unmatched.forEach((block) => {
    findings.push({
      id: `copy-missing:${findings.length}`,
      message: `Not found on the page: "${block.slice(0, 90)}${block.length > 90 ? '\u2026' : ''}"`,
      target: 'reference',
      severity: 'error',
    });
  });

  pairs.forEach((pair) => {
    const changes = diffWords(pair.page, pair.reference).filter((change) => change.type !== 'same');
    if (changes.length === 0) return;
    changes.slice(0, 12).forEach((change) => {
      findings.push({
        id: `copy-diff:${findings.length}`,
        message: `${change.type === 'removed' ? '\u2212' : '+'} ${change.text.slice(0, 120)}`,
        target: change.type === 'removed' ? 'on the page' : 'in the reference',
        severity: 'warning',
      });
    });
  });

  return {
    ok: true,
    blocks: referenceBlocks.length,
    matched: pairs.length,
    unmatched: unmatched.length,
    findings: findings.slice(0, 150),
  };
}

export function summariseCopyDoc(result) {
  if (!result || result.ok !== true) return result && result.error ? 'Needs a reference' : 'Could not compare';
  if (result.note) return 'No copy on the page';
  if (!result.findings || result.findings.length === 0) return 'Matches the reference';
  return `${result.findings.length} ${result.findings.length === 1 ? 'difference' : 'differences'}`;
}

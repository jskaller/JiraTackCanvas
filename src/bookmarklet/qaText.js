/**
 * Text extraction shared by the text tools (QA pack, tranche 3).
 *
 * Spelling, grammar, readability and copy-doc all want "the prose on this page,
 * or the selection if there is one". Keeping that in one place means selection
 * mode cannot behave differently per tool, and the block selector cannot drift.
 */

import { isOwnNode } from './qaDom.js';

export const DEFAULT_BLOCK_SELECTOR = 'p, li, blockquote, dd, figcaption, td, h1, h2, h3, h4, h5, h6';
export const MAX_BLOCK_TEXT = 4000;
const MIN_SELECTION = 8;

export function labelOf(element) {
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

/**
 * Blocks of prose, or a single `selection` block when text is selected.
 * `selection: true` is the flag the summaries and tests use.
 */
export function collectTextBlocks(options = {}) {
  const selector = options.selector || DEFAULT_BLOCK_SELECTOR;
  const minLength = Number.isFinite(options.minLength) ? options.minLength : 12;
  const maxBlocks = Number.isFinite(options.maxBlocks) ? options.maxBlocks : 60;
  const textLimit = Number.isFinite(options.textLimit) ? options.textLimit : MAX_BLOCK_TEXT;

  const selection = selectedText();
  if (selection.length >= MIN_SELECTION) {
    return [{ label: 'selection', text: selection.slice(0, textLimit), selection: true }];
  }

  const blocks = [];
  const nodes = document.body ? document.body.querySelectorAll(selector) : [];
  for (let index = 0; index < nodes.length && blocks.length < maxBlocks; index += 1) {
    if (isOwnNode(nodes[index])) continue;
    const text = (nodes[index].textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < minLength) continue;
    blocks.push({ label: labelOf(nodes[index]), text: text.slice(0, textLimit) });
  }
  return blocks;
}

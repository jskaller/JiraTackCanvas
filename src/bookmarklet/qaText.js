/**
 * Text extraction shared by the text tools (QA pack, tranche 3).
 *
 * Spelling, grammar, readability and copy-doc all want "the prose on this page,
 * or the selection if there is one". Keeping that in one place means selection
 * mode cannot behave differently per tool, and the block selector cannot drift.
 *
 * What counts as prose excludes anything the reader cannot see. A hidden tab, a
 * collapsed menu or a display:none template is not content to review, and
 * surfacing it produces findings nobody can act on.
 */

import { isOwnNode } from './qaDom.js';

// `a` is here for the headline links a news page uses instead of paragraphs
// ("ÉLECTION PRÉSIDENTIELLE 2027 >" teasers). Menu links are short, so only a
// long anchor that is not already inside a paragraph is a block: see the loop.
export const DEFAULT_BLOCK_SELECTOR = 'p, li, blockquote, dd, figcaption, td, h1, h2, h3, h4, h5, h6, a';
const ANCHOR_MIN_LENGTH = 40;
export const MAX_BLOCK_TEXT = 4000;
const MIN_SELECTION = 8;

/**
 * Elements whose text is not prose even when `textContent` returns it.
 *
 * With scripting on, a `<noscript>` fallback is a *raw text* node: its
 * `textContent` is the markup itself, so a `<picture><source srcset=...>` block
 * arrived at the checker as prose and `srcset`, `static`, `bde` and `kamara`
 * were reported as misspellings. A `<script>` is code and a `<style>` is CSS for
 * the same reason; `code`, `pre` and friends are technical content where a
 * dictionary word list does not apply.
 */
const NON_PROSE = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH',
  'TEXTAREA', 'SELECT', 'OPTION', 'CODE', 'PRE', 'KBD', 'SAMP',
]);

// Display values that do not start a new box. Everything else is a boundary,
// so "Read more" (a link) followed by a block headline is two words — with
// `textContent` the two boxes were welded into "Read moreMontefiore".
const INLINE_LEVEL = new Set([
  'inline', 'inline-block', 'inline-flex', 'inline-grid', 'inline-table',
  'contents', 'ruby', 'ruby-base', 'ruby-text', 'ruby-text-container',
]);

// A stray tag, a URL, or a path. Attribute values only ever reach here as
// markup text or as a visible URL; neither is something to spell-check.
const TAGS = /<\/?[a-zA-Z][\w:-]*(?:\s[^<>]*)?>/g;
const EMAILS = /\b[\w.+-]+@[\w.-]+\b/g;
const URLS = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;
// A bare domain or filename (`Einsteinmed.edu`, `report.pdf`). The final label
// is lower case on purpose: that keeps `End.The` and `Version 1.2.3` intact.
const DOMAINS = /\b(?:[\w-]+\.)+[a-z]{2,24}\b/g;
const PATHS = /\/(?:[\w.-]+\/)+[\w.-]+|\/[\w.-]*\.[a-z]{2,5}\b|\b[\w.-]+\/[\w.-]*\.[a-z]{2,5}\b/gi;

/** Strip markup and addresses from a block's text. Pure, so it is unit-tested. */
export function cleanProseText(text) {
  return String(text || '')
    .replace(TAGS, ' ')
    .replace(EMAILS, ' ')
    .replace(URLS, ' ')
    // Paths before domains: a path's last segment is a filename, and stripping
    // the filename first would leave the directory behind.
    .replace(PATHS, ' ')
    .replace(DOMAINS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Computed display, memoised for one collection pass (it forces layout). */
function displayOf(element, cache) {
  if (!element) return 'inline';
  if (cache.has(element)) return cache.get(element);
  let display = 'inline';
  try {
    display = window.getComputedStyle(element).display || 'inline';
  } catch (e) {
    display = 'inline';
  }
  cache.set(element, display);
  return display;
}

/**
 * The text of an element as boxes, not as a character stream.
 *
 * Text nodes inside inline boxes join directly, so a word split by `<em>` stays
 * one word; a block-level box (or a `<br>`) is a boundary, so two lines are two
 * words. Elements that are not prose are skipped entirely.
 */
function proseOf(element, cache) {
  if (!element || typeof document === 'undefined') {
    return String(element && element.textContent ? element.textContent : '');
  }
  const parts = [];
  const visit = (node, root) => {
    if (node.nodeType === 3) {
      parts.push(node.nodeValue || '');
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (!root && NON_PROSE.has(tag)) return;
    if (tag === 'BR') {
      parts.push(' ');
      return;
    }
    const block = root ? false : !INLINE_LEVEL.has(displayOf(node, cache));
    if (!root && displayOf(node, cache) === 'none') return;
    if (block) parts.push(' ');
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child, false);
    if (block) parts.push(' ');
  };
  visit(element, true);
  return parts.join('');
}

/**
 * The nearest heading that encloses the block, as a reader would name it.
 *
 * A CSS selector ("li.hidden") tells a reviewer nothing — it may not even be
 * visible, and it changes with the site's build. "Fees and charges" is what the
 * page itself calls that area.
 */
// A heading is found by walking up and searching each ancestor for a heading,
// which is a subtree query per level. A page has thousands of blocks and only
// dozens of shared ancestors, so the answer is remembered per ancestor; that
// is the difference between seconds and a minute on a long news page.
const headingCache = new WeakMap();

function headingInScope(scope) {
  if (headingCache.has(scope)) return headingCache.get(scope);
  const heading = scope.querySelector('h1, h2, h3, h4, h5, h6');
  const text = heading ? String(heading.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  headingCache.set(scope, text);
  return text;
}

export function nearestHeading(element) {
  let scope = element && element.parentElement;
  let depth = 0;
  while (scope && scope !== document.body && depth < 6) {
    const text = headingInScope(scope);
    if (text) return text;
    scope = scope.parentElement;
    depth += 1;
  }
  return '';
}

export function labelOf(element) {
  return nearestHeading(element);
}

/**
 * Whether this element is something a reader can actually see.
 *
 * `getClientRects()` is the decisive test: display:none, hidden, a closed
 * `<details>`, `content-visibility` and zero-size boxes all produce no rect.
 * `display: contents` has no box of its own but visible children, so it is not
 * skipped on that basis.
 */
export function isReviewable(element) {
  if (!element || !element.isConnected) return false;
  let style = null;
  try {
    style = window.getComputedStyle(element);
  } catch (e) {
    style = null;
  }
  if (style) {
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (Number(style.opacity) === 0) return false;
  }
  if (style && style.display === 'contents') return true;
  const rects = typeof element.getClientRects === 'function' ? element.getClientRects() : null;
  if (rects && rects.length === 0) return false;
  return true;
}

/**
 * How far down the page the block starts, as a percentage.
 *
 * A hint for a human reading the ticket, never part of an identity: a reflow
 * changes it, so nothing keys off it.
 */
export function pagePositionOf(element) {
  if (typeof window === 'undefined' || !element || typeof element.getBoundingClientRect !== 'function') {
    return null;
  }
  const height = Math.max(
    1,
    document.documentElement ? document.documentElement.scrollHeight : window.innerHeight,
  );
  const rect = element.getBoundingClientRect();
  const top = rect.top + (window.scrollY || 0);
  const percent = Math.round((top / height) * 100);
  return Math.max(0, Math.min(100, percent));
}

/**
 * The Range of the first occurrence of `word` inside `element`.
 *
 * Used to anchor a finding to the page. Spelling reports one issue per distinct
 * word per block and the finding was built from the first occurrence, so first
 * occurrence is the same text by construction.
 */
export function wordRange(element, word) {
  const needle = String(word || '').toLowerCase();
  if (!needle || typeof document === 'undefined' || !element) return null;

  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, null);
  const nodes = [];
  let total = 0;
  let node = walker.nextNode();
  while (node) {
    const text = node.nodeValue || '';
    nodes.push({ node, start: total, text });
    total += text.length;
    node = walker.nextNode();
  }
  if (nodes.length === 0) return null;

  const all = nodes.map((entry) => entry.text).join('');
  const at = all.toLowerCase().indexOf(needle);
  if (at < 0) return null;

  const startNode = nodes.find((entry) => at >= entry.start && at < entry.start + entry.text.length)
    || nodes[nodes.length - 1];
  const endAt = at + needle.length;
  const endNode = nodes.find((entry) => endAt <= entry.start + entry.text.length)
    || nodes[nodes.length - 1];

  try {
    const range = document.createRange();
    range.setStart(startNode.node, Math.max(0, at - startNode.start));
    range.setEnd(endNode.node, Math.max(0, Math.min(endNode.text.length, endAt - endNode.start)));
    return range;
  } catch (e) {
    return null;
  }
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
 *
 * The returned array carries `skipped`: how many candidate blocks were hidden.
 * Saying so beats silently scanning less of the page than the reviewer expects.
 * Each block also carries its `element`, which is stripped before anything is
 * posted to the extension (a DOM node cannot be structured-cloned).
 */
export function collectTextBlocks(options = {}) {
  const selector = options.selector || DEFAULT_BLOCK_SELECTOR;
  const minLength = Number.isFinite(options.minLength) ? options.minLength : 12;
  // A page is checked whole. The old default of 60 was a guard from the
  // single-request era and silently hid everything below the fold; a tool that
  // stops early is indistinguishable from a page with nothing wrong.
  const maxBlocks = Number.isFinite(options.maxBlocks) ? options.maxBlocks : 10000;
  const textLimit = Number.isFinite(options.textLimit) ? options.textLimit : MAX_BLOCK_TEXT;
  const visibleOnly = options.visibleOnly !== false;

  const selection = selectedText();
  if (selection.length >= MIN_SELECTION) {
    const blocks = [{
      label: 'selection',
      text: cleanProseText(selection).slice(0, textLimit),
      selection: true,
      element: null,
    }];
    blocks.skipped = 0;
    return blocks;
  }

  const blocks = [];
  const displayCache = new Map();
  let skipped = 0;
  let scanned = 0;
  const nodes = document.body ? document.body.querySelectorAll(selector) : [];
  for (let index = 0; index < nodes.length && blocks.length < maxBlocks; index += 1) {
    scanned = index + 1;
    if (isOwnNode(nodes[index])) continue;
    // A link is prose only when it is a long headline that no paragraph
    // already covers, and not part of site navigation.
    if (nodes[index].tagName === 'A') {
      if (nodes[index].closest('p, li, blockquote, dd, figcaption, td, h1, h2, h3, h4, h5, h6')) continue;
      if (nodes[index].closest('nav, header, footer, [role="navigation"]')) continue;
      if ((nodes[index].textContent || '').trim().length < ANCHOR_MIN_LENGTH) continue;
    }
    if (visibleOnly && !isReviewable(nodes[index])) {
      skipped += 1;
      continue;
    }
    // `textContent` is not enough: it includes script bodies and `<noscript>`
    // markup. Read text nodes, then strip addresses.
    const text = cleanProseText(proseOf(nodes[index], displayCache));
    if (text.length < minLength) continue;
    blocks.push({
      label: labelOf(nodes[index]),
      text: text.slice(0, textLimit),
      element: nodes[index],
    });
  }
  blocks.skipped = skipped;
  // The page had more text than the cap; a summary that does not say so reads
  // as "the whole page was checked".
  blocks.truncated = scanned < nodes.length;
  return blocks;
}

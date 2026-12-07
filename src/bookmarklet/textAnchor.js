/**
 * A selection that can be found again after the page re-renders.
 *
 * A live Range is convenient but dies when a framework replaces the text node.
 * We keep a node path + offsets (the precise route) and the selected text (the
 * fallback). The precise route is tried first; when it is stale, the text
 * fallback is best-effort: it prefers the anchor element, then the first
 * occurrence in the document. Refusing outright made a repeated word such as
 * "News" un-previewable even when the reviewer could see it on the page.
 */

function inOwnUi(node) {
  try {
    const element = node && (node.nodeType === 1 ? node : node.parentElement);
    return Boolean(element && element.closest
      && element.closest('#jiratack-overlay, #jiratack-viewport-bar'));
  } catch (e) {
    return false;
  }
}

function cssEscape(value) {
  if (typeof window !== 'undefined' && window.CSS && typeof window.CSS.escape === 'function') {
    return window.CSS.escape(value);
  }
  return String(value).replace(/([^\w-])/g, '\\$1');
}

function pathOf(node) {
  const path = [];
  let current = node;
  while (current && current !== document.documentElement) {
    const parent = current.parentNode;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.childNodes, current));
    current = parent;
  }
  return current === document.documentElement ? path : null;
}

/**
 * Phrase equality for anchor checks. A selection containing `<br>` reports a
 * newline via Selection.toString(), while Range.toString() concatenates the
 * text nodes with nothing between them. Comparing the whitespace-free text
 * keeps the node paths/offsets as the identity and only tolerates the boundary
 * difference the browser itself introduces.
 */
export function sameAnchorText(left, right) {
  const compact = (value) => String(value || '').replace(/\s+/g, '');
  return compact(left) === compact(right);
}

function nodeAt(path) {
  if (!Array.isArray(path)) return null;
  let node = document.documentElement;
  for (let i = 0; i < path.length; i += 1) {
    if (!node) return null;
    node = node.childNodes[path[i]];
  }
  return node || null;
}

function buildAnchor(range, text) {
  if (!range) return null;
  try {
    const startPath = pathOf(range.startContainer);
    const endPath = pathOf(range.endContainer);
    if (!startPath || !endPath) return null;

    let ancestor = range.startContainer.nodeType === 1
      ? range.startContainer
      : range.startContainer.parentElement;
    let ancestorSelector = null;
    while (ancestor && ancestor !== document.body) {
      if (ancestor.id) {
        ancestorSelector = `#${cssEscape(ancestor.id)}`;
        break;
      }
      ancestor = ancestor.parentElement;
    }

    return {
      text: String(text || ''),
      start: { path: startPath, offset: range.startOffset },
      end: { path: endPath, offset: range.endOffset },
      ancestorSelector,
    };
  } catch (e) {
    return null;
  }
}

function rangeFromPaths(anchor, needle) {
  const startNode = nodeAt(anchor.start.path);
  const endNode = nodeAt(anchor.end.path);
  if (!startNode || !endNode) return null;
  // The paths are captured while the composer is open; they must never resolve
  // into JiraTack's own sidebar/preview text (D35 follow-up).
  if (inOwnUi(startNode) || inOwnUi(endNode)) return null;
  try {
    const range = document.createRange();
    range.setStart(startNode, anchor.start.offset);
    range.setEnd(endNode, anchor.end.offset);
    return sameAnchorText(range.toString(), needle) ? range : null;
  } catch (e) {
    return null;
  }
}

function findMatches(root, needle) {
  const matches = [];
  try {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let node = walker.nextNode();
    while (node) {
      if (inOwnUi(node)) {
        node = walker.nextNode();
        continue;
      }
      const value = node.nodeValue || '';
      let index = value.indexOf(needle);
      while (index !== -1) {
        matches.push({ node, index });
        if (matches.length > 1) return matches;
        index = value.indexOf(needle, index + 1);
      }
      node = walker.nextNode();
    }
  } catch (e) {
    return matches;
  }
  return matches;
}

/**
 * Find a phrase that is split across inline elements.
 *
 * A word broken by `<span>` (`reci` + `eve`) exists on screen but not in any
 * single text node, so `indexOf` per node never sees it. The search joins the
 * text of one block at a time, so it cannot match across paragraphs.
 */
const BLOCK_SCOPE = 'p, li, td, th, blockquote, dd, dt, figcaption, h1, h2, h3, h4, h5, h6, a';

function rangeAcrossNodes(root, needle) {
  const lowered = String(needle || '').toLowerCase();
  if (!root || !lowered || typeof document === 'undefined') return null;

  let walker;
  try {
    walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  } catch (e) {
    return null;
  }

  let parts = [];
  let owner = null;

  const locate = (index) => {
    let consumed = 0;
    for (const part of parts) {
      if (index <= consumed + part.text.length) {
        return { node: part.node, offset: part.offset + (index - consumed) };
      }
      consumed += part.text.length;
    }
    const last = parts[parts.length - 1];
    return { node: last.node, offset: last.offset + last.text.length };
  };

  const search = () => {
    if (parts.length === 0) return null;
    const all = parts.map((part) => part.text).join('');
    const at = all.toLowerCase().indexOf(lowered);
    if (at < 0) return null;
    try {
      const range = document.createRange();
      const from = locate(at);
      const to = locate(at + lowered.length);
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, to.offset);
      return range;
    } catch (e) {
      return null;
    }
  };

  let node = walker.nextNode();
  while (node) {
    if (!inOwnUi(node)) {
      const block = node.parentElement ? node.parentElement.closest(BLOCK_SCOPE) : null;
      if (parts.length > 0 && block !== owner) {
        const found = search();
        if (found) return found;
        parts = [];
      }
      owner = block;
      parts.push({ node, offset: 0, text: node.nodeValue || '' });
    }
    node = walker.nextNode();
  }
  return search();
}

function rangeForMatch(match, needle) {
  try {
    const range = document.createRange();
    range.setStart(match.node, match.index);
    range.setEnd(match.node, match.index + needle.length);
    return range;
  } catch (e) {
    return null;
  }
}

function findBestText(anchor, needle) {
  if (anchor.ancestorSelector) {
    try {
      const scopedRoot = document.querySelector(anchor.ancestorSelector);
      if (scopedRoot) {
        const scoped = findMatches(scopedRoot, needle);
        if (scoped.length > 0) return rangeForMatch(scoped[0], needle);
        const across = rangeAcrossNodes(scopedRoot, needle);
        if (across) return across;
      }
    } catch (e) {
      // Fall through to the document.
    }
  }

  const global = findMatches(document.documentElement, needle);
  if (global.length > 0) return rangeForMatch(global[0], needle);
  // Split by inline markup: one word on screen, several text nodes in the DOM.
  return rangeAcrossNodes(document.body || document.documentElement, needle);
}

/** A text-only resolution that ignores the stored node paths (D35 follow-up). */
export function resolveAnchorText(anchor) {
  if (!anchor) return null;
  const needle = String(anchor.text || '').trim();
  if (!needle) return null;
  return findBestText(anchor, needle);
}

/** Resolves a fresh Range for this anchor, or null when it is no longer safe. */
export function resolveAnchor(anchor) {
  if (!anchor) return null;
  const needle = String(anchor.text || '').trim();
  if (!needle) return null;
  if (anchor.start && anchor.end) {
    const fromPath = rangeFromPaths(anchor, needle);
    if (fromPath) return fromPath;
  }
  return findBestText(anchor, needle);
}

/**
 * Block-level elements get a separator when a range crosses them.
 *
 * `Range.toString()` concatenates text nodes with nothing between them, so a
 * selection that spans two paragraphs reads as "First.Second." and no sentence
 * splitter can see the boundary. The map inserts a newline between blocks and
 * keeps the offsets needed to turn a sentence back into a Range.
 */
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);

function blockAncestor(node) {
  let element = node && (node.nodeType === 1 ? node : node.parentElement);
  while (element && element !== document.body) {
    if (BLOCK_TAGS.has(element.tagName.toLowerCase())) return element;
    element = element.parentElement;
  }
  return element || null;
}

function rangeTextNodes(range) {
  const out = [];
  if (!range || !range.commonAncestorContainer) return out;
  const root = range.commonAncestorContainer;
  const host = root.nodeType === 3 ? root.parentNode : root;
  if (!host || typeof document.createTreeWalker !== 'function') return out;
  try {
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT, null);
    let node = walker.nextNode();
    while (node) {
      if (range.intersectsNode(node)) {
        const from = node === range.startContainer ? range.startOffset : 0;
        const to = node === range.endContainer ? range.endOffset : (node.nodeValue || '').length;
        if (to > from) out.push({ node, from, to });
      }
      node = walker.nextNode();
    }
  } catch (e) {
    return out;
  }
  return out;
}

/** The range's text with block separators, plus the offsets back into it. */
export function textMap(range) {
  const segments = rangeTextNodes(range);
  let text = '';
  const blocks = [];
  let previous = null;

  segments.forEach((segment) => {
    const block = blockAncestor(segment.node);
    if (previous && block !== previous) text += '\n';
    previous = block;
    const start = text.length;
    text += (segment.node.nodeValue || '').slice(segment.from, segment.to);
    blocks.push({ ...segment, start, end: text.length });
  });

  return { text, blocks };
}

/** A Range for the character offsets `start`..`end` of a `textMap`. */
export function subRange(map, start, end) {
  if (!map || !Array.isArray(map.blocks) || map.blocks.length === 0) return null;
  const size = map.text.length;
  const from = Math.max(0, Math.min(start, size));
  const to = Math.max(from, Math.min(end, size));

  function point(offset) {
    for (let index = 0; index < map.blocks.length; index += 1) {
      const block = map.blocks[index];
      if (offset >= block.start && offset <= block.end) {
        return { node: block.node, offset: block.from + (offset - block.start) };
      }
    }
    const last = map.blocks[map.blocks.length - 1];
    return { node: last.node, offset: last.to };
  }

  try {
    const range = document.createRange();
    const first = point(from);
    const last = point(to);
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset);
    return range;
  } catch (e) {
    return null;
  }
}

export { buildAnchor };

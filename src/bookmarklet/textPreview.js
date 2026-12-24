/**
 * "View on page" for a suggested text change, or for a set of them.
 *
 * Inline where it is safe: a changed sentence lives inside one text node, so
 * that node is rebuilt once with each change struck through and its replacement
 * inserted next to it. The original nodes are kept detached and re-inserted on
 * hide, so the page is restored exactly.
 *
 * Several changes can share one text node, which is why a node is rebuilt in a
 * single pass rather than split per change: splitting it twice would invalidate
 * the second range.
 *
 * Anything else (a range spanning elements, an input's selection, a page that
 * re-rendered under us) falls back to a non-destructive overlay: boxes over the
 * range plus a bubble showing old → new.
 *
 * Ranges are re-resolved from the captured anchor on every show, because a
 * framework can replace the text node between previews. Preview only.
 */

import { resolveAnchor, resolveAnchorText, sameAnchorText } from './textAnchor.js';

const ARROW = '→';
const EDGE = 8;
const BUBBLE_GAP = 8;

function trimmed(value) {
  return String(value || '').trim();
}

function canInline(range) {
  try {
    return Boolean(range)
      && range.startContainer === range.endContainer
      && range.startContainer.nodeType === 3
      && range.startContainer.isConnected
      && range.startOffset < range.endOffset;
  } catch (e) {
    return false;
  }
}

function rangeIsUsable(range) {
  try {
    return Boolean(range)
      && Boolean(range.startContainer)
      && range.startContainer.isConnected
      && Boolean(range.toString());
  } catch (e) {
    return false;
  }
}

/**
 * The range of `word` inside `range`, used when a stored anchor no longer
 * resolves but the sentence it came from is still on the page.
 */
function wordRangeInside(range, word) {
  const needle = String(word || '').toLowerCase();
  if (!needle || !range) return null;
  let root = null;
  try {
    root = range.commonAncestorContainer;
  } catch (e) {
    return null;
  }
  if (!root) return null;
  if (root.nodeType === 3) root = root.parentNode;
  if (!root || typeof document.createTreeWalker !== 'function') return null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const parts = [];
  let node = walker.nextNode();
  while (node) {
    let inside = false;
    try {
      inside = range.intersectsNode(node);
    } catch (e) {
      inside = false;
    }
    if (inside) {
      const text = node.nodeValue || '';
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : text.length;
      if (end > start) parts.push({ node, offset: start, text: text.slice(start, end) });
    }
    node = walker.nextNode();
  }
  if (parts.length === 0) return null;

  const all = parts.map((part) => part.text).join('');
  const at = all.toLowerCase().indexOf(needle);
  if (at < 0) return null;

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

  try {
    const from = locate(at);
    const to = locate(at + needle.length);
    const found = document.createRange();
    found.setStart(from.node, from.offset);
    found.setEnd(to.node, to.offset);
    return found;
  } catch (e) {
    return null;
  }
}

function scrollRangeIntoView(range) {
  try {
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.top >= 0 && rect.bottom <= window.innerHeight)) return;
    const node = range.startContainer;
    const element = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (element) element.scrollIntoView({ block: 'center' });
  } catch (e) {
    // The range can be detached; the preview falls back or does nothing.
  }
}

/**
 * The proposed sentence, with the added words marked.
 *
 * Removed words are not rendered at all (D80). Striking them and appending the
 * replacement made the sentence longer than either version, which reflowed the
 * page the reviewer is trying to observe; replacing keeps the preview at
 * roughly the length the page will actually have. What was removed survives in
 * the ticket card, the composer and the issue metadata.
 */
function segmentNodes(segments) {
  const nodes = [];
  const visible = (segments || []).filter((segment) => segment && segment.type !== 'removed');
  visible.forEach((segment, index) => {
    if (index > 0) nodes.push(document.createTextNode(' '));
    if (segment.type === 'added') {
      const span = document.createElement('span');
      span.className = 'jiratack-text-preview-replacement';
      span.textContent = segment.text;
      nodes.push(span);
    } else {
      nodes.push(document.createTextNode(segment.text));
    }
  });
  return nodes;
}

export function createTextPreview() {
  /** One entry per rebuilt text node. */
  let groups = [];
  /** One entry per box-and-bubble fallback. */
  let bubbles = [];
  let frame = null;

  function host() {
    // A dedicated layer before the sidebar: it paints below the sidebar and is
    // not cleared when the pin layer re-renders.
    return document.getElementById('jiratack-text-preview-host')
      || document.getElementById('jiratack-overlay')
      || document.body;
  }

  function cancelFrame() {
    if (frame !== null) {
      window.cancelAnimationFrame(frame);
      frame = null;
    }
  }

  function restoreGroups() {
    groups.forEach((entry) => {
      try {
        if (!entry.wrapper.isConnected) return;
        if (entry.fragment) {
          entry.wrapper.parentNode.insertBefore(entry.fragment, entry.wrapper);
          entry.wrapper.remove();
          return;
        }
        entry.parent.insertBefore(entry.node, entry.wrapper);
        entry.wrapper.remove();
      } catch (e) {
        // The page may have replaced the nodes; there is nothing to restore.
      }
    });
    groups = [];
  }

  function hide() {
    cancelFrame();
    clearMarks();
    restoreGroups();
    bubbles.forEach((entry) => {
      if (entry.removeListeners) entry.removeListeners();
      try {
        entry.layer.remove();
      } catch (e) {
        // Already gone.
      }
    });
    bubbles = [];
  }

  function drawBubble(entry) {
    const layer = entry.layer;
    const range = entry.range;
    if (!rangeIsUsable(range)) {
      hide();
      return;
    }

    layer.querySelectorAll('.jiratack-text-preview-box').forEach((box) => box.remove());
    const rects = Array.from(range.getClientRects())
      .filter((rect) => rect.width > 1 && rect.height > 1);
    if (rects.length === 0) {
      hide();
      return;
    }

    rects.forEach((rect) => {
      const box = document.createElement('div');
      box.className = 'jiratack-text-preview-box';
      box.style.left = `${Math.round(rect.left)}px`;
      box.style.top = `${Math.round(rect.top)}px`;
      box.style.width = `${Math.round(rect.width)}px`;
      box.style.height = `${Math.round(rect.height)}px`;
      layer.appendChild(box);
    });

    const first = rects[0];
    const bubble = entry.bubble;
    const width = bubble.offsetWidth || 240;
    const height = bubble.offsetHeight || 34;
    const left = Math.min(
      Math.max(first.left, EDGE),
      Math.max(EDGE, window.innerWidth - EDGE - width),
    );
    const below = first.bottom + BUBBLE_GAP;
    const top = below + height <= window.innerHeight - EDGE
      ? below
      : Math.max(EDGE, first.top - BUBBLE_GAP - height);
    bubble.style.left = `${Math.round(left)}px`;
    bubble.style.top = `${Math.round(top)}px`;
  }

  function scheduleDraw(entry) {
    if (frame !== null) return;
    frame = window.requestAnimationFrame(() => {
      frame = null;
      drawBubble(entry);
    });
  }

  /**
   * A range that spans several text nodes (a <br>, an inline element) cannot
   * be rebuilt by editing one node. Replace the whole range in place instead:
   * the page shows only the proposed text, with no struck original and no
   * separate bubble. The extracted fragment is kept so hiding restores the
   * page exactly.
   */
  function canReplaceRange(range) {
    try {
      const start = range.startContainer;
      const end = range.endContainer;
      const startEl = start && (start.nodeType === 1 ? start : start.parentElement);
      const endEl = end && (end.nodeType === 1 ? end : end.parentElement);
      if (!startEl || !endEl) return false;
      const own = '#jiratack-overlay, #jiratack-viewport-bar';
      if (startEl.closest && startEl.closest(own)) return false;
      if (endEl.closest && endEl.closest(own)) return false;
      if (startEl.closest && startEl.closest('input, textarea, select, [contenteditable="true"]')) return false;
      if (endEl.closest && endEl.closest('input, textarea, select, [contenteditable="true"]')) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function replaceRange(range, replacement, segments) {
    if (!canReplaceRange(range)) return null;
    let fragment;
    try {
      fragment = range.extractContents();
    } catch (e) {
      return null;
    }
    const holder = document.createElement('span');
    holder.className = 'jiratack-text-preview jiratack-text-preview-across';
    if (segments && segments.length > 0) {
      segmentNodes(segments).forEach((part) => holder.appendChild(part));
    } else {
      const inserted = document.createElement('span');
      inserted.className = 'jiratack-text-preview-replacement';
      inserted.textContent = replacement;
      holder.appendChild(inserted);
    }
    try {
      range.insertNode(holder);
    } catch (e) {
      try {
        range.insertNode(fragment);
      } catch (restoreError) {
        // The page moved under us; leave it as the browser left it.
      }
      return null;
    }
    return { fragment, wrapper: holder, parent: holder.parentNode };
  }

  function showBubble(range, replacement) {
    const layer = document.createElement('div');
    layer.className = 'jiratack-text-preview-layer';

    const bubble = document.createElement('div');
    bubble.className = 'jiratack-text-preview-bubble';
    const original = document.createElement('span');
    original.className = 'jiratack-text-preview-original';
    original.textContent = trimmed(range.toString()).slice(0, 240);
    const arrow = document.createElement('span');
    arrow.className = 'jiratack-text-preview-arrow';
    arrow.textContent = ARROW;
    const inserted = document.createElement('span');
    inserted.className = 'jiratack-text-preview-replacement';
    inserted.textContent = replacement;
    bubble.appendChild(original);
    bubble.appendChild(arrow);
    bubble.appendChild(inserted);
    layer.appendChild(bubble);

    host().appendChild(layer);

    const entry = { mode: 'bubble', layer, bubble, range };
    const redraw = () => scheduleDraw(entry);
    window.addEventListener('scroll', redraw, true);
    window.addEventListener('resize', redraw);
    entry.removeListeners = () => {
      window.removeEventListener('scroll', redraw, true);
      window.removeEventListener('resize', redraw);
    };

    drawBubble(entry);
    return entry;
  }

  /**
   * Numbered marks: every finding visible at once, with no text replaced.
   *
   * A spelling finding is not a proposed edit — the word stays as it is — so
   * the inline replacement machinery is the wrong shape. Marks are drawn on a
   * fixed layer from resolved ranges: the page is never mutated, so the anchor
   * and the text it points at cannot drift because of the preview itself.
   */
  let marks = null;

  function clearMarks() {
    if (!marks) return;
    if (marks.removeListeners) marks.removeListeners();
    try {
      marks.layer.remove();
    } catch (e) {
      // Already gone.
    }
    marks = null;
  }

  function drawMarks() {
    if (!marks) return;
    const layer = marks.layer;
    Array.from(layer.querySelectorAll('.jiratack-qa-mark, .jiratack-qa-mark-badge'))
      .forEach((node) => node.remove());

    let shown = 0;
    let unresolved = 0;
    // The mark under review is drawn last, so nothing overlaps it.
    const rank = (item) => {
      if (item.muted) return 0;
      return marks.current && Number(item.number) === marks.current ? 2 : 1;
    };
    const ordered = marks.items.slice().sort((left, right) => rank(left) - rank(right));
    ordered.forEach((item) => {
      const current = Boolean(marks.current) && Number(item.number) === marks.current;
      const muted = item.muted === true;
      const range = resolveItem(item);
      if (!range) {
        unresolved += 1;
        return;
      }
      const rects = Array.from(range.getClientRects())
        .filter((rect) => rect.width > 1 && rect.height > 1);
      if (rects.length === 0) return;

      rects.forEach((rect) => {
        const box = document.createElement('div');
        box.className = muted
          ? 'jiratack-qa-mark jiratack-qa-mark-muted'
          : (current ? 'jiratack-qa-mark jiratack-qa-mark-current' : 'jiratack-qa-mark');
        box.style.left = `${Math.round(rect.left) - 2}px`;
        box.style.top = `${Math.round(rect.top) - 2}px`;
        box.style.width = `${Math.round(rect.width) + 4}px`;
        box.style.height = `${Math.round(rect.height) + 4}px`;
        layer.appendChild(box);
      });

      if (muted) return;
      const first = rects[0];
      const badge = document.createElement('span');
      badge.className = current
        ? 'jiratack-qa-mark-badge jiratack-qa-mark-badge-current'
        : 'jiratack-qa-mark-badge';
      badge.textContent = String(item.number || shown + 1);
      badge.style.left = `${Math.round(first.right)}px`;
      badge.style.top = `${Math.round(first.top) - 10}px`;
      if (marks.onSelect) {
        badge.dataset.qaMarkNumber = String(item.number || shown + 1);
        badge.setAttribute('role', 'button');
        badge.tabIndex = 0;
        badge.title = 'Show this finding in the QA tools';
        badge.setAttribute('aria-label', `Show finding ${item.number || shown + 1} in the QA tools`);
        badge.addEventListener('click', (event) => {
          event.stopPropagation();
          if (marks && marks.onSelect) marks.onSelect(item.number || shown + 1);
        });
        badge.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          if (marks && marks.onSelect) marks.onSelect(item.number || shown + 1);
        });
      }
      layer.appendChild(badge);
      shown += 1;
    });
    marks.shown = shown;
    // Instrument, don't guess: a mark that cannot be located is either a stale
    // node path or text split in a way the resolver does not understand.
    if (unresolved > 0) {
      console.warn(`[JiraTack] ${unresolved} of ${ordered.length} page marks could not be located.`);
    }
  }

  function showMarks(items, options = {}) {
    clearMarks();
    // The caller owns the cap. A hidden 300 here made the last mark on a long
    // run stop at #300 with no explanation.
    const limit = Number.isFinite(options.limit) ? options.limit : 800;
    const list = (Array.isArray(items) ? items : []).filter(Boolean).slice(0, limit);
    if (list.length === 0) return 0;

    const layer = document.createElement('div');
    layer.className = 'jiratack-text-preview-layer jiratack-qa-marks';
    host().appendChild(layer);

    marks = {
      layer,
      items: list,
      shown: 0,
      // A badge can be a control: clicking it selects that finding in the panel,
      // the reverse of clicking a row to find its mark.
      onSelect: typeof options.onSelect === 'function' ? options.onSelect : null,
    };
    const redraw = () => {
      if (!marks || frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        drawMarks();
      });
    };
    window.addEventListener('scroll', redraw, true);
    window.addEventListener('resize', redraw);
    marks.removeListeners = () => {
      window.removeEventListener('scroll', redraw, true);
      window.removeEventListener('resize', redraw);
    };

    drawMarks();
    return marks.shown;
  }

  /** Scroll to one numbered mark without changing what is shown. */
  function revealMark(number) {
    if (!marks) return false;
    const item = marks.items.find((entry) => Number(entry.number) === Number(number));
    if (!item) return false;
    const range = resolveItem(item);
    if (!range) return false;
    scrollRangeIntoView(range);
    return true;
  }

  function marksVisible() {
    return Boolean(marks && marks.layer && marks.layer.isConnected);
  }

  /** Make one mark the one under review, and scroll to it. */
  function highlightMark(number, { reveal = true } = {}) {
    if (!marks) return false;
    marks.current = Number(number) || null;
    drawMarks();
    if (reveal && marks.current) {
      const item = marks.items.find((entry) => Number(entry.number) === marks.current);
      const range = item ? resolveItem(item) : null;
      if (range) scrollRangeIntoView(range);
    }
    return true;
  }

  function resolveItem(item) {
    let resolved = null;
    if (item.anchor) resolved = resolveAnchor(item.anchor);
    if (!resolved && rangeIsUsable(item.range)) resolved = item.range;

    // A stored node path can survive a re-render as a range that spans nodes
    // (or starts on an element). Prefer a single text-node match for the same
    // phrase before giving up on inline mode.
    if (resolved && item.anchor && !canInline(resolved)) {
      const inlineMatch = resolveAnchorText(item.anchor);
      if (inlineMatch && canInline(inlineMatch)
        && sameAnchorText(inlineMatch.toString(), item.text)) {
        resolved = inlineMatch;
      }
    }

    // No anchor survived, or it resolved to the wrong text. For a mark, find
    // the sentence first and the word inside it, so a duplicate word elsewhere
    // on the page is not marked by mistake.
    if ((!resolved || !sameAnchorText(resolved.toString(), item.text)) && item.sentence) {
      const sentenceRange = resolveAnchorText({
        text: item.sentence,
        ancestorSelector: item.anchor ? item.anchor.ancestorSelector : null,
      });
      const inside = sentenceRange ? wordRangeInside(sentenceRange, item.text) : null;
      if (inside) resolved = inside;
    }

    // Last resort: search for the text itself. Better than silently dropping a
    // finding from the page.
    if (!resolved || !sameAnchorText(resolved.toString(), item.text)) {
      const searched = resolveAnchorText({
        text: item.text,
        ancestorSelector: item.anchor ? item.anchor.ancestorSelector : null,
      });
      if (searched) resolved = searched;
    }

    if (!rangeIsUsable(resolved)) return null;
    if (!sameAnchorText(resolved.toString(), item.text)) return null;
    return resolved;
  }

  /**
   * Show every item at once. Returns how many changes actually rendered.
   *
   * Items in the same text node are applied together, so a paragraph with three
   * changed sentences shows all three rather than whichever was rendered first.
   */
  function showMany(items) {
    hide();
    const list = (Array.isArray(items) ? items : []).filter(Boolean);
    if (list.length === 0) return 0;

    const byNode = new Map();
    const fallbacks = [];
    let firstRange = null;
    let unresolved = 0;

    list.forEach((item) => {
      const replacement = typeof item.replacement === 'string' ? item.replacement.trim() : '';
      if (!replacement) return;
      const range = resolveItem(item);
      if (!range) {
        unresolved += 1;
        return;
      }
      if (!firstRange) firstRange = range;

      if (canInline(range)) {
        const node = range.startContainer;
        if (!byNode.has(node)) byNode.set(node, []);
        byNode.get(node).push({
          start: range.startOffset,
          end: range.endOffset,
          replacement,
          segments: Array.isArray(item.segments) ? item.segments : null,
        });
      } else {
        fallbacks.push({
          range,
          replacement,
          segments: Array.isArray(item.segments) ? item.segments : null,
        });
      }
    });

    if (firstRange) scrollRangeIntoView(firstRange);

    let rendered = 0;

    byNode.forEach((changes, node) => {
      const parent = node.parentNode;
      if (!parent) return;

      changes.sort((left, right) => left.start - right.start);
      const full = node.nodeValue || '';
      const wrapper = document.createElement('span');
      wrapper.className = 'jiratack-text-preview-group';

      let cursor = 0;
      changes.forEach((change) => {
        // Overlapping changes cannot both be inline. Skip rather than nest, and
        // let the count report it honestly.
        if (change.start < cursor) return;
        if (change.start > cursor) {
          wrapper.appendChild(document.createTextNode(full.slice(cursor, change.start)));
        }
        const holder = document.createElement('span');
        holder.className = 'jiratack-text-preview';
        if (change.segments && change.segments.length > 0) {
          segmentNodes(change.segments).forEach((part) => holder.appendChild(part));
        } else {
          // No diff available: show the replacement only. The original is in
          // the card and the ticket; the page shows what it will look like.
          const inserted = document.createElement('span');
          inserted.className = 'jiratack-text-preview-replacement';
          inserted.textContent = change.replacement;
          holder.appendChild(inserted);
        }
        wrapper.appendChild(holder);
        rendered += 1;
        cursor = change.end;
      });

      if (cursor < full.length) {
        wrapper.appendChild(document.createTextNode(full.slice(cursor)));
      }

      try {
        parent.insertBefore(wrapper, node);
        node.remove();
        groups.push({ node, parent, wrapper });
      } catch (e) {
        // The page moved under us; skip this one.
      }
    });

    fallbacks.forEach((item) => {
      // The text-change surfaces show one item; replace a multi-node range in
      // place before falling back to the bubble. Several simultaneous items
      // can overlap, so they keep the non-destructive bubble.
      if (list.length === 1) {
        const inline = replaceRange(item.range, item.replacement, item.segments);
        if (inline) {
          groups.push(inline);
          rendered += 1;
          return;
        }
      }
      const bubble = showBubble(item.range, item.replacement);
      if (bubble) {
        bubbles.push(bubble);
        rendered += 1;
      }
    });

    return rendered;
  }

  function show(item) {
    const count = showMany([item]);
    if (count === 0) return null;
    if (groups.length > 0) return 'inline';
    return bubbles.length > 0 ? 'bubble' : null;
  }

  /** Scroll to one item's range without changing what is shown. */
  function reveal(item) {
    const range = resolveItem(item || {});
    if (!range) return false;
    scrollRangeIntoView(range);
    return true;
  }

  return {
    show,
    showMany,
    showMarks,
    highlightMark,
    revealMark,
    hideMarks: clearMarks,
    marksVisible,
    reveal,
    hide,
    isVisible: () => groups.length > 0 || bubbles.length > 0,
    isAttached: () => {
      if (groups.length > 0) return groups.every((entry) => entry.wrapper.isConnected);
      if (bubbles.length > 0) return bubbles.every((entry) => entry.layer.isConnected);
      return false;
    },
    mode: () => {
      if (groups.length > 0) return 'inline';
      return bubbles.length > 0 ? 'bubble' : null;
    },
  };
}

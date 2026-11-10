/**
 * The page selection, kept alive while the reviewer works in the panel.
 *
 * Clicking into the QA panel's textarea collapses the page selection on
 * mousedown, before any click handler on the panel runs. So "read the selection
 * when Compare is pressed" can never work: by then it is gone. This tracker
 * listens to `selectionchange` and keeps a cloned Range, the same approach the
 * "Suggest edit" pill already uses.
 *
 * It deliberately ignores collapsed selections: the reviewer must be able to
 * click into the panel without losing the passage they picked. Only a new
 * non-collapsed selection, or an explicit clear, replaces the target.
 */

import { isOwnNode } from './qaDom.js';
import { buildAnchor } from './textAnchor.js';

const MAX_TEXT = 4000;
const DEBOUNCE = 100;

export function createSelectionTracker(options = {}) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;

  const canTrack = typeof options.canTrack === 'function' ? options.canTrack : () => true;
  const listeners = new Set();
  let current = null;
  let timer = null;
  let destroyed = false;

  function notify() {
    listeners.forEach((listener) => {
      try {
        listener(current);
      } catch (e) {
        // A broken listener must not stop the tracker.
      }
    });
  }

  function read() {
    if (destroyed || !canTrack()) return;
    let selection;
    try {
      selection = window.getSelection();
    } catch (e) {
      return;
    }
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;

    const range = selection.getRangeAt(0);
    const raw = range.toString();
    const text = String(selection.toString() || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > MAX_TEXT) return;

    const node = range.commonAncestorContainer;
    const element = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!element) return;
    if (isOwnNode(element)) return;
    if (element.isContentEditable
      || (element.closest && element.closest('input, textarea, select, [contenteditable="true"]'))) {
      return;
    }

    current = {
      text,
      range: range.cloneRange(),
      // The anchor keeps the raw text: resolveAnchor() compares the resolved
      // range against it byte for byte, and the display text is collapsed.
      anchor: buildAnchor(range, raw.trim()),
    };
    notify();
  }

  function schedule() {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      read();
    }, DEBOUNCE);
  }

  function clear() {
    if (!current) return;
    current = null;
    notify();
  }

  document.addEventListener('selectionchange', schedule);

  return {
    current: () => current,
    clear,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      destroyed = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('selectionchange', schedule);
      listeners.clear();
      current = null;
    },
  };
}

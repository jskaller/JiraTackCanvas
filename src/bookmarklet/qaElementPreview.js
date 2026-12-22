/**
 * Locate a page element by selector (QA accessibility, D51; D143).
 *
 * The text preview edits or marks text ranges; an accessibility finding points
 * at an element, not a sentence. This paints a non-destructive outline over the
 * matched element(s), scrolls the first one into view, and cleans up on hide.
 * It never mutates the page, and it ignores the dock itself so a selector that
 * accidentally matches overlay chrome cannot highlight the panel.
 *
 * The outline is drawn just outside the element and has no fill, so tiny text
 * under it stays readable. Scrolling updates the same boxes rather than
 * recreating them, which stops the pulse restarting on every scroll tick.
 */

const OWNER = '#jiratack-overlay, #jiratack-qa-panel, #jiratack-text-preview-host';
const MAX_MATCHES = 60;
const BOX_OUTSET = 2;

export function createElementPreview() {
  let layer = null;
  let label = null;
  let targets = [];
  let boxes = [];
  let frame = null;
  let listeners = null;
  let generation = 0;
  let settleFrame = null;
  let settleTimer = null;

  function host() {
    return document.getElementById('jiratack-text-preview-host')
      || document.getElementById('jiratack-overlay')
      || document.body;
  }

  function raf(fn) {
    if (typeof window.requestAnimationFrame === 'function') {
      return window.requestAnimationFrame(fn);
    }
    return window.setTimeout(fn, 16);
  }

  function caf(id) {
    if (id === null || id === undefined) return;
    try {
      if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id);
      else window.clearTimeout(id);
    } catch (e) {
      // ignore
    }
  }

  function cancelFrame() {
    if (frame === null) return;
    caf(frame);
    frame = null;
  }

  function cancelSettle() {
    if (settleFrame !== null) {
      caf(settleFrame);
      settleFrame = null;
    }
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  function resolve(selector) {
    const value = String(selector || '').trim();
    if (!value) return [];
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(value));
    } catch (e) {
      return [];
    }
    return nodes.filter((node) => {
      if (!node || node.nodeType !== 1) return false;
      try {
        return !(node.closest && node.closest(OWNER));
      } catch (e) {
        return true;
      }
    }).slice(0, MAX_MATCHES);
  }

  function draw() {
    if (!layer) return 0;
    const next = [];
    let first = null;
    let shown = 0;
    targets.forEach((node, index) => {
      if (!node || !node.isConnected || !node.getBoundingClientRect) return;
      const rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      let box = boxes[index];
      if (!box || !box.isConnected) {
        box = document.createElement('div');
        box.dataset.qaElementBox = String(index);
        layer.appendChild(box);
      }
      box.className = index === 0
        ? 'jiratack-qa-element-box jiratack-qa-element-box--current'
        : 'jiratack-qa-element-box';
      // Draw outside the element box: a 2px border painted inside would cover
      // the first two pixels of small text.
      box.style.left = `${Math.round(rect.left) - BOX_OUTSET}px`;
      box.style.top = `${Math.round(rect.top) - BOX_OUTSET}px`;
      box.style.width = `${Math.max(1, Math.round(rect.width) + BOX_OUTSET * 2)}px`;
      box.style.height = `${Math.max(1, Math.round(rect.height) + BOX_OUTSET * 2)}px`;
      next[index] = box;
      if (!first) first = rect;
      shown += 1;
    });

    boxes.forEach((box, index) => {
      if (!next[index] && box) {
        try { box.remove(); } catch (e) { /* already gone */ }
      }
    });
    boxes = next;

    if (label) {
      if (!first) {
        label.hidden = true;
      } else {
        label.hidden = false;
        const labelHeight = 22;
        const left = Math.max(8, Math.min(first.left, window.innerWidth - 268));
        let top = first.top - labelHeight - 8;
        if (top < 8) top = Math.min(first.bottom + 8, window.innerHeight - labelHeight - 4);
        label.style.left = `${Math.round(left)}px`;
        label.style.top = `${Math.round(Math.max(8, top))}px`;
      }
    }
    return shown;
  }

  function scheduleDraw() {
    if (frame !== null) return;
    frame = raf(() => {
      frame = null;
      draw();
    });
  }

  function clear() {
    generation += 1;
    cancelFrame();
    cancelSettle();
    if (listeners) {
      listeners();
      listeners = null;
    }
    if (layer) {
      try { layer.remove(); } catch (e) { /* already gone */ }
      layer = null;
    }
    label = null;
    targets = [];
    boxes = [];
  }

  function isCovered(node, avoidRight) {
    if (!node || !node.getBoundingClientRect) return false;
    const rect = node.getBoundingClientRect();
    const width = Math.max(0, rect.width);
    const height = Math.max(0, rect.height);
    if (width < 1 || height < 1) return false;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const visibleLeft = Math.max(rect.left, 0);
    const visibleRight = Math.min(rect.right, vw);
    const visibleTop = Math.max(rect.top, 0);
    const visibleBottom = Math.min(rect.bottom, vh);
    const viewportVisible = Math.max(0, visibleRight - visibleLeft)
      * Math.max(0, visibleBottom - visibleTop);
    // Offscreen is "needs scroll / could not scroll", never "covered by dock".
    if (viewportVisible <= 0) return false;
    const avoid = Math.max(0, Number(avoidRight) || 0);
    if (avoid <= 0) return false;
    const safeRight = Math.min(rect.right, Math.max(0, vw - avoid));
    const safeLeft = Math.max(rect.left, 0);
    const safeTop = Math.max(rect.top, 0);
    const safeBottom = Math.min(rect.bottom, vh);
    const safeVisible = Math.max(0, safeRight - safeLeft)
      * Math.max(0, safeBottom - safeTop);
    return safeVisible < (width * height) * 0.5;
  }

  /**
   * Evaluate whether the dock covers the target only after the scroll has
   * settled. The old synchronous check ran immediately after scrollIntoView()
   * and saw a below-the-fold element at its pre-scroll rect, calling a normal
   * locate "covered" (D143).
   */
  function scheduleSettledCheck(token, matches, avoidRight, onSettled) {
    const start = Date.now();
    let lastKey = '';
    let stable = 0;

    const finish = () => {
      cancelSettle();
      if (token !== generation) return;
      const node = matches[0];
      if (!node || !node.isConnected) return;
      const covered = isCovered(node, avoidRight);
      onSettled({ matched: matches.length, shown: draw(), covered });
    };

    const tick = () => {
      settleFrame = null;
      if (token !== generation) return;
      const node = matches[0];
      if (!node || !node.isConnected) return;
      const rect = node.getBoundingClientRect();
      const key = `${Math.round(rect.left)}|${Math.round(rect.top)}|${Math.round(rect.width)}|${Math.round(rect.height)}`;
      if (key === lastKey) stable += 1;
      else {
        lastKey = key;
        stable = 0;
      }
      if (stable >= 2 || Date.now() - start >= 900) {
        finish();
        return;
      }
      settleFrame = raf(tick);
    };

    settleFrame = raf(tick);
    settleTimer = window.setTimeout(finish, 1000);
  }

  /**
   * Outline `selector` on the page and scroll the first match into view.
   * Returns the number of matched and visible elements so the caller can say
   * "could not locate" rather than fail silently. A covered verdict, when
   * requested, is delivered asynchronously through `onSettled` after scrolling
   * settles.
   */
  function highlight(selector, {
    scroll = true,
    text = '',
    avoidRight = 0,
    element = null,
    onSettled = null,
  } = {}) {
    clear();
    const token = generation;
    const matches = element && element.nodeType === 1
      ? [element]
      : resolve(selector);
    if (matches.length === 0) return { matched: 0, shown: 0 };

    layer = document.createElement('div');
    layer.className = 'jiratack-qa-element-layer';
    layer.dataset.qaElementLayer = 'true';
    host().appendChild(layer);

    const title = String(text || selector || '').replace(/\s+/g, ' ').trim();
    if (title) {
      label = document.createElement('div');
      label.className = 'jiratack-qa-element-label';
      label.dataset.qaElementLabel = 'true';
      label.textContent = title.length > 80 ? `${title.slice(0, 79).trimEnd()}\u2026` : title;
      layer.appendChild(label);
    }

    targets = matches;
    const shown = draw();
    const redraw = () => scheduleDraw();
    window.addEventListener('scroll', redraw, true);
    window.addEventListener('resize', redraw);
    listeners = () => {
      window.removeEventListener('scroll', redraw, true);
      window.removeEventListener('resize', redraw);
    };

    if (scroll && matches[0] && matches[0].scrollIntoView) {
      try {
        matches[0].scrollIntoView({ block: 'center', inline: 'nearest' });
      } catch (e) {
        // Scrolling is an improvement, not a requirement.
      }
      scheduleDraw();
    }

    if (typeof onSettled === 'function') {
      scheduleSettledCheck(token, matches, avoidRight, onSettled);
    }
    return { matched: matches.length, shown };
  }

  function hide() {
    clear();
  }

  return {
    highlight,
    hide,
    refresh: scheduleDraw,
    isVisible: () => Boolean(layer && layer.isConnected),
  };
}

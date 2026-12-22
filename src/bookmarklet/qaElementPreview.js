/**
 * Locate a page element by selector (QA accessibility, D51).
 *
 * The text preview edits or marks text ranges; an accessibility finding points
 * at an element, not a sentence. This paints a non-destructive outline over the
 * matched element(s), scrolls the first one into view, and cleans up on hide.
 * It never mutates the page, and it ignores the dock itself so a selector that
 * accidentally matches overlay chrome cannot highlight the panel.
 */

const OWNER = '#jiratack-overlay, #jiratack-qa-panel, #jiratack-text-preview-host';
const MAX_MATCHES = 60;

export function createElementPreview() {
  let layer = null;
  let label = null;
  let targets = [];
  let frame = null;
  let listeners = null;

  function host() {
    return document.getElementById('jiratack-text-preview-host')
      || document.getElementById('jiratack-overlay')
      || document.body;
  }

  function cancelFrame() {
    if (frame === null) return;
    window.cancelAnimationFrame(frame);
    frame = null;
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
    Array.from(layer.querySelectorAll('.jiratack-qa-element-box')).forEach((box) => box.remove());
    let first = null;
    let shown = 0;
    targets.forEach((node, index) => {
      if (!node || !node.isConnected || !node.getBoundingClientRect) return;
      const rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const box = document.createElement('div');
      box.className = index === 0
        ? 'jiratack-qa-element-box jiratack-qa-element-box--current'
        : 'jiratack-qa-element-box';
      box.dataset.qaElementBox = String(index);
      box.style.left = `${Math.round(rect.left)}px`;
      box.style.top = `${Math.round(rect.top)}px`;
      box.style.width = `${Math.round(rect.width)}px`;
      box.style.height = `${Math.round(rect.height)}px`;
      layer.appendChild(box);
      if (!first) first = rect;
      shown += 1;
    });

    if (label) {
      if (!first) {
        label.hidden = true;
      } else {
        label.hidden = false;
        const left = Math.max(8, Math.min(first.left, window.innerWidth - 268));
        const top = first.top > 32 ? first.top - 24 : Math.min(first.bottom + 6, window.innerHeight - 26);
        label.style.left = `${Math.round(left)}px`;
        label.style.top = `${Math.round(top)}px`;
      }
    }
    return shown;
  }

  function scheduleDraw() {
    if (frame !== null) return;
    frame = window.requestAnimationFrame(() => {
      frame = null;
      draw();
    });
  }

  function clear() {
    cancelFrame();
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
  }

  /**
   * Outline `selector` on the page and scroll the first match into view.
   * Returns the number of matched and visible elements so the caller can say
   * "could not locate" rather than fail silently.
   */
  function highlight(selector, { scroll = true, text = '', avoidRight = 0, element = null } = {}) {
    clear();
    const matches = element && element.nodeType === 1
      ? [element]
      : resolve(selector);
    if (matches.length === 0) return { matched: 0, shown: 0, covered: false };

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

    let covered = false;
    const avoid = Math.max(0, Number(avoidRight) || 0);
    if (avoid > 0 && matches[0] && matches[0].getBoundingClientRect) {
      const rect = matches[0].getBoundingClientRect();
      const edge = window.innerWidth - avoid;
      const area = Math.max(1, rect.width) * Math.max(1, rect.height);
      const visibleWidth = Math.max(0, Math.min(rect.right, edge) - Math.max(rect.left, 0));
      const visibleHeight = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
      covered = (visibleWidth * visibleHeight) < area * 0.5;
    }
    return { matched: matches.length, shown, covered };
  }

  function hide() {
    clear();
  }

  return {
    highlight,
    hide,
    isVisible: () => Boolean(layer && layer.isConnected),
  };
}

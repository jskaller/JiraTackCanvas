import { jlog } from './jlog.js';

const SHIFT_PX = 320;
const SHIFT_VAR = '--jiratack-shift';
const SHIFT_CLASS = 'jiratack-fixed-shift';
const SHIFT_STYLE_ID = 'jiratack-fixed-shift-style';
const RESCAN_MS = 350;
const SCAN_BUDGET_MS = 12;
const SCAN_CHECK_EVERY = 128;

// Set per install: the QA dock is wider than the ticket sidebar, and a shift
// that clears 320px still hides a widget under a 480px dock.
let zonePx = SHIFT_PX;

function viewportZoneLeft() {
  return window.innerWidth - zonePx;
}

function describeForLog(el) {
  try {
    const rect = el.getBoundingClientRect();
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}`
      + ` [${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}]`;
  } catch (e) {
    return el && el.tagName ? el.tagName.toLowerCase() : 'element';
  }
}

/**
 * The shift decision, stated once and unit-tested.
 *
 * `overlap` is measured on the *unshifted* geometry (the caller adds the
 * shift back for already-shifted elements), so the answer cannot oscillate:
 * an already-shifted element that still overlaps is simply left alone, with
 * no remove/re-add jump for a site's scripts to react to. `null` means "no
 * box yet" (hidden or mid-animation) and keeps the last decision.
 */
export const SHIFT = 'shift';
export const UNSHIFT = 'unshift';
export const KEEP = 'keep';

export function nextShiftState({ fixed, ancestorShifted = false, overlap = null, coversViewport = false } = {}) {
  if (!fixed) return UNSHIFT;
  // A fixed layer covering the whole viewport in both dimensions is page
  // chrome — a menu wrapper, modal backdrop, overlay drawer — not a
  // right-anchored widget. Shifting it slides its left-anchored contents
  // off-screen (the site's menu drawer disappeared this way), so leave it
  // where it is even though its box reaches the sidebar zone. A full-width
  // but short fixed bar (a cookie banner or fixed header) still overlaps the
  // sidebar and shifts so its right-side controls stay reachable.
  if (coversViewport) return UNSHIFT;
  // Only the outermost fixed element moves. Chat tools nest fixed layers
  // (container, bubble, badge); shifting each compounds the offset and pushes
  // the widget off-screen altogether.
  if (ancestorShifted) return UNSHIFT;
  if (overlap === true) return SHIFT;
  if (overlap === false) return UNSHIFT;
  return KEEP;
}

function isJiraTackNode(el) {
  try {
    if (!el) return false;
    if (el.closest && el.closest('#jiratack-overlay')) return true;
    // Anything we created is ours even when it lives outside the overlay (the
    // drag ghost, the viewport bar, the pin-mode outline). Check the element
    // itself, not its ancestors: `body` carries `jiratack-qa-docked` while the
    // dock is open, and using `closest` there made every element on the page
    // look like ours — so third-party fixed widgets were never shifted.
    // Our own shift class is the exception: it is *on* a third-party element.
    const id = typeof el.id === 'string' ? el.id : '';
    const cls = typeof el.className === 'string' ? el.className : '';
    const own = cls.split(/\s+/).filter((name) => name && name !== SHIFT_CLASS);
    return id.indexOf('jiratack-') === 0 || own.some((name) => name.indexOf('jiratack-') === 0);
  } catch (e) {
    return false;
  }
}

function isFixed(el) {
  try {
    return window.getComputedStyle(el).position === 'fixed';
  } catch (e) {
    return false;
  }
}

/**
 * Does the element overlap the sidebar *before* we shifted it?
 *
 * Measuring the shifted rect is a feedback loop: after `translate: -320px`
 * the element no longer overlaps, so the next scan removes the shift, it
 * overlaps again, and a fixed widget flashes on and off. A hidden element has
 * no box yet — say "unknown" and keep whatever we decided last.
 */
function coversViewport(el) {
  try {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const root = document.documentElement;
    const viewportWidth = (root && root.clientWidth) || window.innerWidth;
    const viewportHeight = (root && root.clientHeight) || window.innerHeight;
    return rect.width >= viewportWidth - 1 && rect.height >= viewportHeight - 1;
  } catch (e) {
    return false;
  }
}

function overlapsSidebar(el, shifted) {
  try {
    const rect = el.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const right = shifted.has(el) ? rect.right + SHIFT_PX : rect.right;
    return right > viewportZoneLeft();
  } catch (e) {
    return null;
  }
}

export function installFixedShift(options = {}) {
  let shiftPx = Number.isFinite(options.shiftPx) && options.shiftPx > 0
    ? options.shiftPx
    : SHIFT_PX;
  zonePx = Number.isFinite(options.zonePx) && options.zonePx > 0
    ? options.zonePx
    : SHIFT_PX;
  let logged = 0;
  const shifted = new Map();
  let disposed = false;
  let debounce = null;
  let maxWaitTimer = null;
  let continueTimer = null;
  let pendingRoots = [];
  let pendingTargets = [];

  let supported = false;
  try {
    supported = typeof CSS !== 'undefined'
      && typeof CSS.supports === 'function'
      && CSS.supports(`translate: -${SHIFT_PX}px 0`);
  } catch (e) {
    supported = false;
  }

  /**
   * Add a class, never an inline `translate !important`.
   *
   * A chat widget positions and animates itself with inline styles; an
   * `!important` inline declaration wins over all of them and can leave the
   * widget hidden or off-screen. A class rule has no `!important`: if the site
   * writes `translate` inline, its own value wins and we simply do not shift
   * that element. We never overwrite a third party's inline style.
   */
  function shift(el) {
    if (!supported || shifted.has(el)) return;
    shifted.set(el, true);
    try {
      el.classList.add(SHIFT_CLASS);
      // The diagnostic for "the site's chat bubble is in the wrong place":
      // what we moved, and where it was.
      if (logged < 8) {
        logged += 1;
        jlog(`[JiraTack] fixed-shift + ${describeForLog(el)}`);
      }
    } catch (e) {
      shifted.delete(el);
    }
  }

  function unshift(el) {
    if (!shifted.has(el)) return;
    shifted.delete(el);
    try {
      el.classList.remove(SHIFT_CLASS);
      if (logged < 8) {
        logged += 1;
        jlog(`[JiraTack] fixed-shift - ${describeForLog(el)}`);
      }
    } catch (e) {
      // ignore
    }
  }

  function hasShiftedAncestor(el) {
    let parent = el && el.parentElement;
    let depth = 0;
    while (parent && depth < 8) {
      if (shifted.has(parent)) return true;
      parent = parent.parentElement;
      depth += 1;
    }
    return false;
  }

  function evaluate(el) {
    if (disposed || !el || el.nodeType !== 1) return;
    if (el.tagName === 'HTML' || el.tagName === 'HEAD') return;
    if (isJiraTackNode(el)) return;
    // A shift is sticky. A site's chat widget rewrites its own class or style
    // on a timer; re-deciding on every mutation used to make it oscillate.
    // We only let go when the element is no longer fixed at all, and we
    // re-evaluate from scratch on a window resize (see handleResize).
    if (!isFixed(el)) { unshift(el); return; }
    // Only the outermost fixed element moves. Chat tools nest fixed layers
    // (container, bubble, badge); shifting each one compounds the offset and
    // pushes the widget off-screen altogether.
    if (hasShiftedAncestor(el)) { unshift(el); return; }
    // The decision uses the *unshifted* geometry (overlapsSidebar adds the
    // shift back for elements already shifted), so it cannot oscillate — and
    // an already-shifted element that still overlaps is simply left alone,
    // with no remove/re-add jump for the site's scripts to react to.
    const state = nextShiftState({
      fixed: true,
      ancestorShifted: hasShiftedAncestor(el),
      coversViewport: coversViewport(el),
      overlap: overlapsSidebar(el, shifted),
    });
    if (state === SHIFT) { shift(el); return; }
    if (state === UNSHIFT) { unshift(el); return; }
    // KEEP: no box yet (hidden or mid-animation); keep the last decision.
  }

  /**
   * Walk a root's subtree in budgeted slices. The walker is kept between
   * slices: recreating it on the next flush restarted from the same first
   * 12 ms chunk forever and never reached elements late in a large page.
   */
  function scanSubtree(entry, deadline) {
    const root = entry && entry.el;
    if (disposed || !root || root.nodeType !== 1) return true;
    if (root.id === 'jiratack-overlay') return true;
    try {
      if (!root.isConnected) return true;
    } catch (e) {
      // ignore
    }
    if (!entry.walker) {
      evaluate(root);
      try {
        entry.walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
          acceptNode(node) {
            if (node.id === 'jiratack-overlay') return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          },
        });
      } catch (e) {
        return true;
      }
      entry.count = 0;
    }
    let node = entry.walker.nextNode();
    while (node) {
      evaluate(node);
      entry.count += 1;
      if (deadline !== null && entry.count % SCAN_CHECK_EVERY === 0) {
        try {
          if (performance.now() > deadline) return false;
        } catch (e) {
          // ignore timing errors, keep scanning
        }
      }
      node = entry.walker.nextNode();
    }
    return true;
  }

  function pruneDisconnected() {
    Array.from(shifted.keys()).forEach((el) => {
      if (!el.isConnected) shifted.delete(el);
    });
  }

  /**
   * Update the shift in place. A mode or panel change must not unshift and
   * re-shift every fixed element: that jump is exactly what a site's chat
   * script reacts to. The shift length is in CSS pixels *inside* the zoomed
   * page, so Fit mode passes `panel / scale` to move an element the full
   * panel width on screen; the overlap test stays in visual pixels.
   */
  function applyShift(px, zone) {
    shiftPx = Number.isFinite(px) && px > 0 ? px : SHIFT_PX;
    zonePx = Number.isFinite(zone) && zone > 0 ? zone : zonePx;
    try {
      document.documentElement.style.setProperty(SHIFT_VAR, `${shiftPx}px`);
    } catch (e) {
      // ignore
    }
    fullScan();
  }
  applyShift(shiftPx, options.zonePx);

  let initialLogged = false;

  function flush() {
    if (debounce) {
      window.clearTimeout(debounce);
      debounce = null;
    }
    if (maxWaitTimer) {
      window.clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
    if (continueTimer) {
      window.clearTimeout(continueTimer);
      continueTimer = null;
    }
    if (disposed) return;
    // A tab can be hidden while a chat widget loads. Keep the queued work and
    // let `visibilitychange` rescan it when the reviewer comes back, rather
    // than dropping it and leaving the widget under the sidebar.
    try {
      if (typeof document !== 'undefined' && document.hidden) return;
    } catch (e) {
      // ignore
    }
    let deadline = null;
    try {
      deadline = performance.now() + SCAN_BUDGET_MS;
    } catch (e) {
      deadline = null;
    }
    const roots = pendingRoots;
    const targets = pendingTargets;
    pendingRoots = [];
    pendingTargets = [];
    const remaining = [];
    roots.forEach((root) => {
      if (!scanSubtree(root, deadline)) remaining.push(root);
    });
    if (remaining.length > 0) {
      pendingRoots.unshift(...remaining);
      // Continue a scan already in progress on the next task. Waiting out the
      // mutation debounce between every 12 ms slice made a large page (tens
      // of thousands of nodes) take minutes to reach a late fixed bar.
      scheduleContinue();
    }
    targets.forEach(evaluate);
    pruneDisconnected();
    if (!initialLogged && pendingRoots.length === 0 && pendingTargets.length === 0) {
      initialLogged = true;
      try {
        jlog(`[JiraTack] fixed-shift: ${shifted.size} element(s) shifted`);
      } catch (e) {
        // ignore
      }
    }
  }

  function scheduleContinue() {
    if (disposed || continueTimer) return;
    continueTimer = window.setTimeout(() => {
      continueTimer = null;
      flush();
    }, 0);
  }

  function scheduleFlush() {
    if (disposed) return;
    if (debounce) window.clearTimeout(debounce);
    debounce = window.setTimeout(flush, RESCAN_MS);
    // A widget that animates on a timer resets the debounce on every frame.
    // This timer is never reset, so the scan still runs within a second.
    if (!maxWaitTimer) {
      maxWaitTimer = window.setTimeout(() => {
        maxWaitTimer = null;
        if (debounce) {
          window.clearTimeout(debounce);
          debounce = null;
        }
        flush();
      }, 1000);
    }
  }

  function fullScan() {
    if (disposed || !document.body) return;
    pendingRoots.push({ el: document.body });
    scheduleFlush();
  }

  let observer = null;
  try {
    observer = new MutationObserver((records) => {
      if (disposed) return;
      records.forEach((record) => {
        if (record.type === 'childList') {
          record.addedNodes.forEach((node) => {
            if (node && node.nodeType === 1) pendingRoots.push({ el: node });
          });
        } else if (record.type === 'attributes' && record.target) {
          pendingTargets.push(record.target);
        }
      });
      scheduleFlush();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
  } catch (e) {
    observer = null;
  }

  function handleResize() {
    // A rescan, never an unshift-all: our own layout changes dispatch resize
    // nudges, and unshifting everything on each one made every toggle move
    // fixed widgets twice. `evaluate` re-decides from the unshifted geometry
    // on its own, so a genuine window resize still drops elements that no
    // longer overlap.
    fullScan();
  }
  window.addEventListener('resize', handleResize);

  function handleVisibility() {
    if (!disposed) {
      try {
        if (!document.hidden) fullScan();
      } catch (e) {
        // ignore
      }
    }
  }
  try {
    document.addEventListener('visibilitychange', handleVisibility);
  } catch (e) {
    // ignore
  }

  // One rule for every shifted element. It lives in our own <style>, so the
  // site's inline styles keep their normal priority.
  try {
    if (document.head && !document.getElementById(SHIFT_STYLE_ID)) {
      const style = document.createElement('style');
      style.id = SHIFT_STYLE_ID;
      style.textContent = `.${SHIFT_CLASS} { translate: calc(-1 * var(${SHIFT_VAR}, ${SHIFT_PX}px)) 0; }`;
      document.head.appendChild(style);
    }
  } catch (e) {
    // ignore — without the rule the shift simply has no effect
  }

  fullScan();

  const api = {
    rescan: fullScan,
    size() {
      return shifted.size;
    },
    setShift: applyShift,
    destroy() {
      disposed = true;
      if (debounce) {
        window.clearTimeout(debounce);
        debounce = null;
      }
      if (maxWaitTimer) {
        window.clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      if (continueTimer) {
        window.clearTimeout(continueTimer);
        continueTimer = null;
      }
      if (observer) {
        try {
          observer.disconnect();
        } catch (e) {
          // ignore
        }
        observer = null;
      }
      window.removeEventListener('resize', handleResize);
      try {
        document.removeEventListener('visibilitychange', handleVisibility);
      } catch (e) {
        // ignore
      }
      Array.from(shifted.keys()).forEach(unshift);
      shifted.clear();
      try {
        const style = document.getElementById(SHIFT_STYLE_ID);
        if (style) style.remove();
        document.documentElement.style.removeProperty(SHIFT_VAR);
      } catch (e) {
        // ignore
      }
      pendingRoots = [];
      pendingTargets = [];
    },
  };
  return api;
}

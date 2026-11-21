const SHIFT_PX = 320;
const RESCAN_MS = 350;
const SCAN_BUDGET_MS = 12;
const SCAN_CHECK_EVERY = 128;

function viewportZoneLeft() {
  return window.innerWidth - SHIFT_PX;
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
    const id = typeof el.id === 'string' ? el.id : '';
    const cls = typeof el.className === 'string' ? el.className : '';
    return id.indexOf('jiratack-') === 0 || cls.indexOf('jiratack-') >= 0;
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

export function installFixedShift() {
  const shifted = new Map();
  let disposed = false;
  let debounce = null;
  let maxWaitTimer = null;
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

  function shift(el) {
    if (!supported || shifted.has(el)) return;
    let original = null;
    try {
      original = {
        value: el.style.getPropertyValue('translate'),
        priority: el.style.getPropertyPriority('translate'),
      };
    } catch (e) {
      original = null;
    }
    shifted.set(el, original);
    try {
      el.style.setProperty('translate', `-${SHIFT_PX}px 0`, 'important');
    } catch (e) {
      shifted.delete(el);
    }
  }

  function unshift(el) {
    if (!shifted.has(el)) return;
    const original = shifted.get(el);
    shifted.delete(el);
    try {
      if (original && original.value) {
        el.style.setProperty('translate', original.value, original.priority || '');
      } else {
        el.style.removeProperty('translate');
      }
    } catch (e) {
      // ignore
    }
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
    if (shifted.has(el)) return;
    if (overlapsSidebar(el, shifted) === true) shift(el);
  }

  function scanSubtree(root, deadline) {
    if (disposed || !root || root.nodeType !== 1) return true;
    if (root.id === 'jiratack-overlay') return true;
    try {
      if (!root.isConnected) return true;
    } catch (e) {
      // ignore
    }
    evaluate(root);
    let walker = null;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
        acceptNode(node) {
          if (node.id === 'jiratack-overlay') return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
    } catch (e) {
      return true;
    }
    let count = 0;
    let node = walker.nextNode();
    while (node) {
      evaluate(node);
      count += 1;
      if (deadline !== null && count % SCAN_CHECK_EVERY === 0) {
        try {
          if (performance.now() > deadline) return false;
        } catch (e) {
          // ignore timing errors, keep scanning
        }
      }
      node = walker.nextNode();
    }
    return true;
  }

  function pruneDisconnected() {
    Array.from(shifted.keys()).forEach((el) => {
      if (!el.isConnected) shifted.delete(el);
    });
  }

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
      scheduleFlush();
    }
    targets.forEach(evaluate);
    pruneDisconnected();
    if (!initialLogged && pendingRoots.length === 0 && pendingTargets.length === 0) {
      initialLogged = true;
      try {
        console.log(`[JiraTack] fixed-shift: ${shifted.size} element(s) shifted`);
      } catch (e) {
        // ignore
      }
    }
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
    pendingRoots.push(document.body);
    scheduleFlush();
  }

  let observer = null;
  try {
    observer = new MutationObserver((records) => {
      if (disposed) return;
      records.forEach((record) => {
        if (record.type === 'childList') {
          record.addedNodes.forEach((node) => {
            if (node && node.nodeType === 1) pendingRoots.push(node);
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
    // Recalculate from the unshifted geometry when the window changes: an
    // element that overlapped before may no longer do so.
    Array.from(shifted.keys()).forEach(unshift);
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

  fullScan();

  return {
    rescan: fullScan,
    size() {
      return shifted.size;
    },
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
      pendingRoots = [];
      pendingTargets = [];
    },
  };
}

const RESIZE_MS = 300;

export function computeFitScale(viewportWidth, sidebarWidthPx) {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return null;
  if (!Number.isFinite(sidebarWidthPx) || sidebarWidthPx <= 0) return null;
  if (viewportWidth <= sidebarWidthPx) return null;
  return (viewportWidth - sidebarWidthPx) / viewportWidth;
}

function getInline(el, prop) {
  try {
    return {
      value: el.style.getPropertyValue(prop),
      priority: el.style.getPropertyPriority(prop),
    };
  } catch (e) {
    return { value: '', priority: '' };
  }
}

function setInline(el, prop, value, priority) {
  try {
    el.style.setProperty(prop, value, priority || '');
  } catch (e) {
    // ignore
  }
}

function restoreInline(el, prop, saved) {
  try {
    if (saved && saved.value) setInline(el, prop, saved.value, saved.priority || '');
    else el.style.removeProperty(prop);
  } catch (e) {
    // ignore
  }
}

function supportsZoom() {
  try {
    return typeof CSS !== 'undefined'
      && typeof CSS.supports === 'function'
      && CSS.supports('zoom: 0.8');
  } catch (e) {
    return false;
  }
}

/**
 * Fit the page beside the sidebar.
 *
 * `zoom` reflows as well as scales and, unlike `transform: scale()`, does not
 * make <body> the containing block for `position: fixed` descendants. That is
 * the whole reason it is used: with a transform, a site's fixed chat bubble is
 * laid out against the scaled body and ends up at the bottom of the document,
 * off-screen. `zoom` keeps it pinned to the viewport, where the fixed-element
 * shifter can move it out from under the sidebar.
 *
 * The overlay is mounted on <html>, so it is not zoomed and stays 1:1.
 * Browsers without `zoom` fall back to the transform with a negative margin
 * compensation, and accept that fixed widgets move with the page.
 */
export function installFitScale(options = {}) {
  const sidebarWidth = options.sidebarWidth || 320;
  const minScale = typeof options.minScale === 'number' ? options.minScale : 0.5;
  const { onBelowFloor, onScaleChange } = options;

  const bodyEl = document.body;
  if (!bodyEl) return null;

  let scale = computeFitScale(window.innerWidth, sidebarWidth);
  if (scale === null || scale < minScale) return null;

  const zoomed = supportsZoom();
  const previous = {
    zoom: getInline(bodyEl, 'zoom'),
    transform: getInline(bodyEl, 'transform'),
    transformOrigin: getInline(bodyEl, 'transform-origin'),
    marginBottom: getInline(bodyEl, 'margin-bottom'),
  };

  let disposed = false;
  let debounce = null;

  function apply(next) {
    scale = next;
    if (zoomed) {
      setInline(bodyEl, 'zoom', String(next), 'important');
      return;
    }
    setInline(bodyEl, 'transform', `scale(${next})`, 'important');
    setInline(bodyEl, 'transform-origin', '0 0', 'important');
    // Transform scales visuals but not layout, so the document's scroll area
    // would stay at full height and leave empty space below the scaled
    // content. A negative margin-bottom pulls it down to match.
    let height = 0;
    try {
      height = bodyEl.scrollHeight;
    } catch (e) {
      height = 0;
    }
    const compensation = Math.round(height * (1 - next));
    setInline(bodyEl, 'margin-bottom', `-${compensation}px`, 'important');
  }

  apply(scale);

  function handleResize() {
    if (disposed) return;
    if (debounce) window.clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      debounce = null;
      if (disposed) return;
      const next = computeFitScale(window.innerWidth, sidebarWidth);
      if (next === null || next < minScale) {
        if (onBelowFloor) onBelowFloor();
        return;
      }
      if (Math.abs(next - scale) > 0.005) {
        apply(next);
        if (onScaleChange) onScaleChange(next);
      }
    }, RESIZE_MS);
  }
  window.addEventListener('resize', handleResize);

  return {
    get scale() {
      return scale;
    },
    usesZoom: zoomed,
    destroy() {
      disposed = true;
      if (debounce) {
        window.clearTimeout(debounce);
        debounce = null;
      }
      window.removeEventListener('resize', handleResize);
      restoreInline(bodyEl, 'zoom', previous.zoom);
      restoreInline(bodyEl, 'transform', previous.transform);
      restoreInline(bodyEl, 'transform-origin', previous.transformOrigin);
      restoreInline(bodyEl, 'margin-bottom', previous.marginBottom);
    },
  };
}

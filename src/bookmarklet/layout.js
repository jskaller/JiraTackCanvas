/**
 * One owner for the page-space the right-hand panel takes (D17).
 *
 * This module owns *how* space is reserved: the push margin on <html> (and its
 * style-element twin for !important), and the remembered layout mode. The
 * decision of *when* — which mode, which panel width, and the Fit zoom — is
 * orchestrated in index.js's `applyLayoutMode`, which is the only caller that
 * knows the QA dock's width and the reviewer's session.
 *
 * Everything here is inert until called: no module-level DOM access, so the
 * SDK bundle can load in contexts without a document.
 */

export const SIDEBAR_WIDTH_PX = 320;
export const LAYOUT_FIX_STYLE_ID = 'jiratack-layout-fix';
const LAYOUT_MODE_KEY = 'jiratack_layout_mode';

let savedHtmlMarginRight = null;
let savedHtmlTransition = null;
let savedBodyWidth = null;
let pushLayoutApplied = false;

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
    if (saved && saved.value) el.style.setProperty(prop, saved.value, saved.priority || '');
    else el.style.removeProperty(prop);
  } catch (e) {
    // ignore
  }
}

/** The remembered mode for this tab; Actual size (push) is the default. */
export function getStoredLayoutMode() {
  try {
    return window.sessionStorage.getItem(LAYOUT_MODE_KEY) === 'fit' ? 'fit' : 'push';
  } catch (e) {
    return 'push';
  }
}

export function setStoredLayoutMode(mode) {
  try {
    window.sessionStorage.setItem(LAYOUT_MODE_KEY, mode);
  } catch (e) {
    // ignore — the choice lasts for this document only
  }
}

/**
 * Reserve `width` px on the right of the page in Actual size mode.
 *
 * A fixed-width body would otherwise overflow once the margin takes effect,
 * so it is measured *before* the margin is applied and narrowed to match.
 */
export function applyPushLayout(width) {
  const panel = Number.isFinite(width) && width > 0 ? Math.round(width) : SIDEBAR_WIDTH_PX;
  try {
    const htmlEl = document.documentElement;
    const bodyEl = document.body;
    if (!htmlEl || !bodyEl) return;
    savedHtmlMarginRight = getInline(htmlEl, 'margin-right');
    savedHtmlTransition = getInline(htmlEl, 'transition');
    savedBodyWidth = getInline(bodyEl, 'width');

    const bodyWidthPx = Number.parseFloat(window.getComputedStyle(bodyEl).width);
    if (Number.isFinite(bodyWidthPx) && bodyWidthPx > htmlEl.clientWidth) {
      setInline(bodyEl, 'width', `calc(100% - ${panel}px)`, 'important');
    }

    setInline(htmlEl, 'transition', 'margin-right 0.2s ease-in-out', 'important');
    setInline(htmlEl, 'margin-right', `${panel}px`, 'important');
    pushLayoutApplied = true;
  } catch (e) {
    // ignore — overlay still works, the sidebar just covers content
  }
}

/**
 * Reserve `width` px on the right in Fit mode.
 *
 * Zoom alone is not enough: `zoom: 0.81` makes the layout viewport
 * `innerWidth / 0.81`, so `width: 100%` still paints across the whole window
 * and slides under the sidebar. Reserving the panel on <html> (outside the
 * zoomed body) leaves the body exactly the space beside it. The body is NOT
 * narrowed here — push does that, and doing both would reserve twice.
 */
export function applyFitLayout(width) {
  const panel = Number.isFinite(width) && width > 0 ? Math.round(width) : SIDEBAR_WIDTH_PX;
  try {
    const htmlEl = document.documentElement;
    if (!htmlEl) return;
    savedHtmlMarginRight = getInline(htmlEl, 'margin-right');
    savedHtmlTransition = getInline(htmlEl, 'transition');
    setInline(htmlEl, 'transition', 'margin-right 0.2s ease-in-out', 'important');
    setInline(htmlEl, 'margin-right', `${panel}px`, 'important');
    pushLayoutApplied = true;
  } catch (e) {
    // ignore — the page is still fitted, it just runs under the panel
  }
}

/** Give the reserved space back, restoring whatever was there before. */
export function restorePushLayout() {
  if (!pushLayoutApplied) return;
  try {
    const htmlEl = document.documentElement;
    const bodyEl = document.body;
    if (htmlEl) {
      restoreInline(htmlEl, 'margin-right', savedHtmlMarginRight);
      restoreInline(htmlEl, 'transition', savedHtmlTransition);
    }
    if (bodyEl) {
      restoreInline(bodyEl, 'width', savedBodyWidth);
    }
  } catch (e) {
    // ignore
  }
  pushLayoutApplied = false;
  savedHtmlMarginRight = null;
  savedHtmlTransition = null;
  savedBodyWidth = null;
}

/**
 * The margin's style-element twin. An inline `!important` margin is not enough
 * on its own: some sites set `html { margin: 0 !important }` in their own
 * stylesheet, and the reserve would silently lose to it.
 */
export function buildLayoutFixCss(width) {
  const panel = Number.isFinite(width) && width > 0 ? Math.round(width) : SIDEBAR_WIDTH_PX;
  return `html{margin-right:${panel}px !important;}`;
}

export function injectLayoutFix(width) {
  try {
    if (!document.head) return;
    const existing = document.getElementById(LAYOUT_FIX_STYLE_ID);
    if (existing) {
      existing.textContent = buildLayoutFixCss(width);
      return;
    }
    const style = document.createElement('style');
    style.id = LAYOUT_FIX_STYLE_ID;
    style.textContent = buildLayoutFixCss(width);
    document.head.appendChild(style);
  } catch (e) {
    // ignore — fixed elements just stay under the sidebar
  }
}

export function removeLayoutFix() {
  try {
    const el = document.getElementById(LAYOUT_FIX_STYLE_ID);
    if (el) el.remove();
  } catch (e) {
    // ignore
  }
}

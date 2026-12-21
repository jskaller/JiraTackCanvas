import { exchangeSession, clearSession } from './auth.js';
import { postToSelf } from './transport.js';
import { getPins, listCanvasesForUser, createCanvas, updatePinPosition, uploadAttachment, getStyleGuide, getQaDecisions, saveQaDecisions, getQaIgnore, setQaIgnore, getQaTickets, getQaTicket, getQaDictionaries, getQaCreateMeta, saveQaDraft, submitQaTicket, attachQaTicket, setQaContainer, toggleQaFinding, getQaDictionary, getQaWordPacks, getCachedWordPack, getCachedDictionary, searchUsers, getIssueTypes, getPriorities, getAttachmentLimits, exchangeGuestCode } from './api.js';
import { createOverlay, removeOverlay } from './overlay.js';
import { showCaptureInterstitial } from './captureInterstitial.js';
import { renderPins, createPendingPin, pinPagePoint } from './pins.js';
import { renderSidebar } from './sidebar.js';
import { createQaLauncher } from './qa.js';
import { filterSuppressedResult } from './qaFindings.js';
import { languageOf, resolveLanguage, selectableLanguages } from '../shared/languages.js';
import { dictionaryCatalogueEntry } from '../shared/dictionaryCatalogue.js';
import { collectNetworkFailures } from './qaNetwork.js';
import { collectMissingAssets } from './qaAssets.js';
import { collectPageLinks, checkLinks } from './qaLinks.js';
import { collectHygieneIssues } from './qaHygiene.js';
import { collectStyleGuideIssues } from './qaStyleGuide.js';
import { collectReadabilityIssues } from './qaReadability.js';
import { collectAccessibilityIssues } from './qaAccessibility.js';
import { collectGrammarIssues } from './qaGrammar.js';
import { collectLargeAssetIssues } from './qaLargeAssets.js';
import { collectCopyDiff } from './qaDiff.js';
import { requestProjects } from './extensionProjects.js';
import { collectSpellingIssues, downloadDictionary } from './qaSpelling.js';
import { compactPanelState, readPanelState, writePanelState } from './panelState.js';
import { jlog } from './jlog.js';
import {
  SIDEBAR_WIDTH_PX,
  applyFitLayout,
  applyPushLayout,
  getStoredLayoutMode,
  injectLayoutFix,
  removeLayoutFix,
  restorePushLayout,
  setStoredLayoutMode,
} from './layout.js';
import { installPinMode } from './pinMode.js';
import { computePinPosition } from './pinMode.js';
import { installTextSuggest } from './textSuggest.js';
import { openPinPopover, openTextPopover } from './capturePopover.js';
import { buildAnchor } from './textAnchor.js';
import { captureVisibleTab, supportsTabScreenshot } from './tabScreenshot.js';
import { getBufferSnapshot } from './consoleProxy.js';
import { createMoveConfirm } from './moveConfirm.js';
import { createTextPreview } from './textPreview.js';
import { captureScreenshot, captureCanvasThumbnail, captureViewportScreenshot, lastScreenshotFailure } from './screenshot.js';
import { renderTicketForm } from './form.js';
import { installFixedShift } from './fixedShift.js';
import { installFitScale } from './fitScale.js';
import { playDoneAnimation } from './done.js';
import { installConsoleProxy, restoreConsoleProxy, clearConsoleBuffer } from './consoleProxy.js';
import { normalizeUrl, stripDeepLinkParams } from '../shared/urlNormalize.js';
import { canvasDefaultPageUrl, pageIsInCanvas } from '../shared/canvasNavigation.js';
import { screenshotFilename } from '../shared/pinMove.js';
import { isSeedPin } from '../shared/seedPin.js';
import { sortPinsNewestFirst } from '../shared/pinOrder.js';
import { buildRefreshUrl, isSdkOutdated } from '../shared/bookmarklet.js';
import { toSafeHttpUrl } from '../shared/safeUrl.js';
import styles from './styles.css?inline';

// Replaced at build time by scripts/embed-sdk.js with the bundle hash.
export const RUNNING_SDK_VERSION = '__JIRATACK_SDK_VERSION__';

const LOG_PREFIX = '[JiraTack]';
const MIN_FIT_SCALE = 0.5;

// The live session: one overlay per document. Everything below reads it.
let current = null;

function teardownLayout(options = {}) {
  if (current && current.fitScale) {
    try {
      current.fitScale.destroy();
    } catch (e) {
      // ignore
    }
    current.fitScale = null;
  }
  // A mode change keeps the shifter and only updates its length: destroying
  // it would unshift every fixed element and re-shift it a moment later, and
  // that jump is visible to the site's own scripts.
  if (current && current.fixedShift && options.keepFixedShift !== true) {
    try {
      current.fixedShift.destroy();
    } catch (e) {
      // ignore
    }
    current.fixedShift = null;
  }
  removeLayoutFix();
  restorePushLayout();
}

/**
 * The width the page must make room for: the ticket sidebar, or the QA dock
 * while it is open (it is wider and draggable). The layout modes were built
 * for a fixed 320px, which left fixed widgets under a 480px dock.
 */
function effectivePanelWidth() {
  try {
    if (current && current.qaLauncher) {
      // Hide Sidebar releases the page completely: the dock stays open in
      // memory (workspace and run preserved) but reserves no width.
      if (typeof current.qaLauncher.isPeeking === 'function' && current.qaLauncher.isPeeking()) return 0;
      if (typeof current.qaLauncher.isOpen === 'function' && current.qaLauncher.isOpen()) {
        const width = Number(current.qaLauncher.width());
        if (Number.isFinite(width) && width > SIDEBAR_WIDTH_PX) return Math.round(width);
      }
    }
  } catch (e) {
    // ignore
  }
  return SIDEBAR_WIDTH_PX;
}

function syncLayout() {
  if (!current) return;
  const width = effectivePanelWidth();
  if (width === current.layoutPanelWidth) return;
  current.layoutPanelWidth = width;
  applyLayoutMode(current.layoutMode || 'push');
}

/**
 * Layout sync for a control that changes width continuously (a drag): one
 * reflow per frame rather than one per pointer event (D78).
 */
let layoutSyncFrame = null;
function scheduleLayoutSync() {
  if (layoutSyncFrame !== null) return;
  layoutSyncFrame = window.requestAnimationFrame(() => {
    layoutSyncFrame = null;
    syncLayout();
  });
}

function applyLayoutMode(mode) {
  if (!current) return 'push';
  const panel = current.layoutPanelWidth || effectivePanelWidth();
  current.layoutPanelWidth = panel;
  // State the inputs before deciding: "fit is on but the page is not fitted"
  // gave nothing to work with, and the numbers are the whole answer (D73).
  jlog(`[JiraTack] layout: request ${mode} (viewport ${window.innerWidth}, panel ${panel}, min ${MIN_FIT_SCALE})`);
  teardownLayout({ keepFixedShift: true });
  if (panel <= 0) {
    // Hide Sidebar: give the page its full width back and remove the fixed
    // widget shift, but keep the reviewer's push/fit preference for restore.
    if (current.fixedShift) {
      try {
        current.fixedShift.destroy();
      } catch (e) {
        // ignore
      }
      current.fixedShift = null;
    }
    jlog('[JiraTack] layout: hidden sidebar (panel 0px)');
    return current.layoutMode || 'push';
  }
  let effective = mode === 'fit' ? 'fit' : 'push';
  if (effective === 'fit') {
    let installed = null;
    try {
      installed = installFitScale({
        sidebarWidth: panel,
        minScale: MIN_FIT_SCALE,
        onBelowFloor: () => {
          if (current && current.layoutMode === 'fit') {
            applyLayoutMode('push');
            setStoredLayoutMode('push');
            renderPinsAndSidebar();
            showToast('Window too narrow — using Actual size.');
          }
        },
        onScaleChange: () => {
          if (current && current.layoutMode === 'fit') {
            // The shift is applied inside the zoomed page, so divide by the
            // scale to clear the panel on screen.
            if (current.fixedShift && current.fitScale) {
              current.fixedShift.setShift(panel / current.fitScale.scale, panel);
            }
            renderPinsAndSidebar();
          }
        },
      });
    } catch (e) {
      installed = null;
    }
    if (!installed) {
      // Say why fit was refused; a silent downgrade to push reads exactly like
      // "fit is on but nothing happened" (D73).
      jlog(`[JiraTack] layout: fit declined (viewport ${window.innerWidth}, panel ${panel}) — using push`);
      effective = 'push';
    } else {
      current.fitScale = installed;
      jlog(`[JiraTack] layout: fit applied at zoom ${installed.scale.toFixed(3)}`);
    }
  }
  const shiftCss = effective === 'push'
    ? panel
    : panel / (current.fitScale ? current.fitScale.scale : 1);
  if (effective === 'push') {
    applyPushLayout(panel);
    injectLayoutFix(panel);
  } else {
    // Fit reserves the panel too (D74): zoom does not, so the page used to
    // scale and still slide under the sidebar.
    applyFitLayout(panel);
    injectLayoutFix(panel);
  }
  if (current.fixedShift && typeof current.fixedShift.setShift === 'function') {
    // Reuse: the classes stay on the elements, only the length changes.
    current.fixedShift.setShift(shiftCss, panel);
  } else {
    try {
      current.fixedShift = installFixedShift({ shiftPx: shiftCss, zonePx: panel });
    } catch (e) {
      current.fixedShift = null;
      jlog(`[JiraTack] layout: fixed shifter failed: ${e && (e.message || e)}`);
    }
  }
  current.layoutMode = effective;
  jlog(`[JiraTack] layout: ${effective}${effective === 'fit' && current.fitScale ? ` (zoom ${current.fitScale.scale.toFixed(3)})` : ''}, panel ${panel}px, fixed shifted ${current.fixedShift ? current.fixedShift.size() : 0}`);
  // A layout change moves fixed elements; let site widgets recalculate. Two
  // nudges, because most scripts debounce resize by a few hundred ms.
  try {
    // Site widgets reposition on resize; some only on scroll. Both, twice,
    // because most debounce by a few hundred milliseconds.
    const nudge = () => {
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('scroll'));
    };
    window.setTimeout(nudge, 0);
    window.setTimeout(nudge, 400);
  } catch (e) {
    // ignore
  }
  return effective;
}

function handleLayoutModeChange(next) {
  if (!current) {
    jlog('[JiraTack] layout change ignored: no session yet');
    return;
  }
  if (next === current.layoutMode) {
    // The rendered switch disagreed with the live mode; say so rather than
    // failing silently, because a silent toggle looks exactly like a bug.
    jlog(`[JiraTack] layout: already ${current.layoutMode}, nothing to do`);
    return;
  }
  applyLayoutMode(next);
  setStoredLayoutMode(current.layoutMode);
  renderPinsAndSidebar();
}

function getPageUrl() {
  return normalizeUrl(stripDeepLinkParams(window.location.href));
}

function guestInstallId() {
  const token = current && current.config && typeof current.config.token === 'string'
    ? current.config.token
    : '';
  const dot = token.indexOf('.');
  const suffix = dot === -1 ? '' : token.slice(dot + 1);
  if (/^[a-f0-9]{32}$/.test(suffix)) return suffix;
  const key = 'jiratack:installId:47873476-1bf1-4291-9178-a65ef01abd46';
  try {
    const stored = window.localStorage.getItem(key) || '';
    if (/^[a-f0-9]{32}$/.test(stored)) return stored;
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const generated = Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');
    window.localStorage.setItem(key, generated);
    return generated;
  } catch (e) {
    return '';
  }
}

function persistGuestConfigToExtension(config) {
  if (!current || !config || current.config.channel !== 'extension') return Promise.resolve(false);
  return new Promise((resolve) => {
    const requestId = `guestcfg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    let timer = null;
    function finish(value) {
      if (settled) return;
      settled = true;
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(Boolean(value));
    }
    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'guest-config-result'
        || data.requestId !== requestId) return;
      finish(data.ok === true);
    }
    window.addEventListener('message', onMessage);
    timer = window.setTimeout(() => finish(false), 5000);
    postToSelf({
      source: 'jiratack',
      type: 'guest-config',
      requestId,
      config: {
        token: config.token,
        apiUrl: config.apiUrl,
        sdkUrl: config.sdkUrl || '',
        canvasId: 'guest',
        canvasName: 'Guest canvases',
        sdkVersion: config.sdkVersion || '',
      },
    });
  });
}

function guestCanvasOpenedKey(canvasKey) {
  return `jiratack:guestCanvasOpened:${canvasKey}`;
}

function guestCanvasWasOpened(canvasKey) {
  try {
    return window.localStorage.getItem(guestCanvasOpenedKey(canvasKey)) === '1';
  } catch (e) {
    return false;
  }
}

function markGuestCanvasOpened(canvasKey) {
  if (!canvasKey) return;
  try {
    window.localStorage.setItem(guestCanvasOpenedKey(canvasKey), '1');
  } catch (e) {
    // Storage blocked: navigation still works for this page.
  }
}

async function handleGuestCodeSubmit(rawCode) {
  if (!current || !current.session || current.session.scope !== 'guest_create') return;
  const code = String(rawCode || '').trim();
  if (!code) {
    current.guestCodeError = 'Enter a guest code.';
    current.guestCodeStatus = '';
    current.guestCodeOpen = true;
    renderPinsAndSidebar();
    return;
  }
  current.guestCodeBusy = true;
  current.guestCodeError = '';
  current.guestCodeStatus = 'Checking guest code…';
  current.guestCodeOpen = true;
  renderPinsAndSidebar();
  try {
    const installId = guestInstallId();
    if (!installId) throw new Error('This browser could not be identified. Reopen the install link.');
    const data = await exchangeGuestCode(current.config, code, installId);
    if (!current) return;
    if (!data || typeof data.token !== 'string' || !data.token) {
      throw new Error('That guest code could not be used.');
    }
    const nextConfig = {
      ...current.config,
      token: data.token,
      apiUrl: data.apiUrl || current.config.apiUrl,
      sdkUrl: data.sdkUrl || current.config.sdkUrl,
      installUrl: data.installUrl || current.config.installUrl || null,
      canvasId: 'guest',
      canvasName: 'Guest canvases',
    };
    if (current.config.channel === 'extension') {
      await persistGuestConfigToExtension(nextConfig);
    } else {
      try {
        window.localStorage.setItem('jiratack:guestToken', data.token);
      } catch (e) {
        // Server-side device mapping still upgrades older bookmarklets.
      }
    }
    if (!current) return;
    if (window.__jiratackConfig && typeof window.__jiratackConfig === 'object') {
      window.__jiratackConfig = {
        ...window.__jiratackConfig,
        token: nextConfig.token,
        apiUrl: nextConfig.apiUrl,
        sdkUrl: nextConfig.sdkUrl || '',
      };
    }
    const session = await exchangeSession(nextConfig, { force: true });
    if (!current) return;
    current.config = nextConfig;
    current.session = session;
    const access = Array.isArray(session.canvasAccess)
      ? session.canvasAccess.filter((item) => item && item.key)
      : (Array.isArray(data.canvasAccess) ? data.canvasAccess.filter((item) => item && item.key) : []);
    current.canvasAccess = access;
    current.guestCodeBusy = false;
    current.guestCodeDraft = '';
    current.guestCodeError = '';
    current.guestCodeOpen = true;
    current.guestCodeStatus = access.length === 1
      ? 'Guest code applied — 1 canvas available.'
      : `Guest code applied — ${access.length} canvases available.`;
    if (access.length === 0) {
      current.canvasKey = null;
      current.canvasName = null;
      current.loading = false;
      current.loadError = 'No canvases are available for this link. Ask the person who sent it for a new one.';
      current.pins = [];
      renderPinsAndSidebar();
      return;
    }
    const keep = access.some((item) => item.key === current.canvasKey);
    const nextKey = keep ? current.canvasKey : access[0].key;
    await handleGuestCanvasSelect(nextKey);
  } catch (e) {
    if (!current) return;
    current.guestCodeBusy = false;
    current.guestCodeOpen = true;
    current.guestCodeError = (e && e.message) || 'That guest code could not be used.';
    current.guestCodeStatus = '';
    renderPinsAndSidebar();
  }
}

function removeBootstrapLoading() {
  const loader = document.getElementById('jiratack-bootstrap-loading');
  if (loader) loader.remove();
  const style = document.getElementById('jiratack-bootstrap-style');
  if (style) style.remove();
}

function injectStyles() {
  if (document.getElementById('jiratack-styles')) return;
  const style = document.createElement('style');
  style.id = 'jiratack-styles';
  style.textContent = styles;
  document.head.appendChild(style);
}

function showToast(message) {
  const container = document.getElementById('jiratack-toast-container');
  if (!container) return () => {};
  const toast = document.createElement('div');
  toast.className = 'jiratack-toast';
  toast.textContent = message;
  container.appendChild(toast);
  const timer = window.setTimeout(() => {
    toast.remove();
  }, 4000);
  // Callers with a follow-up (the QA capture wait, D61) dismiss early so a
  // stale notice never outlives the state it described.
  return () => {
    window.clearTimeout(timer);
    toast.remove();
  };
}

/**
 * Bring a pin into the middle of the page.
 *
 * Used when the reviewer picks a ticket from the sidebar (click or arrow keys):
 * the pin may be anywhere on a long page, and "highlighted in the list" is only
 * useful if the page shows you where it is. Never triggered by clicking the pin
 * itself — it is already where the reviewer is looking — and never on hover.
 */
function centrePinOnPage(key) {
  if (!current) return;
  const pin = (current.pins || []).find((entry) => entry.key === key);
  if (!pin) return;
  const point = pinPagePoint(pin);
  if (!point) return;

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const viewY = point.y - window.scrollY;
  const viewX = point.x - window.scrollX;

  const centredVertically = Math.abs(viewY - viewportHeight / 2) <= viewportHeight * 0.18;
  const onScreenHorizontally = viewX >= 0 && viewX <= viewportWidth;
  if (centredVertically && onScreenHorizontally) return;

  const next = { top: Math.max(0, Math.round(point.y - viewportHeight / 2)), behavior: 'smooth' };
  // Only pull horizontally when the pin is actually off-screen: horizontal
  // scrolling reflows many pages for no benefit when the pin is already visible.
  if (!onScreenHorizontally) {
    next.left = Math.max(0, Math.round(point.x - viewportWidth / 2));
  }
  try {
    window.scrollTo(next);
  } catch (e) {
    window.scrollTo(next.left || window.scrollX, next.top);
  }
}

function scrollPairIntoView(key) {
  if (!current) return;

  try {
    const escaped = String(key).replace(/"/g, '\\"');
    const card = document.querySelector(
      `#jiratack-sidebar .jiratack-ticket-card[data-key="${escaped}"]`,
    );
    if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (e) {
    // ignore
  }
}

function select(key, options = {}) {
  if (!current) return;
  current.selectedKey = key;
  if (current.pinsController) current.pinsController.select(key);
  if (current.sidebarController) current.sidebarController.select(key);
  scrollPairIntoView(key);
  if (options.centre) centrePinOnPage(key);
}

function handlePinHover(pin) {
  if (!current || !current.sidebarController || !current.sidebarController.setHover) return;
  current.sidebarController.setHover(pin ? pin.key : null);
}

function handleCardHover(pin) {
  if (!current || !current.pinsController || !current.pinsController.setHover) return;
  current.pinsController.setHover(pin ? pin.key : null);
}

const WALK_DIRECTION = { ArrowDown: 1, ArrowUp: -1 };
const NAV_STATE_KEY = 'jiratack_nav_state';

function saveNavState(state) {
  try {
    window.sessionStorage.setItem(NAV_STATE_KEY, JSON.stringify(state));
  } catch (e) {
    // ignore
  }
}

function readNavState() {
  try {
    const raw = window.sessionStorage.getItem(NAV_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

function clearNavState() {
  try {
    window.sessionStorage.removeItem(NAV_STATE_KEY);
  } catch (e) {
    // ignore
  }
}

function restoreNavFilter(canvasKey) {
  const state = readNavState();
  clearNavState();
  if (!state || state.canvasKey !== canvasKey) return null;
  return state.filter === 'page' ? 'page' : 'all';
}

const CROSS_PAGE_NOTICE_MS = 3000;
// Long enough for the carry message to reach the extension before the page
// goes away, short enough to feel like a normal link.
const CARRY_NOTICE_MS = 400;

function showPageNotice(message, durationMs, onProceed) {
  if (!message) return null;
  const host = document.getElementById('jiratack-overlay') || document.body;
  if (!host) return null;
  const notice = document.createElement('div');
  notice.className = 'jiratack-page-notice';
  notice.textContent = message;
  if (typeof onProceed === 'function') {
    notice.classList.add('jiratack-page-notice-clickable');
    notice.setAttribute('role', 'button');
    notice.tabIndex = 0;
    notice.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onProceed();
    });
    notice.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        onProceed();
      }
    });
  } else {
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
  }
  host.appendChild(notice);
  const lifetime = (typeof durationMs === 'number' ? durationMs : CROSS_PAGE_NOTICE_MS) + 800;
  window.setTimeout(() => {
    notice.remove();
  }, lifetime);
  return notice;
}

function handleBeforeNavigate(pin, proceed) {
  if (!current) return 0;
  saveNavState({
    canvasKey: current.canvasKey,
    filter: current.filter || 'all',
    selectedKey: pin ? pin.key : null,
  });
  const label = pin && pin.key ? pin.key : 'the ticket';

  // The extension can put the overlay back on the next page: the background
  // keeps a one-shot carry flag for this tab and re-injects after the
  // navigation completes (D40). The sticky flag covers an overlay that is
  // still open; the carry covers this one — the reviewer closed it, so sticky
  // is already cleared, and the ticket click is an explicit ask to follow.
  if (current.config && current.config.channel === 'extension') {
    try {
      window.postMessage({ source: 'jiratack', type: 'carry-overlay', url: pin && pin.url ? pin.url : null }, '*');
    } catch (e) {
      // no bridge: fall through to the manual notice
    }
    showPageNotice(
      `Opening ${label} on its page. JiraTack will reopen there.`,
      CARRY_NOTICE_MS,
      proceed,
    );
    return CARRY_NOTICE_MS;
  }

  showPageNotice(
    `Opening ${label}. This is on another page. You will need to re-open the JiraTack bookmark to continue.`,
    CROSS_PAGE_NOTICE_MS,
    proceed,
  );
  return CROSS_PAGE_NOTICE_MS;
}

function isInteractiveTarget(el) {
  if (!el || !el.closest) return false;
  return Boolean(el.closest('input, textarea, select, a, button, [contenteditable="true"]'));
}

function handleSidebarMouseDown(event) {
  if (isInteractiveTarget(event.target)) return;
  const sidebar = event.currentTarget;
  try {
    sidebar.focus({ preventScroll: true });
  } catch (e) {
    sidebar.focus();
  }
}

function handleSidebarKeydown(event) {
  if (!current) return;
  if (event.defaultPrevented) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const direction = WALK_DIRECTION[event.key];
  if (!direction) return;
  if (isInteractiveTarget(event.target)) return;

  const keys = current.sidebarController && current.sidebarController.getKeys
    ? current.sidebarController.getKeys()
    : [];
  if (keys.length === 0) return;

  event.preventDefault();
  const index = keys.indexOf(current.selectedKey);
  let next;
  if (index === -1) {
    next = direction > 0 ? 0 : keys.length - 1;
  } else {
    next = Math.min(keys.length - 1, Math.max(0, index + direction));
  }
  select(keys[next], { centre: true });
}

function handleDone({ pin, cardEl }) {
  const pinEl = current && current.pinsController && current.pinsController.elementsByKey
    ? current.pinsController.elementsByKey.get(pin.key)
    : null;
  playDoneAnimation({ pinEl, cardEl });
}

function handleFilterChange(filter) {
  if (!current) return;
  current.filter = filter;
  renderPinsAndSidebar();
}

// The single visibility control (D38, amended). The project rule is the default;
// the reviewer's per-canvas choice (localStorage) overrides it; View All is a
// temporary peek that changes nothing.
const STATUS_FILTER_PREFIX = 'jiratack:statusFilter:';

function statusNameOf(pin) {
  return pin && pin.status && pin.status.name ? String(pin.status.name) : '';
}

function readStatusRule(canvasKey) {
  if (!canvasKey) return null;
  try {
    const raw = window.localStorage.getItem(`${STATUS_FILTER_PREFIX}${canvasKey}`);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((name) => typeof name === 'string' && name.length > 0);
  } catch (e) {
    return null;
  }
}

function writeStatusRule(canvasKey, names) {
  if (!canvasKey) return;
  try {
    if (names === null) {
      window.localStorage.removeItem(`${STATUS_FILTER_PREFIX}${canvasKey}`);
      return;
    }
    const unique = Array.from(new Set(names.filter((name) => typeof name === 'string' && name.length > 0)));
    window.localStorage.setItem(`${STATUS_FILTER_PREFIX}${canvasKey}`, JSON.stringify(unique));
  } catch (e) {
    // Storage blocked: the choice still applies for this session.
  }
}

function statusesOnCanvas(pins) {
  const counts = new Map();
  pins.forEach((pin) => {
    const name = statusNameOf(pin);
    if (!name) return;
    counts.set(name, (counts.get(name) || 0) + 1);
  });
  return Array.from(counts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function resolveStatusState(pins) {
  if (!current) {
    return { hidden: new Set(), groups: [], hiddenCount: 0, rule: [], ruleIsDefault: true, showAll: false };
  }
  // Re-read the stored rule when the canvas changed, so one canvas's choice
  // never leaks into another.
  if (current.statusHiddenCanvas !== current.canvasKey) {
    current.statusHidden = readStatusRule(current.canvasKey);
    current.statusHiddenCanvas = current.canvasKey;
    current.statusShowAll = false;
    current.statusPanelOpen = false;
  }

  const groups = statusesOnCanvas(pins);
  // The project rule comes down as a per-pin flag on the pins it hides.
  const defaultHidden = new Set(pins.filter((pin) => pin.filtered).map(statusNameOf).filter(Boolean));
  const ruleList = current.statusHidden === null ? Array.from(defaultHidden) : current.statusHidden;
  const rule = new Set(ruleList);
  const showAll = Boolean(current.statusShowAll);
  const hidden = showAll ? new Set() : new Set(rule);
  // The count describes what the FILTER is holding back, even while View All is
  // showing everything — that is the number the badge offers to re-hide.
  const hiddenCount = pins.filter((pin) => rule.has(statusNameOf(pin))).length;

  current.statusRule = Array.from(rule);
  return {
    hidden,
    groups,
    hiddenCount,
    rule: current.statusRule,
    ruleIsDefault: current.statusHidden === null,
    showAll,
  };
}

function applyStatusRule(names) {
  if (!current) return;
  writeStatusRule(current.canvasKey, names);
  current.statusHidden = names;
  current.statusHiddenCanvas = current.canvasKey;
  current.statusShowAll = false;
  renderPinsAndSidebar();
}

function handleStatusFilterChange(mode) {
  if (!current) return;
  current.statusShowAll = mode === 'all';
  renderPinsAndSidebar();
}

function handleStatusPanelToggle() {
  if (!current) return;
  current.statusPanelOpen = !current.statusPanelOpen;
  renderPinsAndSidebar();
}

function handleStatusToggle(name, show) {
  if (!current || !name) return;
  const next = new Set(Array.isArray(current.statusRule) ? current.statusRule : []);
  if (show) next.delete(name);
  else next.add(name);
  applyStatusRule(Array.from(next));
}

function handleStatusAll() {
  applyStatusRule([]);
}

function handleStatusNone() {
  if (!current) return;
  const pins = (current.pins || []).filter((pin) => !isSeedPin(pin));
  applyStatusRule(statusesOnCanvas(pins).map((group) => group.name));
}

function handleStatusReset() {
  applyStatusRule(null);
}

function handleMatchModeChange(mode) {
  if (!current) return;
  current.matchMode = mode === 'exact' || mode === 'path' ? mode : 'smart';
  renderPinsAndSidebar();
}

function clearPendingPin() {
  if (current && current.pendingPin) {
    current.pendingPin.destroy();
    current.pendingPin = null;
  }
}

// A text preview replaces the words; the pin at the capture point would sit on
// top of the replacement. Hide it while the preview is on and restore it when
// the page is restored.
function setPendingPinHidden(hidden) {
  if (!current || !current.pendingPin || !current.pendingPin.el) return;
  current.pendingPin.el.classList.toggle('jiratack-pin-preview-hidden', hidden === true);
}

function setPreviewPinHidden(key, hidden) {
  if (!current || !key || !current.pinsController) return;
  const el = current.pinsController.elementsByKey.get(key);
  if (!el) return;
  el.classList.toggle('jiratack-pin-preview-hidden', hidden === true);
  if (hidden && current.pinsController.setHover) current.pinsController.setHover(null);
}

const HYDRATION_RETRY_MS = 1500;

function cancelHydration() {
  if (!current) return;
  if (typeof current.hydrationToken !== 'number') current.hydrationToken = 0;
  if (!(current.hydrationKeys instanceof Set)) current.hydrationKeys = new Set();
  current.hydrationToken += 1;
  current.hydrationKeys.clear();
  current.hydrationRunning = false;
}

function scheduleHydration(key) {
  if (!current || !key) return;
  if (!(current.hydrationKeys instanceof Set)) current.hydrationKeys = new Set();
  current.hydrationKeys.add(key);
  if (current.hydrationRunning) return;
  runHydration();
}

async function runHydration() {
  if (!current) return;
  current.hydrationRunning = true;
  const token = current.hydrationToken;
  const canvasAtStart = current.canvasKey;
  const keys = current.hydrationKeys;

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!current || current.hydrationToken !== token) return;

      let data = null;
      try {
        data = await getPins(current.config, current.session, canvasAtStart, getPageUrl(), true);
      } catch (e) {
        data = null;
      }

      if (!current || current.hydrationToken !== token || current.canvasKey !== canvasAtStart) {
        return;
      }

      if (data) {
        const byKey = new Map(((data && data.pins) || []).map((pin) => [pin.key, pin]));
        Array.from(keys).forEach((key) => {
          const fresh = byKey.get(key);
          if (!fresh) return;
          const existing = (current.pins || []).find((pin) => pin.key === key);
          if (!existing) return;
          Object.assign(existing, fresh);
          if (current.sidebarController && current.sidebarController.updatePin) {
            current.sidebarController.updatePin(key, existing);
          }
          if (current.pinsController && current.pinsController.updatePin) {
            current.pinsController.updatePin(existing);
          }
          keys.delete(key);
        });
      }

      if (keys.size === 0) return;
      if (attempt === 0) {
        await new Promise((resolve) => window.setTimeout(resolve, HYDRATION_RETRY_MS));
      }
    }
  } finally {
    if (current && current.hydrationToken === token) {
      current.hydrationRunning = false;
    }
  }
}

function handleEditStart(pin) {
  if (!current || !pin || !(current.hydrationKeys instanceof Set)) return;
  current.hydrationKeys.delete(pin.key);
}

function schedulePinReposition(delay) {
  if (!current) return;
  if (current.pinRepositionTimer) {
    window.clearTimeout(current.pinRepositionTimer);
  }
  current.pinRepositionTimer = window.setTimeout(() => {
    if (!current) return;
    current.pinRepositionTimer = null;
    if (current.pinsController && current.pinsController.update) {
      current.pinsController.update();
    }
  }, typeof delay === 'number' ? delay : 320);
}

function dismissTicketForm() {
  destroyCapturePopover();
  if (current && current.formController) {
    try {
      current.formController.destroy();
    } catch (e) {
      // ignore
    }
    current.formController = null;
  }
  if (current) {
    current.composing = false;
    current.composeListOpen = false;
  }
  if (current && current.overlay && current.overlay.formEl) {
    current.overlay.formEl.textContent = '';
  }
  clearPendingPin();
  // Leave compose mode: restore filters and the ticket list immediately.
  if (current) renderPinsAndSidebar();
}

function stripLocationDeepLinks() {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('jiratack_ticket') && !url.searchParams.has('jiratack_canvas')) return;
    window.history.replaceState({}, '', stripDeepLinkParams(url.toString()));
  } catch (e) {
    // ignore
  }
}

function selectAndScroll(key) {
  select(key);
}

/**
 * The bundle is fetched with ?v=<version baked into the bookmark>, so a bookmark
 * dragged from an older build keeps running old code with no way to notice.
 * The exchange reports the live SDK version; when they differ, offer a one-click
 * replacement link that preserves the invitation and pairing.
 */
function warnIfOutdated(config, session) {
  // In the extension the SDK ships inside the package, so "re-drag the
  // bookmarklet" is not a remedy — the store update is. Suppress rather than
  // nag after every server-side release (D32).
  if (config && config.channel === 'extension') return;
  if (!session || !session.currentSdkVersion) return;
  if (!isSdkOutdated(RUNNING_SDK_VERSION, session.currentSdkVersion)) return;
  const sidebar = document.getElementById('jiratack-sidebar');
  if (!sidebar || document.getElementById('jiratack-outdated')) return;

  const banner = document.createElement('div');
  banner.id = 'jiratack-outdated';
  banner.className = 'jiratack-outdated';
  banner.appendChild(document.createTextNode('This bookmarklet is out of date.'));

  const href = toSafeHttpUrl(buildRefreshUrl(session.installUrl, config.token));
  if (href) {
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Get the new bookmarklet';
    banner.appendChild(document.createTextNode(' '));
    banner.appendChild(link);
  } else {
    banner.appendChild(document.createTextNode(' Re-drag it from Jira.'));
  }

  sidebar.insertBefore(banner, sidebar.firstChild);
}

/**
 * Post-creation text-change preview (D35). The selection is gone, so the
 * passage is re-found from the stored pair: scoped to the pinned element first,
 * then document-wide only when unique. Never highlight the wrong occurrence.
 */
function handleTextChangeToggle(pin) {
  if (!current || !current.textPreview || !pin || !pin.textChange) return;
  const preview = current.textPreview;
  const showingThis = current.activeTextChangeKey === pin.key
    && preview.isVisible()
    && preview.isAttached();
  if (showingThis) {
    preview.hide();
    setPreviewPinHidden(pin.key, false);
    current.activeTextChangeKey = null;
    if (current.sidebarController && current.sidebarController.setTextChangeActive) {
      current.sidebarController.setTextChangeActive(null);
    }
    return;
  }

  preview.hide();
  if (current.activeTextChangeKey) {
    setPreviewPinHidden(current.activeTextChangeKey, false);
  }
  const storedAnchor = pin.textChange.anchor || null;
  const anchor = storedAnchor
    ? { ...storedAnchor, text: pin.textChange.original }
    : { text: pin.textChange.original, ancestorSelector: pin.selector || null };
  const mode = preview.show({
    text: pin.textChange.original,
    anchor,
    replacement: pin.textChange.suggested,
  });
  if (!mode) {
    current.activeTextChangeKey = null;
    if (current.sidebarController && current.sidebarController.setTextChangeActive) {
      current.sidebarController.setTextChangeActive(null);
    }
    showToast('Could not locate that text on the page.');
    return;
  }

  current.activeTextChangeKey = pin.key;
  setPreviewPinHidden(pin.key, true);
  if (current.sidebarController && current.sidebarController.setTextChangeActive) {
    current.sidebarController.setTextChangeActive(pin.key);
  }
}

/** Fetch and cache a set of packs' words; returns the cache. */
async function ensurePackWords(ids) {
  if (!current) return;
  const cache = current.qaPackWordCache || {};
  const versions = {};
  for (const pack of current.qaPackCatalogue || []) {
    if (pack && pack.id) versions[pack.id] = pack.version;
  }
  const wanted = Array.from(new Set(Array.isArray(ids) ? ids : []));
  await Promise.all(wanted.map(async (id) => {
    if (Array.isArray(cache[id])) return;
    try {
      const data = await getCachedWordPack(current.config, current.session, { id, version: versions[id] });
      cache[id] = data && Array.isArray(data.words) ? data.words : [];
    } catch (e) {
      cache[id] = [];
    }
  }));
  current.qaPackWordCache = cache;
  const words = [];
  wanted.forEach((id) => { words.push(...(cache[id] || [])); });
  current.qaPackWords = words;
  current.qaEffectivePackWords = words;
}

function effectiveLanguage() {
  return current && current.qaPageLanguage
    ? current.qaPageLanguage
    : resolveLanguage(current ? current.qaCanvasLanguage : 'auto', document.documentElement.lang);
}

/** The catalogue entry the server advertised, falling back to the build's list. */
function dictionaryEntryFor(code) {
  const list = current && current.qaDictionaries && Array.isArray(current.qaDictionaries.available)
    ? current.qaDictionaries.available
    : [];
  const found = list.find((entry) => entry && entry.id === code);
  return found || dictionaryCatalogueEntry(code);
}

/** Push the current language and glossary choices into the panel. */
function pushDictionaries() {
  if (!current || !current.qaLauncher) return;
  const bundled = selectableLanguages();
  const installed = Array.isArray(current.qaInstalledLanguages) ? current.qaInstalledLanguages : [];
  const installedOptions = installed
    .map((code) => dictionaryCatalogueEntry(code))
    .filter(Boolean)
    .map((entry) => ({ id: entry.id, name: entry.name }));
  const languages = bundled
    .map((item) => ({ id: item.id, name: item.name }))
    .concat(installedOptions);
  const selectedPacks = current.qaPageGlossaries || current.qaCanvasPacks || [];
  const packs = (current.qaPackCatalogue || []).map((pack) => ({ id: pack.id, name: pack.name }));
  const resolved = effectiveLanguage();
  const known = languageOf(resolved);
  const catalogueEntry = dictionaryEntryFor(resolved);
  const temporary = current.qaTempLanguages instanceof Set && current.qaTempLanguages.has(resolved);
  const permanently = installed.includes(resolved);
  const available = Boolean(known || temporary || permanently);
  current.qaResolvedLanguage = resolved;
  current.qaLauncher.setDictionaries({
    languages,
    packs,
    languageId: resolved,
    packIds: selectedPacks,
    manualLanguage: Boolean(current.qaPageLanguage),
    manualPacks: Array.isArray(current.qaPageGlossaries),
  });
  current.qaLauncher.setLanguage({
    id: resolved,
    name: known ? known.name : (catalogueEntry ? catalogueEntry.name : resolved),
    available,
    words: (current.qaDictionaryWords || {})[resolved] || null,
    detected: !current.qaPageLanguage && (!current.qaCanvasLanguage || current.qaCanvasLanguage === 'auto'),
    canDownload: !available && Boolean(catalogueEntry) && !permanently
      && Boolean(current.config && current.config.channel === 'extension'),
    downloadBytes: catalogueEntry ? catalogueEntry.affBytes + catalogueEntry.dicBytes : 0,
    downloadBusy: current.qaDownloadingLanguage === resolved,
  });
}

/**
 * Fetch one catalogue dictionary for this page and update the dock.
 *
 * Permanent installations fetch silently before a scan; a temporary one is
 * the explicit "Download" in the dock. Either way the pack lives in the
 * extension's session, not in installation state.
 */
async function loadDictionaryForPage(code) {
  const entry = dictionaryEntryFor(code);
  if (!current || !entry) return { ok: false, error: 'That dictionary is not available.' };
  if (!current.config || current.config.channel !== 'extension') {
    return { ok: false, error: 'Downloading a dictionary needs the JiraTack browser extension.' };
  }
  current.qaDownloadingLanguage = code;
  pushDictionaries();
  try {
    const result = await downloadDictionary(entry);
    if (!current) return result;
    if (!result || result.ok !== true) return result || { ok: false, error: 'The dictionary could not be downloaded.' };
    if (!(current.qaTempLanguages instanceof Set)) current.qaTempLanguages = new Set();
    current.qaTempLanguages.add(code);
    if (!(current.qaLoadedLanguages instanceof Set)) current.qaLoadedLanguages = new Set();
    current.qaLoadedLanguages.add(code);
    return result;
  } finally {
    if (current) {
      current.qaDownloadingLanguage = null;
      pushDictionaries();
    }
  }
}

/**
 * After a resume, say that a ticket landed moments ago.
 *
 * The usual cause of a duplicate is a save whose confirmation was lost when
 * the page changed: the reviewer sees nothing, assumes it failed, and files it
 * again. Naming the ticket is cheaper than guessing at deduplication.
 */
function announceResumedPin() {
  if (!current || !Array.isArray(current.pins) || current.pins.length === 0) return;
  const now = Date.now();
  const recent = current.pins
    .map((pin) => ({ pin, at: pin && pin.createdAt ? Date.parse(pin.createdAt) : NaN }))
    .filter((entry) => entry.pin && entry.pin.key && Number.isFinite(entry.at) && now - entry.at < 300000)
    .sort((left, right) => right.at - left.at)[0];
  if (!recent) return;
  showToast(`${recent.pin.key} was created just before the page changed.`);
  if (current.pinsController && current.pinsController.flash) current.pinsController.flash(recent.pin.key);
}

function renderPinsAndSidebar() {
  if (!current) return;
  syncLayout();
  // Tell the worker whenever the selected canvas changes. The enrolled config
  // never changes, so without this a launcher-mode review loses its canvas on
  // the next navigation.
  if (overlayChannel === 'extension' && current.canvasKey !== current.notifiedCanvas) {
    current.notifiedCanvas = current.canvasKey || null;
    notifyOverlayState(true);
  }
  if (current.config && current.config.resumed === true
    && !current.resumedAnnounced && !current.loading) {
    current.resumedAnnounced = true;
    announceResumedPin();
  }
  const { overlay, config, session } = current;
  const universal = Boolean(current.universal);
  const hasCanvas = Boolean(current.canvasKey);
  const guest = Boolean(session && session.scope === 'guest_create');
  const composing = Boolean(current.composing);

  // D51: both gates - the installation has the pack, and this browser opted in.
  // Guests never get it, whatever their sponsor's licence says.
  const qaGate = Boolean(
    !guest
    && session
    && session.qaAvailable === true
    && config.qaTools === true,
  );
  // One line per change, so a missing launcher is diagnosable instead of a guess.
  if (current.qaGate !== qaGate) {
    current.qaGate = qaGate;
    jlog(
      `[JiraTack] QA gate ${qaGate ? 'on' : 'off'}`
      + ` (available=${session ? session.qaAvailable : 'no-session'}`
      + `, preference=${config.qaTools}`
      + `, guest=${guest})`,
    );
  }
  // Why the dock is hidden, in the reviewer's words (D77). The two gates fail
  // differently and only one of them is theirs to fix.
  const qaHint = qaGate ? null : (() => {
    // D126: guests get the permanent Guest code field here instead of a dead
    // QA-tools hint.
    if (guest) return null;
    if (!session) return null;
    if (session.qaAvailable !== true) {
      return 'The QA pack is not enabled for this site — a Jira admin can turn it on in the JiraTack admin settings.';
    }
    if (config.qaTools !== true) {
      return 'QA tools are off for this browser — enable them in the extension options (Extensions → JiraTack → Details → Extension options).';
    }
    return null;
  })();
  if (current.qaLauncher) {
    current.qaLauncher.setEnabled(qaGate);
    current.qaLauncher.setAccount(session ? session.accountId || null : null);
    if (session) {
      const permitted = Array.isArray(session.permittedProjects) ? session.permittedProjects : [];
      const fallbackProject = computeDefaults().projectKey;
      current.qaLauncher.setProjects(permitted, fallbackProject, session.mintedAt || null);
    }
    if (current.qaOverrideUrl !== window.location.href) {
      current.qaOverrideUrl = window.location.href;
      current.qaPageLanguage = null;
      current.qaPageGlossaries = null;
    }
    if (current.qaLauncher) pushDictionaries();
  }

  // The spelling dictionary is site-wide (D52), so it is loaded once when the
  // gate opens rather than per canvas, and survives switching canvases.
  if (!qaGate) {
    current.qaDictionary = [];
    current.qaDictionaryLoaded = false;
  } else if (!current.qaDictionaryLoaded) {
    current.qaDictionaryLoaded = true;
    getCachedDictionary(config, session, {
        version: current.qaDictionaryVersion,
        canvasId: current.canvasKey || undefined,
      })
      .then((data) => {
        if (!current) return;
        current.qaDictionary = (data && data.words) || [];
        if (data && data.version) current.qaDictionaryVersion = data.version;
        current.qaCustomTermsEnabled = !data || data.enabled !== false;
        if (current.qaLauncher) {
          current.qaLauncher.setDictionary(current.qaDictionary, current.qaCustomTermsEnabled);
        }
      })
      .catch(() => {
        // The scans still run; only the dictionary is missing.
      });
  }

  // Dictionaries this installation can use (D94). Metadata only: a pack is
  // fetched when the page actually needs one.
  if (!qaGate) {
    current.qaDictionaries = null;
    current.qaDictionariesLoaded = false;
    current.qaInstalledLanguages = [];
    current.qaTempLanguages = new Set();
  } else if (!current.qaDictionariesLoaded) {
    current.qaDictionariesLoaded = true;
    current.qaDictionariesPromise = getQaDictionaries(config, session)
      .then((data) => {
        if (!current) return;
        current.qaDictionaries = data || null;
        current.qaInstalledLanguages = Array.isArray(data && data.installed) ? data.installed : [];
        pushDictionaries();
      })
      .catch(() => {
        // The bundled languages still work; the dock just cannot offer more.
      });
  }

  // Sector packs are enabled per canvas, so their words are loaded with the
  // canvas. The scan checks them before the dictionary.
  if (!qaGate) {
    current.qaPackWords = [];
    current.qaPacks = [];
    current.qaPacksKey = null;
    if (current.qaLauncher) current.qaLauncher.setPacks([]);
  } else if (current.canvasKey) {
    const packsKey = current.canvasKey;
    if (current.qaPacksKey !== packsKey) {
      current.qaPacksKey = packsKey;
      const canvasForPacks = current.canvasKey;
      getQaWordPacks(config, session, { op: 'list', canvasId: canvasForPacks })
        .then((list) => {
          if (!current || current.canvasKey !== canvasForPacks) return null;
          const catalogue = (list && list.packs) || [];
          current.qaPackCatalogue = catalogue;
          current.qaCanvasPacks = catalogue.filter((pack) => pack.enabled).map((pack) => pack.id);
          return ensurePackWords(current.qaCanvasPacks);
        })
        .then(() => {
          if (!current || current.canvasKey !== canvasForPacks) return;
          current.qaEffectivePackWords = current.qaPackWords.slice();
          pushDictionaries();
          console.log(`[JiraTack] QA glossaries: ${current.qaCanvasPacks.join(', ') || '(none)'} · ${current.qaEffectivePackWords.length} words`);
        })
        .catch(() => {
          // The scan still runs with the dictionary; glossaries are an improvement.
        });
    }
  }

  // Q17: the ignore list is shared per canvas, so load it once when the gate
  // opens on a canvas (and again if the canvas changes).
  if (!qaGate) {
    current.qaIgnore = [];
    current.qaIgnoreCanvas = null;
  } else if (current.canvasKey && current.qaIgnoreCanvas !== current.canvasKey) {
    current.qaIgnoreCanvas = current.canvasKey;
    const canvasForIgnore = current.canvasKey;
    getQaIgnore(config, session, canvasForIgnore)
      .then((data) => {
        if (!current || current.canvasKey !== canvasForIgnore) return;
        current.qaIgnore = (data && data.terms) || [];
        if (current.qaLauncher) current.qaLauncher.setIgnored(current.qaIgnore);
      })
      .catch(() => {
        // The tools still run; only the ignore list is missing.
      });
  }

  // The tickets this page has already been raised to, so the panel can link to
  // them and attach a re-added comparison after a reload. Loaded once per
  // canvas+page, not on every render.
  if (!qaGate) {
    current.qaTicketsKey = null;
    if (current.qaLauncher) current.qaLauncher.setTickets({ epic: null, tickets: [] });
  } else if (current.canvasKey) {
    const ticketsKey = `${current.canvasKey}|${window.location.href}`;
    if (current.qaTicketsKey !== ticketsKey) {
      current.qaTicketsKey = ticketsKey;
      const canvasForTickets = current.canvasKey;
      getQaTickets(config, session, { canvasId: canvasForTickets, pageUrl: window.location.href })
        .then((data) => {
          if (!current || current.canvasKey !== canvasForTickets) return;
          if (data && typeof data.language === 'string') current.qaCanvasLanguage = data.language;
          if (current.qaLauncher) current.qaLauncher.setTickets(data || { epic: null, tickets: [] });
          // The language line follows the canvas setting, which just arrived.
          renderPinsAndSidebar();
        })
        .catch(() => {
          // Links are a convenience; the panel still works without them.
        });
    }
  }

  if (current.pinModeController) {
    current.pinModeController.destroy();
    current.pinModeController = null;
  }
  if (current.pinsController) {
    current.pinsController.destroy();
    current.pinsController = null;
  }

  const pageUrl = getPageUrl();
  const canWrite = Boolean(session)
    && ['create', 'universal', 'guest_create'].includes(session.scope);
  // The canvas seed ticket is bookkeeping, not a pin: it has position 0,0 and
  // would otherwise draw a card and a marker at the document origin.
  const withSeedRemoved = (current.pins || []).filter((pin) => !isSeedPin(pin));

  // Status filter (D38, amended): the project rule is the DEFAULT, the reviewer
  // owns a per-canvas choice, and View All is a temporary peek at everything.
  const statusState = resolveStatusState(withSeedRemoved);
  // The API scans oldest-first; the sidebar reads newest-first (D45).
  const displayPins = sortPinsNewestFirst(
    withSeedRemoved.filter((pin) => !statusState.hidden.has(statusNameOf(pin))),
  );

  if (current.activeTextChangeKey) {
    const activeKey = current.activeTextChangeKey;
    const stillThere = displayPins.some((pin) => pin.key === activeKey && pin.textChange);
    if (!stillThere || !current.textPreview || !current.textPreview.isAttached()) {
      if (current.textPreview) current.textPreview.hide();
      setPreviewPinHidden(activeKey, false);
      current.activeTextChangeKey = null;
    }
  }

  current.pinsController = renderPins(overlay.pinsEl, displayPins, {
    pageUrl,
    // Pins are spatial: they only make sense on their own page, so the pin layer
    // always uses the page matcher even when the list is showing all canvases.
    matchMode: current.matchMode || 'smart',
    onSelect: (pin) => select(pin.key),
    onHover: handlePinHover,
    onMove: canWrite && !composing ? handlePinMove : undefined,
    // A pending confirmation blocks every drag, not just the same pin. While a
    // ticket is being written, pins are not draggable either.
    canStartDrag: canWrite
      ? () => !current || (!current.pendingMove && !current.composing && !current.capturePopover)
      : undefined,
  });
  // The push margin animates; re-read element rects once it settles so pins
  // stay on their targets when toggling layout modes.
  schedulePinReposition(320);
  if (current.activeTextChangeKey && current.textPreview && current.textPreview.isVisible()) {
    setPreviewPinHidden(current.activeTextChangeKey, true);
  }

  const canvasSelector = universal
    ? {
        canvases: current.canvases,
        selected: current.canvasName,
        onChange: handleCanvasSelect,
        onCreate: session && session.scope === 'view' ? undefined : handleCreateCanvas,
        onSwitch: () => {
          if (!current || current.composing) return;
          if (current.pendingSaves && current.pendingSaves.size > 0) {
            showToast('A ticket is still saving. One moment.');
            return;
          }
          cancelHydration();
          cancelPendingMoveIfAny();
          dismissTicketForm();
          current.launcherReturn = current.canvasKey
            ? { canvasKey: current.canvasKey, canvasName: current.canvasName }
            : null;
          current.canvasName = null;
          current.canvasKey = null;
          current.pins = [];
          window.__jiratackActiveCanvas = current.config.canvasId || 'universal';
          renderPinsAndSidebar();
        },
        canCancel: Boolean(current.launcherReturn),
        cancelTo: current.launcherReturn ? current.launcherReturn.canvasName : null,
        onCancel: handleCancelCanvasSwitch,
      }
    : null;

  const guestCanvases = guest && Array.isArray(current.canvasAccess)
    ? current.canvasAccess.filter((item) => item && item.key)
    : [];
  const guestSelector = guestCanvases.length > 0
    ? {
        canvases: guestCanvases,
        selected: current.canvasKey,
        onChange: handleGuestCanvasSelect,
      }
    : null;

  current.sidebarController = renderSidebar(overlay.sidebarEl, {
    canvasName: universal && !hasCanvas ? 'JiraTack Launcher' : current.canvasName,
    canvasKey: current.canvasKey,
    session,
    pins: displayPins,
    config,
    composing,
    composeListOpen: Boolean(current.composeListOpen),
    keepForm: Boolean(current.formController),
    activeTextChangeKey: current.activeTextChangeKey,
    onTextChangeToggle: handleTextChangeToggle,
    onToggleComposeList: () => {
      if (!current) return;
      current.composeListOpen = !current.composeListOpen;
      renderPinsAndSidebar();
    },
    onSelect: (pin) => select(pin.key, { centre: true }),
    onToast: showToast,
    onDone: handleDone,
    onEditStart: handleEditStart,
    onHover: handleCardHover,
    onBeforeNavigate: handleBeforeNavigate,
    layoutMode: current.layoutMode || 'push',
    onLayoutModeChange: handleLayoutModeChange,
    // D53: the ticket view carries the same QA/Tickets switch as the dock.
    qaAvailable: qaGate,
    qaHint,
    // Only the extension can open its own options page; the bookmarklet's
    // config has no such switch, so its hint is explanatory only.
    onOpenQaSettings: config.channel === 'extension'
      ? () => {
        try {
          window.postMessage({ source: 'jiratack', type: 'open-options' }, '*');
        } catch (e) {
          // No bridge; the hint is all we can offer.
        }
      }
      : undefined,
    qaCount: current.qaCount || 0,
    onShowQa: () => {
      if (current && current.qaLauncher) current.qaLauncher.setOpen(true);
    },
    canvasSelector,
    guestSelector,
    guestCode: guest ? {
      open: Boolean(current.guestCodeOpen),
      value: current.guestCodeDraft || '',
      busy: Boolean(current.guestCodeBusy),
      error: current.guestCodeError || '',
      status: current.guestCodeStatus || '',
      onInput: (value) => {
        if (!current) return;
        current.guestCodeDraft = value;
        if (current.guestCodeError) current.guestCodeError = '';
      },
      onToggle: (open) => {
        if (!current) return;
        current.guestCodeOpen = open;
        if (!open) {
          current.guestCodeError = '';
          current.guestCodeStatus = '';
        }
      },
      onError: (message) => {
        if (!current) return;
        current.guestCodeError = message;
        current.guestCodeStatus = '';
        current.guestCodeOpen = true;
      },
      onSubmit: (code) => {
        void handleGuestCodeSubmit(code);
      },
    } : null,
    emptyMessage: universal && !hasCanvas ? 'Select a canvas to start.' : undefined,
    loading: Boolean(current.loading),
    loadingLabel: current.loadingLabel || '',
    loadError: current.loadError || '',
    truncated: Boolean(current.truncated),
    pageUrl,
    filter: current.filter || 'all',
    matchMode: current.matchMode || 'smart',
    onFilterChange: handleFilterChange,
    onMatchModeChange: handleMatchModeChange,
    runningSdkVersion: RUNNING_SDK_VERSION,
    statusState,
    statusPanelOpen: Boolean(current.statusPanelOpen),
    onStatusFilterChange: handleStatusFilterChange,
    onStatusPanelToggle: handleStatusPanelToggle,
    onStatusToggle: handleStatusToggle,
    onStatusAll: handleStatusAll,
    onStatusNone: handleStatusNone,
    onStatusReset: handleStatusReset,
  });

  if (current.session && !current.outdatedWarned) {
    current.outdatedWarned = true;
    warnIfOutdated(current.config, current.session);
  }

  if (!current.loading && (!universal || hasCanvas) && !composing) {
    current.pinModeController = installPinMode({
      header: overlay.headerEl,
      session,
      onCapture: handleCapture,
      onHint: showToast,
    });
  }
}

function handleCancelCanvasSwitch() {
  if (!current || !current.universal) return;
  const target = current.launcherReturn;
  current.launcherReturn = null;
  if (target && target.canvasKey) {
    handleCanvasSelect(target.canvasKey);
  } else {
    renderPinsAndSidebar();
  }
}

/**
 * A bookmarklet cannot re-open itself after navigation. Before leaving a page
 * for a canvas root, tell the guest plainly that the sidebar closes and how to
 * bring it back (D127). Resolves true for "Open canvas", false for "Stay here".
 */
function confirmCanvasRedirect(chosen, defaultUrl) {
  return new Promise((resolve) => {
    const host = document.getElementById('jiratack-overlay') || document.body;
    if (!host) {
      resolve(true);
      return;
    }
    const name = chosen.canvasName || chosen.name || 'this canvas';
    const card = document.createElement('div');
    card.className = 'jiratack-canvas-open-prompt';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', `Open ${name}`);

    const title = document.createElement('div');
    title.className = 'jiratack-canvas-open-prompt-title';
    title.textContent = `Open ${name}?`;
    const message = document.createElement('div');
    message.className = 'jiratack-canvas-open-prompt-message';
    message.textContent = `This opens ${defaultUrl}. The JiraTack sidebar closes when the page changes; click the JiraTack bookmark on the new page to open it again.`;

    const actions = document.createElement('div');
    actions.className = 'jiratack-canvas-open-prompt-actions';
    const stayButton = document.createElement('button');
    stayButton.type = 'button';
    stayButton.className = 'jiratack-canvas-open-prompt-stay';
    stayButton.textContent = 'Stay here';
    const openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.className = 'jiratack-canvas-open-prompt-open';
    openButton.textContent = 'Open canvas';

    let settled = false;
    function finish(open) {
      if (settled) return;
      settled = true;
      card.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(open);
    }
    function onKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      }
    }
    stayButton.addEventListener('click', () => finish(false));
    openButton.addEventListener('click', () => finish(true));
    document.addEventListener('keydown', onKey, true);
    actions.appendChild(stayButton);
    actions.appendChild(openButton);
    card.appendChild(title);
    card.appendChild(message);
    card.appendChild(actions);
    host.appendChild(card);
    try {
      openButton.focus();
    } catch (e) {
      // Focus is an affordance; the buttons still work without it.
    }
  });
}

/**
 * Selecting a canvas opens the page it was created for (D43/D92). The stored
 * target wins; an older canvas falls back to its first recorded URL. When the
 * current page is already represented in the canvas, the pins render in place
 * so a selection never reloads. Resolves true when navigation was scheduled or
 * performed, false when a guest chose to stay on the current page.
 */
async function openCanvasDefaultPage(chosen, canvasKey, defaultUrl) {
  if (!current || !chosen) return false;
  const extension = Boolean(current.config && current.config.channel === 'extension');
  const guestBookmarklet = !extension && current.session && current.session.scope === 'guest_create';
  if (guestBookmarklet) {
    const proceed = await confirmCanvasRedirect(chosen, defaultUrl);
    if (!current || !proceed) return false;
  }
  current.launcherReturn = null;
  current.canvasName = chosen.canvasName || chosen.name || '';
  current.canvasKey = canvasKey;
  current.pins = [];
  current.loading = false;
  current.loadError = null;
  window.__jiratackActiveCanvas = canvasKey;

  // Persist the choice before leaving: the extension resumes the overlay on
  // this canvas, and the bookmarklet's next run reads the deep link.
  notifyOverlayState(true);
  saveNavState({ canvasKey, filter: current.filter || 'all', selectedKey: null });

  let target;
  try {
    target = new URL(defaultUrl);
    target.searchParams.set('jiratack_canvas', canvasKey);
  } catch (e) {
    return false;
  }

  const name = chosen.canvasName || chosen.name || 'this canvas';
  if (guestBookmarklet) {
    window.location.href = target.toString();
    return true;
  }
  const delay = extension ? CARRY_NOTICE_MS : CROSS_PAGE_NOTICE_MS;
  showPageNotice(
    extension
      ? `Opening ${name}. JiraTack will reopen there.`
      : `Opening ${name}. Re-open the JiraTack bookmark to continue.`,
    delay,
  );
  window.setTimeout(() => {
    window.location.href = target.toString();
  }, delay);
  return true;
}

async function handleCanvasSelect(canvasKey) {
  if (!current || !current.universal || current.composing) return;
  if (current.pendingSaves && current.pendingSaves.size > 0) {
    showToast('A ticket is still saving. One moment.');
    return;
  }

  cancelHydration();
  cancelPendingMoveIfAny();
  dismissTicketForm();

  if (!canvasKey) {
    current.canvasName = null;
    current.canvasKey = null;
    current.pins = [];
    current.loading = false;
    window.__jiratackActiveCanvas = current.config.canvasId || 'universal';
    renderPinsAndSidebar();
    return;
  }

  const chosen = (current.canvases || []).find((item) => item.canvasKey === canvasKey) || null;
  const defaultUrl = chosen ? canvasDefaultPageUrl(chosen) : null;
  // D126: a represented page of the canvas is a valid place to stay; any other
  // page opens the canvas root (stored target, else first recorded page).
  if (defaultUrl && chosen && !pageIsInCanvas(chosen, getPageUrl())) {
    openCanvasDefaultPage(chosen, canvasKey, defaultUrl);
    return;
  }

  current.launcherReturn = null;
  current.canvasName = chosen ? chosen.canvasName : null;
  current.canvasKey = canvasKey;
  current.loading = true;
  window.__jiratackActiveCanvas = canvasKey;
  renderPinsAndSidebar();

  try {
    const data = await getPins(current.config, current.session, canvasKey, getPageUrl(), true);
    if (!current) return;
    applyPinsData(data, current.canvasName || canvasKey);
  } catch (e) {
    if (current) current.pins = [];
    showToast((e && e.message) || 'Failed to load canvas.');
  }

  if (!current) return;
  current.loading = false;
  renderPinsAndSidebar();
}

async function handleGuestCanvasSelect(canvasKey) {
  if (!current || !canvasKey) return;
  if (!current.session || current.session.scope !== 'guest_create') return;
  if (current.composing) return;

  cancelHydration();
  cancelPendingMoveIfAny();
  dismissTicketForm();
  const access = current.canvasAccess || [];
  const chosen = access.find((item) => item.key === canvasKey) || null;
  if (!chosen) return;
  const defaultUrl = canvasDefaultPageUrl(chosen);
  if (defaultUrl && !pageIsInCanvas(chosen, getPageUrl())) {
    markGuestCanvasOpened(chosen.key);
    const opened = await openCanvasDefaultPage({ ...chosen, canvasName: chosen.name }, chosen.key, defaultUrl);
    if (!current) return;
    if (!opened) renderPinsAndSidebar();
    return;
  }
  markGuestCanvasOpened(chosen.key);
  current.canvasName = chosen.name;
  current.canvasKey = chosen.key;
  current.loading = true;
  current.loadError = null;
  window.__jiratackActiveCanvas = canvasKey;
  renderPinsAndSidebar();

  try {
    let data;
    try {
      data = await getPins(current.config, current.session, current.canvasKey, getPageUrl(), true);
    } catch (e) {
      if (e && (e.code === 'TOKEN_EXPIRED' || e.code === 'TOKEN_INVALID')) {
        const session = await exchangeSession(current.config, { force: true });
        if (!current) return;
        current.session = session;
        if (Array.isArray(session.canvasAccess)) {
          current.canvasAccess = session.canvasAccess;
        }
        data = await getPins(current.config, session, current.canvasKey, getPageUrl(), true);
      } else {
        throw e;
      }
    }

    if (!current) return;
    applyPinsData(data, current.canvasName || canvasKey);
  } catch (e) {
    if (current) {
      current.pins = [];
      current.loadError = (e && e.message) || 'Failed to load canvas.';
    }
  }

  if (!current) return;
  current.loading = false;
  renderPinsAndSidebar();
}

async function handleCreateCanvas() {
  if (!current || !current.universal) return;

  const entered = window.prompt('New canvas name');
  if (!entered || !entered.trim()) return;
  const canvasName = entered.trim();

  try {
    const created = await createCanvas(current.config, current.session, canvasName, getPageUrl());
    if (!current) return;
    const list = await listCanvasesForUser(current.config, current.session);
    if (!current) return;
    current.canvases = (list && list.canvases) || [];
    const createdKey = created && created.canvasKey;
    if (!createdKey) throw new Error('The canvas was created but its key was not returned.');
    await handleCanvasSelect(createdKey);
    showToast(`Canvas "${canvasName}" created`);
  } catch (e) {
    showToast((e && e.message) || 'Failed to create canvas.');
  }
}

function destroyCapturePopover() {
  if (current && current.capturePopover) {
    try {
      current.capturePopover.destroy();
    } catch (e) {
      // ignore
    }
    current.capturePopover = null;
  }
}

/**
 * Screenshot at the capture point, taken only after the composer is submitted.
 * The extension tries the fast visible-tab capture, then falls back to the
 * in-page raster if the tab capture is slow or refused. The bookmarklet has no
 * extension APIs, so it pays for html2canvas once, with the sidebar kept on
 * screen and omitted from the raster.
 */
async function captureThumbnailForTicket() {
  // In-page only: the preview runs inside the background save (D44), so there is
  // no one to hide a tab capture for and no scroll to interrupt. Rendering the
  // document from (0,0) needs neither.
  return captureCanvasThumbnail();
}

function captureWithinBudget(promise, ms = 9000) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = window.setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer));
}

// The skeleton is an animation, not a flash. Even an instant capture leaves it
// up long enough to read.
const MIN_INTERSTITIAL_MS = 450;

async function captureForTicket(clientX, clientY, options = {}) {
  const started = Date.now();
  // The tab capture hides the composer for the instant it needs a clean
  // bitmap, so the composer's busy line cannot be the visible wait. The
  // sidebar skeleton is masked out of the evidence and stays on screen.
  const interstitial = current && current.overlay && current.overlay.sidebarEl
    ? showCaptureInterstitial(current.overlay.sidebarEl, { onCancel: options.onCancel })
    : null;
  try {
    const pending = current && supportsTabScreenshot(current.config)
      ? captureScreenshot(clientX, clientY, { captureTab: captureVisibleTab })
      : captureScreenshot(clientX, clientY, { scale: 1 });
    const shot = await captureWithinBudget(pending);
    if (current) {
      if (shot) {
        current.lastScreenshotFailure = null;
      } else {
        current.lastScreenshotFailure = lastScreenshotFailure()
          || 'The page took too long to prepare a screenshot.';
        jlog(`[JiraTack] screenshot: no image after ${Date.now() - started}ms (${current.lastScreenshotFailure})`);
      }
    }
    return shot;
  } finally {
    if (interstitial) {
      const remaining = MIN_INTERSTITIAL_MS - (Date.now() - started);
      if (remaining > 0) {
        await new Promise((resolve) => window.setTimeout(resolve, remaining));
      }
      interstitial.destroy();
    }
  }
}

/**
 * Defaults from the most recent tickets on the canvas, newest first, using the
 * newest non-empty value for each field. The seed ticket is bookkeeping, not a
 * previous ticket.
 */
/**
 * Raise a QA finding as a ticket (D51).
 *
 * Findings are page- or URL-level, so there is no element to pin. The pin goes
 * at the centre of the current viewport and the finding itself carries the
 * detail; element-based tools will supply a real selector later.
 */
/**
 * Style guide scan (D51): the canvas guide when one is configured, otherwise the
 * page's own :root tokens.
 */
async function runStyleGuideCheck() {
  if (!current || !current.session || !current.canvasKey) {
    return { ok: false, error: 'Open a canvas first.' };
  }
  let guide = null;
  try {
    const result = await getStyleGuide(current.config, current.session, current.canvasKey);
    guide = result && result.ok ? result.data : null;
  } catch (e) {
    guide = null;
  }
  return collectStyleGuideIssues(guide);
}

/**
 * Page link check: collect the anchors here, probe them in the service worker.
 */
async function runPageLinkCheck() {
  const collected = collectPageLinks();
  if (!collected || collected.ok !== true) return collected;
  const result = await checkLinks(collected.links);
  if (!result || result.ok !== true) return result || { ok: false, error: 'No result' };
  return { ...result, scanned: collected.scanned };
}

function computeDefaults() {
  if (!current || !current.session) return {};
  const session = current.session;
  const pins = (current.pins || []).filter((pin) => !isSeedPin(pin));
  const sorted = pins.slice().sort((a, b) => {
    const aTime = a && a.createdAt ? Date.parse(a.createdAt) : 0;
    const bTime = b && b.createdAt ? Date.parse(b.createdAt) : 0;
    return bTime - aTime;
  });
  const pick = (fn) => {
    for (const pin of sorted) {
      const value = fn(pin);
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return null;
  };
  const permitted = Array.isArray(session.permittedProjects) ? session.permittedProjects : [];
  const canUse = (key) => typeof key === 'string' && key.length > 0
    && (session.permittedProjects === '*' || permitted.includes(key));
  // The canvas's home project wins (D62): a pin usually belongs with the
  // canvas's own tickets, not with whatever the last ticket used.
  const homeProject = current && typeof current.seedProject === 'string' && current.seedProject
    ? current.seedProject.toUpperCase()
    : null;
  const projectKey = (homeProject && canUse(homeProject) ? homeProject : null)
    || pick((pin) => pin.projectKey)
    || (permitted.length === 1 ? permitted[0] : null);
  const issueTypeId = pick((pin) => pin.issueTypeId);
  const priorityId = pick((pin) => pin.priorityId);
  const parentKey = pick((pin) => pin.parentKey);
  const previousAssignee = pick((pin) => (pin.assignee && pin.assignee.accountId ? pin.assignee : null));
  const sponsor = session.scope === 'guest_create' && session.issuer
    ? { accountId: session.issuer, displayName: session.issuerName || session.displayName || session.issuer }
    : null;
  const self = session.accountId
    ? { accountId: session.accountId, displayName: session.displayName || null }
    : null;
  return {
    projectKey,
    issueTypeId,
    priorityId,
    parentKey,
    assignee: previousAssignee || sponsor || self || null,
  };
}

let pendingSaveSeq = 0;

/**
 * Warm the form lookups while the reviewer is still typing in the capture
 * popover (D62). The sidebar form then opens onto a warm api.js cache instead
 * of paying three round trips after Add is pressed. Advisory only: a failed
 * prefetch just means the form loads live, as before.
 */
function prefetchFormLookups(projectKey) {
  if (!current || !current.config || !current.session) return;
  const key = String(projectKey || '').trim().toUpperCase();
  const { config, session } = current;
  const pending = [];
  if (key) {
    try {
      pending.push(getIssueTypes(config, session, key));
    } catch (e) {
      // advisory — the form loads live instead
    }
  }
  try {
    pending.push(getPriorities(config, session));
  } catch (e) {
    // advisory
  }
  try {
    pending.push(getAttachmentLimits(config, session));
  } catch (e) {
    // advisory
  }
  if (pending.length > 0) {
    Promise.allSettled(pending).catch(() => {});
  }
}

/**
 * Apply a getPins response to the current canvas (D62): name, pins,
 * truncation, home project and thumbnail flag travel together, so a canvas
 * switch never leaves the previous canvas's values behind. Warms the form
 * lookups, since a switch usually precedes a first pin drop.
 */
function applyPinsData(data, fallbackName) {
  if (!current) return;
  current.canvasName = (data && data.canvasName) || fallbackName;
  current.pins = (data && data.pins) || [];
  current.truncated = Boolean(data && data.truncated);
  current.seedProject = (data && typeof data.seedProject === 'string' && data.seedProject)
    ? data.seedProject
    : null;
  if (data && data.canvasHasThumbnail !== undefined) {
    current.canvasHasThumbnail = Boolean(data.canvasHasThumbnail);
  }
  prefetchFormLookups(current.seedProject);
}

function pendingSaves() {
  if (!current) return null;
  if (!(current.pendingSaves instanceof Map)) current.pendingSaves = new Map();
  return current.pendingSaves;
}

/**
 * The reviewer pressed Create: close the form now, show the pin as pending and
 * run the uploads and the Jira call in the background (D44). Returns the id the
 * form uses to report the outcome.
 */
function startBackgroundSave(draft) {
  if (!current) return null;
  pendingSaveSeq += 1;
  const saveId = `save-${Date.now()}-${pendingSaveSeq}`;
  const tempKey = `pending-${saveId}`;
  const displaySummary = draft.summary && draft.summary.startsWith('[JiraTack]')
    ? draft.summary
    : `[JiraTack] ${draft.summary || ''}`.trim();

  const defaults = current.formDefaults || computeDefaults();
  pendingSaves().set(saveId, { tempKey, draft, defaults });

  // The form's own marker goes; the pending card takes over from here.
  dismissTicketForm();
  current.pins = (current.pins || []).concat([{
    key: tempKey,
    summary: displaySummary,
    projectKey: draft.projectKey || null,
    issueTypeId: draft.issueTypeId || null,
    priorityId: draft.priorityId || null,
    parentKey: draft.parentKey || null,
    status: { name: '', category: '', colorName: '' },
    priority: null,
    assignee: draft.assigneeAccountId
      ? { accountId: draft.assigneeAccountId, displayName: null, avatarUrl: null }
      : null,
    reporter: null,
    pinPosition: draft.capture.pinPosition,
    selector: draft.capture.selector || null,
    textChange: draft.textChange || null,
    issueType: null,
    createdAt: new Date().toISOString(),
    url: getPageUrl(),
    pending: true,
  }]);
  renderPinsAndSidebar();
  if (current.pinsController && current.pinsController.flash) current.pinsController.flash(tempKey);
  return saveId;
}

function finishPendingSave(saveId) {
  const map = pendingSaves();
  const entry = map && saveId ? map.get(saveId) : null;
  if (map && saveId) map.delete(saveId);
  return entry;
}

function dropPendingPin(tempKey) {
  if (!current || !tempKey) return;
  current.pins = (current.pins || []).filter((pin) => pin.key !== tempKey);
}

// Client-side resubmit guard (revised data flow doc §3, Phase 4). The last
// completed submission per tab lives in sessionStorage; in-flight saves live
// in pendingSaves. Either match refuses the form before a chunk uploads.
// The server dedupe stays the backstop for cross-tab repeats.
const LAST_SUBMIT_KEY = 'jiratack:last-submit';

function readLastSubmit() {
  try {
    const raw = window.sessionStorage.getItem(LAST_SUBMIT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.sig !== 'string' || typeof parsed.key !== 'string') return null;
    if (!Number.isFinite(parsed.at) || Date.now() - parsed.at > 30 * 60 * 1000) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

function rememberSubmit(sig, key) {
  if (!sig || !key) return;
  try {
    window.sessionStorage.setItem(LAST_SUBMIT_KEY, JSON.stringify({ sig, key, at: Date.now() }));
  } catch (e) {
    // ignore — the guard is best-effort, the server dedupe remains
  }
}

function findRecentSubmit(sig) {
  if (!sig) return null;
  try {
    const map = current && current.pendingSaves;
    if (map instanceof Map) {
      for (const entry of map.values()) {
        if (entry && entry.draft && entry.draft.submitSig === sig) return { pending: true };
      }
    }
  } catch (e) {
    // ignore
  }
  const last = readLastSubmit();
  if (last && last.sig === sig) return { key: last.key };
  return null;
}

/**
 * Evidence for a duplicate refusal (D71). The guard compares one stored
 * signature, so when it fires the reviewer is told "already filed" with no
 * way to see why. Both sides go to the log: the fields that make up a
 * signature, when the stored one was written, and the raw strings.
 */
function logDuplicateCheck(sig, fields, hit) {
  try {
    const parts = Object.keys(fields || {}).map((k) => `${k}=${JSON.stringify(fields[k])}`);
    jlog(`[JiraTack] submit: identity ${parts.join(' ')}`);
    if (!hit) {
      jlog('[JiraTack] submit: no stored duplicate');
      return;
    }
    const last = readLastSubmit();
    const at = last && last.at ? new Date(last.at).toISOString() : 'unknown';
    jlog(`[JiraTack] submit: duplicate refused against ${hit.key}, stored ${at}`);
    if (last) {
      jlog(`[JiraTack] submit: stored sig ${last.sig}`);
      jlog(`[JiraTack] submit: new sig    ${sig}`);
    }
  } catch (e) {
    // The log must never affect the submit.
  }
}

/**
 * A failed response does not prove the ticket was not created: the create may
 * have succeeded and the reply been lost. Look before reopening the form, so a
 * retry cannot produce a duplicate.
 */
async function findJustCreatedPin(draft) {
  if (!current || !current.session) return null;
  const wanted = draft.summary && draft.summary.startsWith('[JiraTack]')
    ? draft.summary
    : `[JiraTack] ${draft.summary || ''}`.trim();
  try {
    const data = await getPins(current.config, current.session, current.canvasKey, getPageUrl(), true);
    const now = Date.now();
    return (data.pins || []).find((pin) => {
      if (pin.summary !== wanted) return false;
      const created = pin.createdAt ? Date.parse(pin.createdAt) : NaN;
      return Number.isFinite(created) ? (now - created) < 120000 : true;
    }) || null;
  } catch (e) {
    return null;
  }
}

function reopenTicketFormAfterFailure(error, draft, defaults) {
  if (!current) return;
  clearPendingPin();
  current.pendingPin = createPendingPin(current.overlay.overlayEl, draft.capture);
  openTicketForm({
    capture: draft.capture,
    screenshotDataUrl: draft.screenshotDataUrl,
    initialSummary: draft.summary,
    initialDescription: draft.descriptionText,
    textChange: draft.textChange,
    textSelection: draft.textSelection,
    defaults: defaults || computeDefaults(),
    initialFiles: draft.files || [],
    initialVideoBlob: draft.videoBlob || null,
    initialVideoDataUrl: draft.videoDataUrl || null,
    initialError: (error && error.message) || 'Could not save the ticket.',
  });
  showToast('Could not save the ticket — it is still here.');
}

function openTicketForm(options) {
  if (!current) return;
  const { config, session, overlay } = current;
  const { capture, screenshotDataUrl, initialSummary, initialDescription, textChange, textSelection, defaults } = options;
  current.composing = true;
  current.formDefaults = defaults;
  current.composeListOpen = false;
  if (current.textSuggest) current.textSuggest.hide();
  renderPinsAndSidebar();
  current.formController = renderTicketForm(overlay.formEl, {
    config: { ...config, canvasId: current.canvasKey },
    session,
    capture,
    textSelection,
    textChange,
    textPreview: current.textPreview,
    onPreviewChange: (on) => setPendingPinHidden(on),
    capturePopoverHost: overlay.capturePopoverHostEl,
    initialSummary,
    initialDescription,
    initialFiles: options.initialFiles,
    initialVideoBlob: options.initialVideoBlob,
    initialVideoDataUrl: options.initialVideoDataUrl,
    initialError: options.initialError,
    screenshotDataUrl,
    screenshotFailed: !screenshotDataUrl,
    screenshotFailure: options.screenshotFailure
      || (current && current.lastScreenshotFailure)
      || null,
    needsCanvasThumbnail: Boolean(current && !current.canvasHasThumbnail),
    captureCanvasThumbnail: captureThumbnailForTicket,
    defaultProject: defaults.projectKey,
    defaultAssignee: defaults.assignee,
    defaultIssueTypeId: defaults.issueTypeId,
    defaultPriorityId: defaults.priorityId,
    defaultParentKey: defaults.parentKey,
    onCancel: () => {
      dismissTicketForm();
    },
    onStartSave: (draft) => startBackgroundSave(draft),
    findRecentSubmit,
    logDuplicateCheck,
    onSaveFailed: async ({ saveId, error, draft }) => {
      if (!current) return;
      const entry = finishPendingSave(saveId);
      const recovered = await findJustCreatedPin(draft);
      if (recovered) {
        // It did land; the reply was lost. Show it instead of re-creating it.
        current.pins = (current.pins || []).filter((pin) => pin.key !== (entry && entry.tempKey)).concat([recovered]);
        renderPinsAndSidebar();
        scheduleHydration(recovered.key);
        if (current.pinsController && current.pinsController.flash) current.pinsController.flash(recovered.key);
        showToast(`Created ${recovered.key}`);
        return;
      }
      if (entry) dropPendingPin(entry.tempKey);
      renderPinsAndSidebar();
      reopenTicketFormAfterFailure(error, draft, entry && entry.defaults);
    },
    onCreated: ({ saveId, result, capture: createdCapture, summary, projectKey, issueTypeId, priorityId, textChange: createdTextChange, assignee, parentKey }) => {
      if (!current) return;
      const entry = finishPendingSave(saveId);
      if (entry && entry.draft && entry.draft.submitSig && result && result.key) {
        rememberSubmit(entry.draft.submitSig, result.key);
      }
      dropPendingPin(entry && entry.tempKey);
      const displaySummary = summary && summary.startsWith('[JiraTack]')
        ? summary
        : `[JiraTack] ${summary || ''}`.trim();
      // A deduplicated create returns the ticket that already exists; do not
      // add a second pin for the same key either.
      current.pins = current.pins
        .filter((pin) => !pin || pin.key !== result.key)
        .concat([
        {
          key: result.key,
          summary: displaySummary,
          projectKey: projectKey || null,
          issueTypeId: issueTypeId || null,
          priorityId: priorityId || null,
          parentKey: parentKey || null,
          status: { name: '', category: '', colorName: '' },
          priority: null,
          assignee: assignee || null,
          reporter: null,
          pinPosition: createdCapture.pinPosition,
          selector: createdCapture.selector || null,
          textChange: createdTextChange || null,
          issueType: null,
          createdAt: new Date().toISOString(),
          url: getPageUrl(),
        },
        ]);
      renderPinsAndSidebar();
      broadcastPinsChanged();
      scheduleHydration(result.key);
      if (current.pinsController && current.pinsController.flash) {
        current.pinsController.flash(result.key);
      }
      if (result.deduplicated === true) {
        showToast(`Already on ${result.key} — no second ticket was filed.`);
      } else if (result.warning === 'metadata-not-stored') {
        const lostShot = Array.isArray(result.warnings) && result.warnings.includes('screenshot-not-attached');
        showToast(`${result.key} was created but its pin could not be saved. Recreate it or contact an admin.${lostShot ? ' Its screenshot was lost too.' : ''}`);
      } else if (result.warning === 'screenshot-not-attached'
        || (Array.isArray(result.warnings) && result.warnings.includes('screenshot-not-attached'))) {
        showToast(`${result.key} was created but its screenshot was lost. The capture log is in the sidebar tooltip.`);
      } else {
        showToast(`Created ${result.key}`);
      }
    },
  });
}

async function handleCapture(capture) {
  if (!current || !current.canvasKey) return;
  if (current.composing) return;
  if (current.textSuggest) current.textSuggest.hide();
  if (current.textPreview) {
    current.textPreview.hide();
    current.activeTextChangeKey = null;
  }
  destroyCapturePopover();
  cancelPendingMoveIfAny();
  const { overlay } = current;

  clearPendingPin();
  current.pendingPin = createPendingPin(overlay.overlayEl, capture);

  const defaults = computeDefaults();
  const canvasAtStart = current.canvasKey;
  let screenshotDataUrl = null;

  current.capturePopover = openPinPopover({
    host: overlay.capturePopoverHostEl,
    anchor: {
      left: capture.clientX,
      top: capture.clientY,
      right: capture.clientX,
      bottom: capture.clientY,
    },    onAdd: async ({ summary, description }) => {
      // The popover stays up as the interstitial while the capture runs
      // (D61): take it out of the slot so teardown cannot double-close it,
      // then close it once the bitmap lands. No delayed toast — the card
      // itself is the notice from the first millisecond.
      const pop = current ? current.capturePopover : null;
      if (current) current.capturePopover = null;
      else return;
      let captured = null;
      try {
        captured = await captureForTicket(capture.clientX, capture.clientY, {
          onCancel: () => {
            if (pop) {
              try { pop.destroy(); } catch (e) { /* already gone */ }
            }
            clearPendingPin();
          },
        });
      } catch (e) {
        jlog(`[JiraTack] screenshot: capture threw (${e && e.message ? e.message : String(e)})`);
        captured = null;
      }
      const cancelled = !current || current.canvasKey !== canvasAtStart
        || (pop && typeof pop.isClosed === 'function' && pop.isClosed());
      if (pop) {
        try { pop.destroy(); } catch (e) { /* already gone */ }
      }
      if (cancelled) return;
      screenshotDataUrl = captured;
      openTicketForm({
        capture,
        screenshotDataUrl,
        initialSummary: summary,
        initialDescription: description,
        textChange: null,
        textSelection: null,
        defaults,
      });
    },
    onCancel: () => {
      current.capturePopover = null;
      if (current) clearPendingPin();
    },
  });
  // Warm the issue-type/priority/limits lookups while the reviewer types, so
  // the sidebar form opens populated (D62).
  prefetchFormLookups(defaults.projectKey);
}

async function handleTextSuggest(suggestion) {
  if (!current || !current.canvasKey || current.composing || !suggestion) return;
  if (current.pinModeController) current.pinModeController.deactivate();
  if (current.textSuggest) current.textSuggest.hide();
  if (current.textPreview) {
    current.textPreview.hide();
    current.activeTextChangeKey = null;
  }
  destroyCapturePopover();
  cancelPendingMoveIfAny();

  const { overlay } = current;
  const result = computePinPosition(suggestion.target, suggestion.clientX, suggestion.clientY);
  const capture = {
    ...result,
    consoleSnapshot: getBufferSnapshot(),
    elementTag: suggestion.target.tagName.toLowerCase(),
    clientX: suggestion.clientX,
    clientY: suggestion.clientY,
  };

  clearPendingPin();
  current.pendingPin = createPendingPin(overlay.overlayEl, capture);
  const defaults = computeDefaults();
  const textSelection = {
    text: suggestion.text,
    range: suggestion.range,
    anchor: buildAnchor(suggestion.range, suggestion.text),
  };
  const initialSummary = `Text change: ${suggestion.text.slice(0, 60)}`;
  const canvasAtStart = current.canvasKey;
  let screenshotDataUrl = null;

  current.capturePopover = openTextPopover({
    host: overlay.capturePopoverHostEl,
    anchor: suggestion.anchorRect,
    selection: textSelection,
    initialReplacement: '',
    preview: current.textPreview,
    onPreviewChange: (on) => setPendingPinHidden(on),
    submitLabel: 'Add to ticket',
    onAdd: async ({ replacement }) => {
      if (!current) return;
      // Same interstitial contract as the pin popover (D61).
      const pop = current ? current.capturePopover : null;
      if (current) current.capturePopover = null;
      else return;
      let captured = null;
      try {
        captured = await captureForTicket(suggestion.clientX, suggestion.clientY, {
          onCancel: () => {
            if (pop) {
              try { pop.destroy(); } catch (e) { /* already gone */ }
            }
            clearPendingPin();
          },
        });
      } catch (e) {
        jlog(`[JiraTack] screenshot: capture threw (${e && e.message ? e.message : String(e)})`);
        captured = null;
      }
      const cancelled = !current || current.canvasKey !== canvasAtStart
        || (pop && typeof pop.isClosed === 'function' && pop.isClosed());
      if (pop) {
        try { pop.destroy(); } catch (e) { /* already gone */ }
      }
      if (cancelled) return;
      screenshotDataUrl = captured;
      openTicketForm({
        capture,
        screenshotDataUrl,
        initialSummary,
        initialDescription: '',
        textChange: { original: suggestion.text, suggested: replacement },
        textSelection,
        defaults,
      });
    },
    onCancel: () => {
      current.capturePopover = null;
      if (current) clearPendingPin();
    },
  });
  prefetchFormLookups(defaults.projectKey);
}

/**
 * A pin was dropped (SPEC §10.3, D33). Nothing is written yet: the pin renders
 * at the drop point, the screenshot is captured and held in memory, and a bar
 * beside the pin asks for confirmation. Confirm commits; Cancel, Escape or
 * closing the overlay restores the previous selector and position and sends
 * nothing. There is no timer and no auto-commit.
 */
function revertPendingMove(pending) {
  if (!current) return;
  const target = (current.pins || []).find((candidate) => candidate.key === pending.key);
  if (target) {
    target.selector = pending.previous.selector;
    target.pinPosition = pending.previous.pinPosition;
  }
  if (current.pinsController) {
    current.pinsController.setPlacement(pending.key, pending.previous);
  }
}

function clearPendingMove(pending) {
  if (current && current.pendingMove === pending) current.pendingMove = null;
  if (pending && pending.controller) {
    pending.controller.destroy();
    pending.controller = null;
  }
}

function cancelPendingMove(pending) {
  if (!current || current.pendingMove !== pending || pending.busy) return;
  revertPendingMove(pending);
  clearPendingMove(pending);
}

function cancelPendingMoveIfAny() {
  if (current && current.pendingMove) cancelPendingMove(current.pendingMove);
}

function handlePinMove(move) {
  if (!current || !current.session || !move || !move.pin) return;
  if (current.composing) return;
  // One move at a time. The drag controller is also gated, so this is a second
  // line of defence rather than the primary control.
  if (current.pendingMove) return;

  // A drag and a composer cannot own the page at the same time.
  destroyCapturePopover();
  if (current.textSuggest) current.textSuggest.hide();
  if (current.textPreview) {
    current.textPreview.hide();
    current.activeTextChangeKey = null;
  }

  const { pin } = move;
  if (!pin.key) return;

  const previous = {
    selector: typeof pin.selector === 'string' && pin.selector.length > 0 ? pin.selector : null,
    pinPosition: pin.pinPosition,
  };
  if (previous.selector === move.selector && previous.pinPosition === move.pinPosition) return;

  const pending = {
    key: pin.key,
    previous,
    next: {
      selector: move.selector,
      pinPosition: move.pinPosition,
      captureContext: move.captureContext || null,
      clientX: move.clientX,
      clientY: move.clientY,
      movedPixels: Math.round(move.movedPixels),
    },
    // Identity of the overlay this move belongs to. A confirmed commit is
    // allowed to finish after the overlay closes; an unconfirmed one never
    // leaves the page.
    overlay: current.overlay,    capture: null,
    controller: null,
    busy: false,
  };
  current.pendingMove = pending;

  pin.selector = pending.next.selector;
  pin.pinPosition = pending.next.pinPosition;
  if (current.pinsController) current.pinsController.setPlacement(pin.key, pending.next);

  pending.capture = captureScreenshot(pending.next.clientX, pending.next.clientY,
    current && supportsTabScreenshot(current.config)
      // Tab captures never touch the DOM, so they work where the page's
      // Trusted Types policy kills the in-page rasterizer (Google world).
      ? { png: true, captureTab: captureVisibleTab }
      : { png: true })
    .catch((e) => {
      console.error(`${LOG_PREFIX} Move screenshot capture failed:`, e);
      return null;
    });

  // Show the bar only once the capture has finished. The capture hides the
  // whole overlay, so a bar created before it would be invisible for that
  // window while still occupying its position — an immediate click would land
  // on the page underneath. The pin itself moves straight away, so there is
  // still instant feedback.
  pending.capture
    .then((dataUrl) => {
      if (!current || current.pendingMove !== pending) return;
      pending.dataUrl = dataUrl;
      pending.controller = createMoveConfirm({
        host: current.overlay.overlayEl,
        key: pending.key,
        reservedRight: SIDEBAR_WIDTH_PX,
        onConfirm: () => confirmPendingMove(pending),
        onCancel: () => cancelPendingMove(pending),
      });
    })
    .catch((e) => {
      console.error(`${LOG_PREFIX} Move confirmation failed:`, e);
      cancelPendingMove(pending);
    });
}

async function confirmPendingMove(pending) {
  if (!current || current.pendingMove !== pending || pending.busy) return;
  const { config, session } = current;
  pending.busy = true;
  if (pending.controller) pending.controller.setBusy(true);

  try {
    const dataUrl = await pending.capture;
    if (!current || current.overlay !== pending.overlay) return;

    let screenshotUploadId = null;
    if (dataUrl) {
      try {
        screenshotUploadId = await uploadAttachment(config, session, {
          dataUrl,
          filename: screenshotFilename(pending.key, Date.now()),
          mimeType: 'image/png',
        });
      } catch (e) {
        console.error(`${LOG_PREFIX} Move screenshot upload failed:`, e);
      }
    } else {
      console.error(`${LOG_PREFIX} Move screenshot capture failed`);
    }

    const result = await updatePinPosition(config, session, {
      issueKey: pending.key,
      pinPosition: pending.next.pinPosition,
      selector: pending.next.selector,
      captureContext: pending.next.captureContext,
      movedPixels: pending.next.movedPixels,
      screenshotUploadId,
    });

    if (!current || current.overlay !== pending.overlay) return;
    if (current.pendingMove === pending) {
      clearPendingMove(pending);
      if (result && Array.isArray(result.warnings) && result.warnings.includes('screenshot-not-attached')) {
        showToast(`${pending.key} moved, but the screenshot could not be attached.`);
      }
      broadcastPinsChanged();
    }
  } catch (e) {
    console.error(`${LOG_PREFIX} Pin move failed:`, e);
    if (current && current.overlay === pending.overlay) {
      revertPendingMove(pending);
      if (current.pendingMove === pending) clearPendingMove(pending);
      showToast((e && e.message) || 'Could not move this pin.');
    }
  } finally {
    pending.busy = false;
  }
}

// Refresh triggers (revised data flow doc §3): no timer. Forge has no server
// push, so liveness is event-driven — pins refresh when the tab becomes
// visible, when the window regains focus, and when another tab reports a
// write. Local writes already update current.pins optimistically; the channel
// covers every other tab. Coalesced so focus storms cannot fan out.
const REFRESH_COALESCE_MS = 30000;
const PINS_CHANNEL = 'jiratack-pins-v1';
// One id per page load. The posting tab always skips its own message: it
// updated optimistically, and a self-refresh re-creates pin elements under
// a live drag lifecycle.
const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let refreshListeners = null;

function broadcastPinsChanged() {
  try {
    if (!current || !current.canvasKey) return;
    if (typeof window.BroadcastChannel !== 'function') return;
    const channel = new window.BroadcastChannel(PINS_CHANNEL);
    channel.postMessage({
      type: 'pins-changed',
      tab: TAB_ID,
      canvasKey: current.canvasKey,
      canvasId: current.config && current.config.canvasId,
      url: getPageUrl(),
      at: Date.now(),
    });
    channel.close();
  } catch (e) {
    // ignore — this tab already updated itself optimistically
  }
}

function pinSignature(pins) {
  return (pins || [])
    .map((pin) => `${pin.key}:${pin.summary || ''}:${(pin.status && pin.status.name) || ''}`)
    .join('|');
}

async function refreshPins(force) {
  if (!current || !current.session || !current.canvasKey || current.loading || current.polling) return;
  if (document.hidden && !force) return;
  if (!force && current.lastRefreshAt && Date.now() - current.lastRefreshAt < REFRESH_COALESCE_MS) return;
  current.polling = true;
  try {
    const data = await getPins(current.config, current.session, current.canvasKey, getPageUrl(), true);
    if (!current) return;
    current.lastRefreshAt = Date.now();
    const wasTruncated = current.truncated === true;
    current.truncated = Boolean(data && data.truncated);
    // Home project and thumbnail flag travel with every response, even on the
    // no-change fast path below, so a switch can never leave stale values (D62).
    if (data && data.canvasHasThumbnail !== undefined) {
      current.canvasHasThumbnail = Boolean(data.canvasHasThumbnail);
    }
    current.seedProject = (data && typeof data.seedProject === 'string' && data.seedProject)
      ? data.seedProject
      : null;
    const next = (data && data.pins) || [];
    // Pending saves exist only locally: the server cannot return them yet.
    const pending = (current.pins || []).filter((pin) => pin.pending);
    const samePins = pinSignature(next) === pinSignature((current.pins || []).filter((pin) => !pin.pending));
    // A flag-only change still repaints: the truncated notice lives in the
    // sidebar, and the early return below would otherwise swallow it.
    if (samePins && wasTruncated === current.truncated) {
      current.pins = next.concat(pending);
      return;
    }
    current.pins = next.concat(pending);
    // A refresh must not undo a move the reviewer is still confirming.
    if (current.pendingMove) {
      const pendingPin = next.find((pin) => pin.key === current.pendingMove.key);
      if (pendingPin) {
        pendingPin.selector = current.pendingMove.next.selector;
        pendingPin.pinPosition = current.pendingMove.next.pinPosition;
      }
    }
    renderPinsAndSidebar();
  } catch (e) {
    // best effort — a failed refresh must never disturb an open overlay
  } finally {
    if (current) current.polling = false;
  }
}

function setupRefreshTriggers() {
  teardownRefreshTriggers();
  const onVisible = () => {
    if (!document.hidden) refreshPins(false);
  };
  const onFocus = () => {
    refreshPins(false);
  };
  const onMessage = (event) => {
    try {
      const data = event && event.data;
      if (!data || data.type !== 'pins-changed') return;
      if (!current) return;
      if (data.tab === TAB_ID) return;
      // Identity is the key on both sides; a label is never matched.
      if (!current.canvasKey || data.canvasId !== current.canvasKey) return;
      refreshPins(true);
    } catch (e) {
      // ignore
    }
  };
  let channel = null;
  try {
    if (typeof window.BroadcastChannel === 'function') {
      channel = new window.BroadcastChannel(PINS_CHANNEL);
      channel.onmessage = onMessage;
    }
  } catch (e) {
    channel = null;
  }
  try {
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
  } catch (e) {
    // ignore — refresh still happens on open and after local writes
  }
  refreshListeners = { onVisible, onFocus, channel };
}

function teardownRefreshTriggers() {
  if (!refreshListeners) return;
  try {
    document.removeEventListener('visibilitychange', refreshListeners.onVisible);
  } catch (e) {
    // ignore
  }
  try {
    window.removeEventListener('focus', refreshListeners.onFocus);
  } catch (e) {
    // ignore
  }
  try {
    if (refreshListeners.channel) refreshListeners.channel.close();
  } catch (e) {
    // ignore
  }
  refreshListeners = null;
}

function teardown(clearStoredSession) {
  teardownRefreshTriggers();
  if (current && current.pinRepositionTimer) {
    window.clearTimeout(current.pinRepositionTimer);
    current.pinRepositionTimer = null;
  }
  teardownLayout();
  cancelHydration();
  clearPendingPin();
  if (current && current.textSuggest) {
    try {
      current.textSuggest.destroy();
    } catch (e) {
      // ignore
    }
    current.textSuggest = null;
  }
  if (current && current.capturePopover) {
    try {
      current.capturePopover.destroy();
    } catch (e) {
      // ignore
    }
    current.capturePopover = null;
  }
  if (current && current.textPreview) {
    try {
      current.textPreview.hide();
    } catch (e) {
      // ignore
    }
    current.textPreview = null;
  }
  // An unconfirmed move is discarded, never committed: closing the overlay is
  // the "oops" exit. A confirmed move already in flight continues.
  if (current && current.pendingMove) {
    try {
      if (current.pendingMove.controller) current.pendingMove.controller.destroy();
    } catch (e) {
      // ignore
    }
    current.pendingMove = null;
  }
  if (current) {
    try {
      if (current.pinModeController) current.pinModeController.destroy();
    } catch (e) {
      // ignore
    }
    try {
      if (current.pinsController) current.pinsController.destroy();
    } catch (e) {
      // ignore
    }
    try {
      if (current.sidebarController) current.sidebarController.destroy();
    } catch (e) {
      // ignore
    }
    try {
      if (current.formController) current.formController.destroy();
    } catch (e) {
      // ignore
    }
    try {
      if (current.qaLauncher) current.qaLauncher.destroy();
    } catch (e) {
      // ignore
    }
    current.formController = null;
    current.qaLauncher = null;
  }

  if (clearStoredSession) {
    clearSession(current && current.config ? current.config.canvasId : undefined);
  }

  removeOverlay();

  const style = document.getElementById('jiratack-styles');
  if (style) style.remove();

  // The QA dock toggles `jiratack-qa-docked` on <html> and <body>, and the
  // cleanup selector below matches [class^="jiratack-"]. Removing the document
  // roots erased the whole page, leaving a blank browser screen that
  // re-injection could not recover. Strip our classes from the roots and
  // never remove them.
  [document.documentElement, document.body].forEach((node) => {
    if (!node) return;
    Array.from(node.classList).forEach((name) => {
      if (name.indexOf('jiratack-') === 0) node.classList.remove(name);
    });
  });
  document
    .querySelectorAll('[id^="jiratack-"], [class^="jiratack-"], [class*=" jiratack-"]')
    .forEach((node) => {
      if (node === document.documentElement || node === document.body) return;
      node.remove();
    });

  restoreConsoleProxy();
  clearConsoleBuffer();

  overlayChannel = null;
  current = null;
  window.__jiratackActiveCanvas = null;
}

/**
 * Session failures that a reviewer can fix themselves (D43). A token that has
 * expired or been replaced reads as "invalid token" from the API, which is
 * useless advice; name the recovery instead.
 */
function friendlyAuthError(error) {
  const code = error && error.code;
  const message = (error && error.message) || 'Failed to load JiraTack.';
  if (code === 'TOKEN_EXPIRED' || code === 'TOKEN_INVALID' || code === 'TOKEN_REVOKED') {
    return 'Your JiraTack session has expired. Open a fresh JiraTack link, or click the JiraTack toolbar button on a page where the bookmarklet is running, to reconnect.';
  }
  if (code === 'BAD_EXCHANGE_RESPONSE') return message;
  return message;
}

// The extension re-injects the overlay after a navigation when it knows this
// tab had one open. That is a statement of intent, not a farewell: setting it
// on `pagehide` raced the document teardown, and a one-shot flag was consumed
// by a redirect. It is set while the overlay is up and cleared when the
// reviewer closes it.
let overlayChannel = null;

function notifyOverlayState(open) {
  if (overlayChannel !== 'extension') return;
  try {
    // In launcher mode the canvas is a *choice*, not part of the enrolled
    // config. Send it too: otherwise a resumed overlay is universal again and
    // asks the reviewer to select a canvas they had already selected.
    const selectedCanvas = open && current && current.universal
      ? (current.canvasKey
        || (current.loading && current.config && current.config.resumeCanvasId
          ? current.config.resumeCanvasId
          : null))
      : null;
    const selectedCanvasName = selectedCanvas && current ? (current.canvasName || null) : null;
    // This is the one page-world post that carries a credential: `config`
    // includes the enrolment token. Address it to this document's origin so a
    // message queued against this document cannot be delivered to another one
    // after a navigation (D112).
    postToSelf({
      source: 'jiratack',
      type: 'overlay-state',
      open: Boolean(open),
      // Set by init before this is first called; the worker uses it to bring
      // back the same canvas rather than the enrolment's default.
      config: open ? window.__jiratackConfig || null : null,
      selectedCanvas,
      selectedCanvasName,
    });
  } catch (e) {
    // No bridge (the bookmarklet path); nothing to remember.
  }
}

function close() {
  notifyOverlayState(false);
  teardown(true);
  console.log(`${LOG_PREFIX} Close called`);
}

async function init(config) {
  installConsoleProxy();

  if (!config || !config.apiUrl || !config.token) {
    removeBootstrapLoading();
    console.error(`${LOG_PREFIX} Init called with invalid config`);
    return;
  }

  // Recorder override (D69): `?jiratack_record=picker` forces the in-page
  // picker inside the extension, which separates the silent tab capture from
  // the bridge transport when diagnosing a recording fault.
  try {
    const recordMode = new URLSearchParams(window.location.search).get('jiratack_record');
    if (recordMode && ['picker', 'tab', 'probe', 'videoonly'].includes(recordMode)) {
      config = { ...config, recordMode };
    }
  } catch (e) {
    // No URL API; keep the extension's default.
  }

  // A safe, token-bearing view for the extension to enroll itself from (D39):
  // clicking the toolbar button on this page connects without any paste. The
  // bootstrap already used this token on the page, so this exposes nothing new.
  // D126: a guest code entered in the sidebar updates this origin's token for
  // the existing bookmark; newer codes also map server-side by device.
  if (config.channel !== 'extension' && config.canvasId === 'guest') {
    try {
      const saved = window.localStorage.getItem('jiratack:guestToken');
      if (/^[a-f0-9]{64}\.[a-f0-9]{32}$/.test(String(saved || ''))) {
        config = { ...config, token: saved };
      }
    } catch (e) {
      // Storage blocked; the bookmarklet's own token still works.
    }
  }

  window.__jiratackConfig = {
    token: config.token,
    apiUrl: config.apiUrl,
    sdkUrl: config.sdkUrl || '',
    canvasId: config.canvasId || 'universal',
    canvasName: config.canvasName || 'Canvas',
    sdkVersion: config.sdkVersion || '',
  };

  if (config.canvasId && window.__jiratackActiveCanvas === config.canvasId) {
    window.__jiratackClose();
    return;
  }

  teardown(false);
  installConsoleProxy();
  window.__jiratackActiveCanvas = config.canvasId || 'universal';
  injectStyles();
  overlayChannel = config.channel === 'extension' ? 'extension' : null;

  const deepParams = new URLSearchParams(window.location.search);
  const deepCanvas = deepParams.get('jiratack_canvas');
  const deepTicket = deepParams.get('jiratack_ticket');
  if (deepCanvas || deepTicket) {
    stripLocationDeepLinks();
  }

  let overlay = null;

  try {
    const isLauncher = config.canvasId === 'universal';
    overlay = createOverlay();
    // The preset bar lives inside the overlay so page layout (the push-mode
    // fixed-shift pass, page CSS, page z-index) can never move or cover it.
    // Available in every mode: the launcher link is the one most people copy.
    renderViewportBar(config, overlay.overlayEl);
    removeBootstrapLoading();
    console.log(`${LOG_PREFIX} SDK ${RUNNING_SDK_VERSION} ready (enrolled config ${config.sdkVersion || 'unknown'})`);
    jlog(`[JiraTack] sdk ${RUNNING_SDK_VERSION} ready`);
    overlay.sidebarEl.tabIndex = -1;
    overlay.sidebarEl.addEventListener('mousedown', handleSidebarMouseDown);
    overlay.sidebarEl.addEventListener('keydown', handleSidebarKeydown);

    current = {
      config,
      session: null,
      overlay,
      textPreview: createTextPreview(),
      activeTextChangeKey: null,
      textSuggest: null,
      capturePopover: null,
      universal: isLauncher,
      canvases: [],
      pins: [],
      // A label for the header. The key below is the identity; the real label
      // arrives with the pins response.
      canvasName: isLauncher ? null : (config.canvasName || null),
      // The stable id every request carries. For a canvas bookmarklet the
      // enrolled config's canvasId is the key; the launcher fills it on select.
      canvasKey: isLauncher ? null : (config.canvasId || null),
      canvasAccess: [],
      seedProject: null,
      filter: 'all',
      matchMode: 'smart',
      loading: true,
      loadingLabel: 'Connecting to Jira…',
      loadError: null,
      pinsController: null,
      sidebarController: null,
      pinModeController: null,
      formController: null,
      fixedShift: null,
      fitScale: null,
      layoutMode: null,
      selectedKey: null,
      pinRepositionTimer: null,
      hydrationKeys: new Set(),
      hydrationToken: 0,
      hydrationRunning: false,
      pendingMove: null,
      truncated: false,
      composing: false,
      composeListOpen: false,
      qaLauncher: null,
      qaIgnore: [],
      qaIgnoreCanvas: null,
      qaDictionary: [],
      qaCustomTermsEnabled: true,
      qaDictionaryLoaded: false,
      qaPackWords: [],
      qaPacks: [],
      qaPacksKey: null,
      qaCanvasLanguage: 'auto',
      qaDictionaryWords: {},
      // Catalogue + permanent installs (D94); `qaTempLanguages` is what this
      // page downloaded for the session.
      qaDictionaries: null,
      qaDictionariesLoaded: false,
      qaInstalledLanguages: [],
      qaTempLanguages: new Set(),
      qaDownloadingLanguage: null,
      qaLoadedLanguages: new Set(),
      qaPackCatalogue: [],
      qaCanvasPacks: [],
      qaPackWordCache: {},
      qaPackWords: [],
      qaPageLanguage: null,
      qaPageGlossaries: null,
      // Set when "Switch Canvas" opens the chooser, so Cancel can return to
      // the canvas the reviewer was already on.
      launcherReturn: null,
      qaOverrideUrl: null,
      qaEffectivePackWords: [],
      qaCount: 0,
      guestCodeDraft: '',
      guestCodeOpen: false,
      guestCodeError: '',
      guestCodeStatus: '',
      guestCodeBusy: false,
      // The dock's own state, kept by the extension so a re-injection is a
      // restore. Loaded once per page; written on open/close and on a result.
      qaPanelState: null,
      qaPanelStateLoaded: false,
    };
    current.layoutMode = applyLayoutMode(getStoredLayoutMode());
    setStoredLayoutMode(current.layoutMode);
    // Tell the worker now that `current` exists. Calling this before the
    // object was built made a launcher resume look like "no canvas selected"
    // and erased the remembered choice.
    notifyOverlayState(true);

    // Start the read now so the overlay does not wait for it to paint.
    const panelStatePromise = config.channel === 'extension'
      ? readPanelState().catch(() => null)
      : Promise.resolve(null);

    async function runQaTool(id, input) {
      if (id === 'network') return collectNetworkFailures();
      if (id === 'missing-assets') return collectMissingAssets();
      if (id === 'links') return runPageLinkCheck();
      if (id === 'hygiene') return collectHygieneIssues();
      if (id === 'style-guide') return runStyleGuideCheck();
      if (id === 'readability') return collectReadabilityIssues();
      if (id === 'accessibility') return collectAccessibilityIssues();
      if (id === 'grammar') return collectGrammarIssues();
      if (id === 'assets') return collectLargeAssetIssues();
      if (id === 'copy-diff') return collectCopyDiff(input);
      if (id === 'spelling') {
        // The installed list can still be in flight when the dock opens.
        if (current && current.qaDictionariesPromise) {
          try { await current.qaDictionariesPromise; } catch (e) { /* bundled only */ }
        }
        const language = effectiveLanguage();
        const packsForScan = current && Array.isArray(current.qaEffectivePackWords)
          ? current.qaEffectivePackWords
          : [];
        const installed = Array.isArray(current && current.qaInstalledLanguages)
          ? current.qaInstalledLanguages.includes(language)
          : false;
        const temporary = Boolean(current && current.qaTempLanguages instanceof Set
          && current.qaTempLanguages.has(language));
        const alreadyLoaded = Boolean(current && current.qaLoadedLanguages instanceof Set
          && current.qaLoadedLanguages.has(language));

        // An installed language downloads silently on first use; a temporary
        // one was already fetched by the dock. Neither is checked as English.
        if (!languageOf(language) && !alreadyLoaded && (installed || temporary)) {
          const loaded = await loadDictionaryForPage(language);
          if (!current) return { ok: false, error: 'The page changed.' };
          if (!loaded || loaded.ok !== true) {
            return {
              ok: false,
              error: (loaded && loaded.error)
                || `The ${language} dictionary could not be loaded.`,
            };
          }
          if (!(current.qaLoadedLanguages instanceof Set)) current.qaLoadedLanguages = new Set();
          current.qaLoadedLanguages.add(language);
        }

        const known = languageOf(language);
        const loadedNow = Boolean(current && current.qaLoadedLanguages instanceof Set
          && current.qaLoadedLanguages.has(language));
        const temporaryNow = Boolean(current && current.qaTempLanguages instanceof Set
          && current.qaTempLanguages.has(language));
        if (!known && !loadedNow && !temporaryNow) {
          const entry = dictionaryEntryFor(language);
          const name = entry ? entry.name : String(language || '').toUpperCase();
          return {
            ok: false,
            error: current && current.config && current.config.channel === 'extension'
              ? `No ${name} dictionary yet.`
              : `No ${name} dictionary yet. Downloading one needs the JiraTack browser extension.`,
            dictionaryMissing: {
              id: language,
              name,
              canDownload: Boolean(entry),
            },
          };
        }
        const entry = dictionaryEntryFor(language);
        return collectSpellingIssues(packsForScan, language, {
          name: known ? known.name : (entry ? entry.name : String(language || '').toUpperCase()),
          words: current && current.qaDictionaryWords ? current.qaDictionaryWords[language] : null,
        });
      }
      return { ok: false, error: 'Not built yet' };
    }

    current.qaLauncher = createQaLauncher({
      host: overlay.qaHostEl,
      reviewerName: current.session ? current.session.displayName || '' : '',
      onDownloadLanguage: async (code) => {
        const entry = dictionaryEntryFor(code);
        const result = await loadDictionaryForPage(code);
        if (!current) return;
        if (result && result.ok) {
          showToast(`${entry ? entry.name : code} dictionary loaded for this page.`);
          if (current.qaLauncher) current.qaLauncher.run('spelling');
        } else {
          showToast((result && result.error) || 'The dictionary could not be downloaded.');
        }
      },
      runTool: async (id, input) => filterSuppressedResult(
        await runQaTool(id, input),
        {
          ignored: current ? current.qaIgnore : [],
          dictionary: current && current.qaCustomTermsEnabled !== false ? current.qaDictionary : [],
        },
      ),
      // D52: the container is chosen explicitly, and one click on a finding is
      // the write. Both carry the canvas and page the server validates.
      bindContainer: async (payload) => {
        if (!current || !current.session || !current.canvasKey) {
          throw new Error('Open a canvas first.');
        }
        return setQaContainer(current.config, current.session, {
          ...payload,
          canvasId: current.canvasKey,
          canvasKey: current.canvasKey,
          reviewerName: current.session.displayName || '',
        });
      },
      listEpics: async (projectKey) => {
        if (!current || !current.session) return [];
        const data = await setQaContainer(current.config, current.session, {
          canvasId: current.canvasKey,
          op: 'list',
          projectKey,
        });
        return (data && data.epics) || [];
      },
      dictionary: {
        get: () => (current && Array.isArray(current.qaDictionary) ? current.qaDictionary : []),
        add: async (word, definition) => {
          if (!current || !current.session) throw new Error('No session.');
          const data = await getQaDictionary(current.config, current.session, {
            op: 'add',
            word,
            definition: definition || '',
            canvasId: current.canvasKey || undefined,
          });
          // Writes bypass the cache; drop the validator so the next read
          // refetches instead of serving the pre-write copy.
          if (current) current.qaDictionaryVersion = null;
          if (current) current.qaDictionary = (data && data.words) || [];
          return current ? current.qaDictionary : [];
        },
        remove: async (word) => {
          if (!current || !current.session) throw new Error('No session.');
          const data = await getQaDictionary(current.config, current.session, {
            op: 'remove',
            word,
            canvasId: current.canvasKey || undefined,
          });
          if (current) current.qaDictionaryVersion = null;
          if (current) current.qaDictionary = (data && data.words) || [];
          return current ? current.qaDictionary : [];
        },
        setEnabled: async (enabled) => {
          if (!current || !current.session || !current.canvasKey) throw new Error('No canvas.');
          const data = await getQaDictionary(current.config, current.session, {
            op: 'setEnabled',
            canvasId: current.canvasKey,
            enabled: Boolean(enabled),
          });
          // The switch revision is part of the validator; drop it so the next
          // read refetches instead of serving the pre-toggle copy.
          if (current) current.qaDictionaryVersion = null;
          if (current) current.qaCustomTermsEnabled = !data || data.enabled !== false;
          return current ? current.qaCustomTermsEnabled : true;
        },
      },
      // Per-page overrides: the canvas default is unchanged; this only affects
      // the page being reviewed, and resets when you move to another page.
      onApplyDictionaries: async ({ language, glossaries }) => {
        if (!current) return;
        current.qaPageLanguage = language || null;
        current.qaPageGlossaries = Array.isArray(glossaries) ? glossaries : null;
        const ids = current.qaPageGlossaries || current.qaCanvasPacks || [];
        await ensurePackWords(ids);
        pushDictionaries();
      },
      // D53: while the QA workspace is open it owns the right side; the ticket
      // sidebar returns when it closes.
      onOpenChange: (isOpen) => {
        syncLayout();
        const open = Boolean(isOpen);
        document.documentElement.classList.toggle('jiratack-qa-docked', open);
        document.body.classList.toggle('jiratack-qa-docked', open);
        // The overlay is mounted on <html>, so a body-scoped rule would not
        // reach the sidebar; setting it here is the one that always applies.
        const sidebar = document.getElementById('jiratack-sidebar');
        if (sidebar) sidebar.style.display = open ? 'none' : '';
        if (current && current.qaPanelStateLoaded) {
          current.qaPanelState = { ...(current.qaPanelState || {}), open };
          persistPanelState();
        }
      },
      // Dragging the dock changes the width the page must clear (D78).
      onWidthChange: () => scheduleLayoutSync(),
      onResult: (tool, result) => {
        if (!current || current.config.channel !== 'extension' || !current.qaPanelStateLoaded) return;
        // A run means the workspace was open; remember the result with the URL
        // it describes, so coming back to this page restores it.
        current.qaPanelState = {
          open: true,
          result: { tool, url: window.location.href, at: Date.now(), data: result },
        };
        persistPanelState();
      },
      findUsers: async (projectKey, query) => {
        if (!current || !current.session) return [];
        // searchUsers answers { users }, not an array.
        const data = await searchUsers(current.config, current.session, projectKey, query);
        return (data && data.users) || [];
      },
      // D125: scan wizard — create schema, server-side draft, reviewed submit
      // and non-blocking attachments uploaded after the ticket exists.
      qaCreateMeta: async ({ projectKey, issueTypeId }) => {
        if (!current || !current.session || !current.canvasKey) {
          throw new Error('Open a canvas first.');
        }
        return getQaCreateMeta(current.config, current.session, {
          canvasId: current.canvasKey,
          projectKey,
          ...(issueTypeId ? { issueTypeId } : {}),
        });
      },
      saveDraft: async (tool, payload) => {
        if (!current || !current.session || !current.canvasKey) {
          throw new Error('Open a canvas first.');
        }
        return saveQaDraft(current.config, current.session, {
          canvasId: current.canvasKey,
          pageUrl: window.location.href,
          tool,
          draft: payload,
        });
      },
      submitTicket: async (payload) => {
        if (!current || !current.session || !current.canvasKey) {
          throw new Error('Open a canvas first.');
        }
        return submitQaTicket(current.config, current.session, {
          ...payload,
          canvasId: current.canvasKey,
          pageUrl: window.location.href,
          reviewerName: current.session.displayName || '',
        });
      },
      attachFile: async ({ ticketKey, dataUrl, filename, mimeType }) => {
        if (!current || !current.session || !current.canvasKey) {
          throw new Error('Open a canvas first.');
        }
        const uploadId = await uploadAttachment(current.config, current.session, {
          dataUrl,
          filename,
          mimeType,
        });
        if (!uploadId) throw new Error('The upload could not be started.');
        return attachQaTicket(current.config, current.session, {
          canvasId: current.canvasKey,
          pageUrl: window.location.href,
          ticketKey,
          uploadId,
        });
      },
      capturePageScreenshot: async () => {
        if (!current) return null;
        const tabCapture = supportsTabScreenshot(current.config) ? captureVisibleTab : null;
        return captureViewportScreenshot(tabCapture ? { captureTab: tabCapture } : {});
      },
      // View Ticket reads the actual Jira ticket fields for the overlay.
      loadTicket: async (ticketKey) => {
        if (!current || !current.session || !current.canvasKey) {
          throw new Error('Open a canvas first.');
        }
        const data = await getQaTicket(current.config, current.session, {
          canvasId: current.canvasKey,
          pageUrl: window.location.href,
          ticketKey,
        });
        return data && data.ticket ? data.ticket : null;
      },
      onToggleFinding: async (payload) => {
        if (!current || !current.session || !current.canvasKey) {
          throw new Error('Open a canvas first.');
        }
        return toggleQaFinding(current.config, current.session, {
          ...payload,
          canvasId: current.canvasKey,
          pageUrl: window.location.href,
          cycleAt: new Date().toISOString(),
          reviewerName: current.session.displayName || '',
        });
      },
      // The project picker reads Jira with this user's session, so a space
      // created after the connection appears without a reconnect.
      loadProjects: async () => {
        if (!current || !current.session || current.config.channel !== 'extension') return null;
        return requestProjects(current.session.jiraBaseUrl || '');
      },
      // Ticket keys are only useful as links; the Jira base comes from the
      // session, never from the page.
      ticketUrl: (key) => {
        const base = current && current.session && current.session.jiraBaseUrl;
        const trimmed = base ? String(base).replace(/\/+$/, '') : '';
        return trimmed ? `${trimmed}/browse/${encodeURIComponent(key)}` : '#';
      },
      // Decisions are keyed by canvas+page, so triage needs an open canvas.
      canDecide: () => Boolean(current && current.canvasKey),
      // Q7: decisions follow the reviewer, so the store is per account and the
      // page is normalised on the server. Failures leave the panel usable and
      // say "not saved" rather than pretending the decision stuck.
      decisions: {
        load: async (toolId) => {
          if (!current || !current.session || !current.canvasKey) return null;
          return getQaDecisions(current.config, current.session, {
            canvasId: current.canvasKey,
            pageUrl: window.location.href,
            tool: toolId,
          });
        },
        save: async (toolId, state) => {
          if (!current || !current.session || !current.canvasKey) {
            throw new Error('No canvas is open.');
          }
          return saveQaDecisions(current.config, current.session, {
            canvasId: current.canvasKey,
            pageUrl: window.location.href,
            tool: toolId,
            decisions: (state && state.decisions) || {},
            suppressedRules: (state && state.suppressedRules) || {},
          });
        },
        // Q17: the ignore list is shared canvas config, so the panel reads it
        // and can promote a repeated stet into it (with a confirmation).
        getIgnored: () => (current && Array.isArray(current.qaIgnore) ? current.qaIgnore : []),
        addIgnore: async (term) => {
          if (!current || !current.session || !current.canvasKey) {
            throw new Error('No canvas is open.');
          }
          const data = await setQaIgnore(current.config, current.session, {
            canvasId: current.canvasKey,
            term,
            action: 'add',
          });
          if (current) current.qaIgnore = (data && data.terms) || [];
          return current ? current.qaIgnore : [];
        },
        removeIgnore: async (term) => {
          if (!current || !current.session || !current.canvasKey) {
            throw new Error('No canvas is open.');
          }
          const data = await setQaIgnore(current.config, current.session, {
            canvasId: current.canvasKey,
            term,
            action: 'remove',
          });
          if (current) current.qaIgnore = (data && data.terms) || [];
          return current ? current.qaIgnore : [];
        },
      },
    });

    function persistPanelState() {
      if (!current || current.config.channel !== 'extension' || !current.qaPanelStateLoaded) return;
      current.qaPanelState = compactPanelState(current.qaPanelState);
      void writePanelState(current.qaPanelState);
    }

    const createdLauncher = current.qaLauncher;
    panelStatePromise.then((stored) => {
      if (!current || current.qaLauncher !== createdLauncher) return;
      const state = compactPanelState(stored || { open: false, result: null });
      current.qaPanelState = state;
      current.qaPanelStateLoaded = true;
      if (state.open) createdLauncher.setOpen(true);
      const saved = state.result;
      // A result belongs to the URL it came from. Restoring rows from another
      // page would be a lie the reviewer cannot see through.
      if (saved && saved.tool && saved.data
        && normalizeUrl(saved.url) === normalizeUrl(window.location.href)) {
        createdLauncher.restore(saved.tool, saved.data, { at: saved.at, url: saved.url });
      }
    });

    current.textSuggest = installTextSuggest({
      host: overlay.overlayEl,
      canStart: () => Boolean(
        current
        && current.session
        && current.canvasKey
        && !current.composing
        && !current.capturePopover
        && !current.pendingMove
        && !current.loading
        // The diff target chip owns the page selection while it is staging one.
        && !(current.qaLauncher
          && typeof current.qaLauncher.isCapturingSelection === 'function'
          && current.qaLauncher.isCapturingSelection())
        && ['create', 'universal', 'guest_create'].includes(current.session.scope)
      ),
      onSuggest: handleTextSuggest,
    });
    renderPinsAndSidebar();

    let session = await exchangeSession(config);
    if (!current || current.overlay !== overlay) return;
    current.session = session;
    current.loadingLabel = isLauncher ? 'Loading canvases…' : 'Loading pins…';
    renderPinsAndSidebar();

    if (session.scope === 'guest_create') {
      const canvasAccess = Array.isArray(session.canvasAccess) ? session.canvasAccess : [];
      current.canvasAccess = canvasAccess;

      const deepEntry = deepCanvas ? canvasAccess.find((item) => item.key === deepCanvas) : null;
      const initialEntry = deepEntry || canvasAccess[0] || null;
      current.canvasName = initialEntry ? initialEntry.name : null;
      current.canvasKey = initialEntry ? initialEntry.key : null;

      if (!initialEntry) {
        current.loading = false;
        current.loadError = 'No canvases are available for this link. Ask the person who sent it for a new one.';
        renderPinsAndSidebar();
        return;
      }

      // First open of a guest canvas lands on its root unless this browser is
      // already looking at one of its pages. Re-injection after navigation
      // (`resumed`) and later opens stay put, so review can browse freely (D126).
      if (config.resumed !== true) {
        const alreadyOpened = guestCanvasWasOpened(initialEntry.key);
        markGuestCanvasOpened(initialEntry.key);
        const initialDefaultUrl = canvasDefaultPageUrl(initialEntry);
        if (!alreadyOpened && initialDefaultUrl && !pageIsInCanvas(initialEntry, getPageUrl())) {
          window.__jiratackActiveCanvas = initialEntry.key;
          const opened = await openCanvasDefaultPage(
            { ...initialEntry, canvasName: initialEntry.name },
            initialEntry.key,
            initialDefaultUrl,
          );
          if (!current || current.overlay !== overlay) return;
          if (opened) return;
        }
      }

      current.loadingLabel = 'Loading pins…';
      window.__jiratackActiveCanvas = initialEntry.key;
      renderPinsAndSidebar();

      try {
        const data = await getPins(config, session, initialEntry.key, getPageUrl(), true);
        if (!current || current.overlay !== overlay) return;
        applyPinsData(data, initialEntry.name);
      } catch (e) {
        if (current && current.overlay === overlay) {
          current.pins = [];
          current.loadError = (e && e.message) || 'Failed to load pins.';
        }
      }

      if (!current || current.overlay !== overlay) return;
      current.filter = restoreNavFilter(current.canvasKey) || current.filter;
      current.loading = false;
      renderPinsAndSidebar();
      if (deepTicket) selectAndScroll(deepTicket);
      console.log(`${LOG_PREFIX} Guest bookmarklet ready for canvas: ${current.canvasName}`);
      return;
    }

    if (isLauncher) {
      let canvasList;
      try {
        canvasList = await listCanvasesForUser(config, session);
      } catch (e) {
        if (e.code === 'TOKEN_EXPIRED' || e.code === 'TOKEN_INVALID') {
          session = await exchangeSession(config, { force: true });
          if (current && current.overlay === overlay) current.session = session;
          canvasList = await listCanvasesForUser(config, session);
        } else {
          throw e;
        }
      }
      if (!current || current.overlay !== overlay) return;
      current.canvases = (canvasList && canvasList.canvases) || [];

      // A deep link carries the canvas key. After a navigation, the extension
      // also restores the launcher's last choice (`resumeCanvasId`), so the
      // overlay comes back on that canvas with Switch Canvas still available.
      const resumeCanvasKey = deepCanvas
        || (config && typeof config.resumeCanvasId === 'string' ? config.resumeCanvasId : null);
      const deepEntry = resumeCanvasKey
        ? (current.canvases || []).find((item) => item.canvasKey === resumeCanvasKey) || null
        : null;
      if (deepEntry) {
        window.__jiratackActiveCanvas = deepEntry.canvasKey;
        current.canvasName = deepEntry.canvasName;
        current.canvasKey = deepEntry.canvasKey;
        current.loadingLabel = 'Loading pins…';
        renderPinsAndSidebar();
        try {
          const data = await getPins(config, session, deepEntry.canvasKey, getPageUrl(), true);
          if (current && current.overlay === overlay) {
            applyPinsData(data, deepEntry.canvasName);
          }
        } catch (e) {
          console.error(`${LOG_PREFIX} Deep-link canvas load failed:`, e);
        }
      } else {
        const pageUrl = getPageUrl();
        const matchingCanvases = current.canvases.filter((canvas) => pageIsInCanvas(canvas, pageUrl));

        if (matchingCanvases.length === 1) {
          const autoCanvas = matchingCanvases[0];
          window.__jiratackActiveCanvas = autoCanvas.canvasKey;
          current.canvasName = autoCanvas.canvasName;
          current.canvasKey = autoCanvas.canvasKey;
          current.loadingLabel = 'Loading pins…';
          renderPinsAndSidebar();
          try {
            const data = await getPins(config, session, autoCanvas.canvasKey, getPageUrl(), true);
            if (current && current.overlay === overlay) {
              applyPinsData(data, autoCanvas.canvasName);
            }
          } catch (e) {
            console.error(`${LOG_PREFIX} Auto-select failed:`, e);
          }
        }
      }

      if (!current || current.overlay !== overlay) return;
      current.loading = false;
      current.loadError = null;
      current.filter = restoreNavFilter(current.canvasKey) || 'all';
      renderPinsAndSidebar();
      if (deepTicket) selectAndScroll(deepTicket);
      console.log(`${LOG_PREFIX} Universal launcher ready with ${current.canvases.length} canvas(es)`);
      // This branch returns before the end of init, so the timer must be armed
      // here too — the launcher link is the one most people install.
      setupRefreshTriggers();
      return;
    }

    const canvasId = config.canvasId;
    let data;
    try {
      data = await getPins(config, session, canvasId, getPageUrl(), true);
    } catch (e) {
      if (e.code === 'TOKEN_EXPIRED' || e.code === 'TOKEN_INVALID') {
        session = await exchangeSession(config, { force: true });
        if (current && current.overlay === overlay) current.session = session;
        data = await getPins(config, session, canvasId, getPageUrl(), true);
      } else {
        throw e;
      }
    }

    if (!current || current.overlay !== overlay) return;
    applyPinsData(data, config.canvasName || canvasId);
    current.loading = false;
    current.loadError = null;
    current.filter = restoreNavFilter(current.canvasKey) || (deepTicket ? 'all' : current.filter);
    renderPinsAndSidebar();
    if (deepTicket) selectAndScroll(deepTicket);
    console.log(`${LOG_PREFIX} Init called with canvas: ${current.canvasName}`);
  } catch (e) {
    console.error(`${LOG_PREFIX} Init failed:`, e);
    if (current && overlay && current.overlay === overlay) {
      current.loading = false;
      current.loadError = friendlyAuthError(e);
      renderPinsAndSidebar();
    } else {
      teardown(false);
    }
  }

  // Arm the timer unconditionally: the tick itself checks that an overlay and a
  // session exist, so early returns from init cannot leave a stray interval.
  setupRefreshTriggers();
}

/**
 * Viewport presets (plan 6.6). Resizing the real window is the only honest
 * option: DevTools device emulation needs the debugger permission and a
 * permanent warning bar. This is a real layout at a real width, so media
 * queries fire; it is not device emulation, and the copy says so.
 */
function renderViewportBar(config, host) {
  if (!config || config.channel !== 'extension') return;
  const existing = document.getElementById('jiratack-viewport-bar');
  if (existing) existing.remove();

  const bar = document.createElement('div');
  bar.id = 'jiratack-viewport-bar';
  // The bar must survive the narrowest preset it offers: wrap rather than
  // overflow, and never exceed the viewport it is measuring.
  bar.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;display:flex;flex-wrap:wrap;gap:3px;align-items:center;padding:3px 5px;max-width:calc(100vw - 16px);box-sizing:border-box;border-radius:6px;background:#fff;color:#172b4d;color-scheme:light;border:1px solid #dfe1e6;box-shadow:0 4px 12px rgba(9,30,66,.2);font:12px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;pointer-events:auto;';
  bar.title = 'Page width, sidebar excluded. Real layout, not device emulation.';

  // The extension refuses a size Chrome will not grant (a maximised or
  // full-screen window). Say so instead of letting the click look dead.
  if (!window.__jiratackResizeResultBound) {
    window.__jiratackResizeResultBound = true;
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'resize-result') return;
      if (data.ok) return;
      showToast(data.message || 'Chrome refused the window size.');
    });
  }

  const buttonStyle = 'padding:2px 5px;min-width:30px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#172b4d;color-scheme:light;cursor:pointer;font:600 11px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
  // A preset is the width of the *page*, so the window must also carry the
  // sidebar (320) and the browser chrome. Without this, 375 left ~55px of page
  // and the layout collapsed.
  const SIDEBAR_WIDTH = 320;
  const chromeWidth = window.outerWidth - window.innerWidth;

  [375, 768, 1024, 1280].forEach((width) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = String(width);
    button.style.cssText = buttonStyle;
    button.addEventListener('click', () => {
      window.postMessage({ source: 'jiratack', type: 'resize', width, chromeWidth, sidebarWidth: SIDEBAR_WIDTH }, '*');
    });
    bar.appendChild(button);
  });

  // Custom width. Key events are stopped so typing a width cannot trigger the
  // host page's own keyboard shortcuts.
  const custom = document.createElement('input');
  custom.type = 'number';
  custom.min = '320';
  custom.max = '2560';
  custom.placeholder = 'Width';
  custom.style.cssText = 'width:56px;padding:2px 4px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#172b4d;color-scheme:light;font:600 11px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
  const applyCustom = document.createElement('button');
  applyCustom.type = 'button';
  applyCustom.textContent = 'Go';
  applyCustom.style.cssText = buttonStyle;
  applyCustom.title = 'Apply this page width';

  const commitCustom = () => {
    const value = Number(custom.value);
    if (!Number.isFinite(value) || value < 320 || value > 2560) return;
    window.postMessage({
      source: 'jiratack', type: 'resize', width: Math.round(value), chromeWidth, sidebarWidth: SIDEBAR_WIDTH,
    }, '*');
  };
  applyCustom.addEventListener('click', commitCustom);
  custom.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      commitCustom();
    }
  });
  custom.addEventListener('keyup', (e) => e.stopPropagation());

  bar.appendChild(custom);
  bar.appendChild(applyCustom);

  const fit = document.createElement('button');
  fit.type = 'button';
  // "Fit window": this resizes the Chrome window to the page's width. It is
  // not the sidebar's "Fit page" (which scales the page beside the panel),
  // and sharing the name sent reviewers to the wrong control.
  fit.textContent = 'Fit window';
  fit.title = 'Resize the browser window to this page\u2019s width';
  fit.style.cssText = buttonStyle;
  fit.addEventListener('click', () => {
    jlog('[JiraTack] window fit: restoring the browser width');
    window.postMessage({ source: 'jiratack', type: 'resize', width: null, chromeWidth, sidebarWidth: SIDEBAR_WIDTH }, '*');
  });
  bar.appendChild(fit);

  (host || document.documentElement).appendChild(bar);
}

window.__jiratackInit = init;
window.__jiratackClose = close;

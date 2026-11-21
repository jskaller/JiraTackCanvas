let overlayEl = null;
let sidebarResizeHandler = null;

// The ticket sidebar is the same right-hand surface as the QA dock, so it gets
// the same drag. Its width is its own: QA can be wide for a diff while the
// ticket list stays narrow.
const SIDEBAR_WIDTH = { min: 320, max: 1200, step: 20, key: 'jiratack:sidebarWidth' };

function clampSidebarWidth(value) {
  const cap = Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, Math.round(window.innerWidth * 0.9)));
  return Math.min(Math.max(Math.round(Number(value) || SIDEBAR_WIDTH.min), SIDEBAR_WIDTH.min), cap);
}

function readSidebarWidth() {
  try {
    const raw = Number(window.localStorage.getItem(SIDEBAR_WIDTH.key));
    return Number.isFinite(raw) ? clampSidebarWidth(raw) : SIDEBAR_WIDTH.min;
  } catch (e) {
    return SIDEBAR_WIDTH.min;
  }
}

function storeSidebarWidth(width) {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH.key, String(clampSidebarWidth(width)));
  } catch (e) {
    // A blocked localStorage only costs the remembered width.
  }
}

function make(tag, id, className) {
  const node = document.createElement(tag);
  if (id) node.id = id;
  if (className) node.className = className;
  return node;
}

export function createOverlay() {
  removeOverlay();

  const overlay = make('div', 'jiratack-overlay');
  const pins = make('div', 'jiratack-pins');
  // Dedicated host for page previews, before the sidebar so it paints below it
  // and survives pin-layer re-renders (D35).
  const textPreviewHost = make('div', 'jiratack-text-preview-host');
  textPreviewHost.id = 'jiratack-text-preview-host';
  const capturePopoverHost = make('div', 'jiratack-capture-popover-host');
  capturePopoverHost.id = 'jiratack-capture-popover-host';
  // QA launcher host (D51): a sibling of the sidebar so the panel can sit over
  // the page without disturbing the pin list's layout.
  const qaHost = make('div', 'jiratack-qa-host');
  qaHost.id = 'jiratack-qa-host';
  const sidebar = make('aside', 'jiratack-sidebar');

  const header = make('div', null, 'jiratack-sidebar-header');
  const canvasSelector = make('div', null, 'jiratack-canvas-selector');
  const list = make('div', null, 'jiratack-ticket-list');
  const form = make('div', null, 'jiratack-new-ticket-form');
  const toast = make('div', 'jiratack-toast-container');

  const grip = make('div', 'jiratack-sidebar-grip');
  grip.dataset.sidebarGrip = 'true';
  grip.tabIndex = 0;
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'vertical');
  grip.setAttribute('aria-label', 'Resize ticket sidebar');
  grip.setAttribute('aria-valuemin', String(SIDEBAR_WIDTH.min));
  grip.setAttribute('aria-valuenow', String(readSidebarWidth()));
  grip.style.cssText = 'position:absolute;top:0;left:-4px;width:8px;height:100%;cursor:col-resize;background:transparent;z-index:1;';

  sidebar.style.width = `${readSidebarWidth()}px`;
  sidebar.appendChild(grip);
  sidebar.appendChild(header);
  sidebar.appendChild(canvasSelector);
  sidebar.appendChild(list);
  sidebar.appendChild(form);

  // Drag the page-facing edge: dragging left widens a right-hand panel.
  const applyWidth = (value) => {
    const next = clampSidebarWidth(value);
    sidebar.style.width = `${next}px`;
    grip.setAttribute('aria-valuenow', String(next));
    return next;
  };
  let drag = null;
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    storeSidebarWidth(Number.parseFloat(sidebar.style.width) || SIDEBAR_WIDTH.min);
  };
  grip.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    drag = {
      startX: event.clientX,
      startWidth: Number.parseFloat(sidebar.style.width) || SIDEBAR_WIDTH.min,
    };
    if (grip.setPointerCapture) grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener('pointermove', (event) => {
    if (!drag) return;
    event.preventDefault();
    applyWidth(drag.startWidth - (event.clientX - drag.startX));
  });
  grip.addEventListener('pointerup', endDrag);
  grip.addEventListener('pointercancel', endDrag);
  grip.addEventListener('click', (event) => event.stopPropagation());
  grip.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const width = Number.parseFloat(sidebar.style.width) || SIDEBAR_WIDTH.min;
    const next = applyWidth(width + (event.key === 'ArrowLeft' ? SIDEBAR_WIDTH.step : -SIDEBAR_WIDTH.step));
    storeSidebarWidth(next);
  });

  if (sidebarResizeHandler) window.removeEventListener('resize', sidebarResizeHandler);
  sidebarResizeHandler = () => applyWidth(Number.parseFloat(sidebar.style.width) || SIDEBAR_WIDTH.min);
  window.addEventListener('resize', sidebarResizeHandler);

  overlay.appendChild(pins);
  overlay.appendChild(textPreviewHost);
  overlay.appendChild(sidebar);
  overlay.appendChild(capturePopoverHost);
  overlay.appendChild(qaHost);
  overlay.appendChild(toast);

  // Mount on <html> rather than <body> so the Fit-page transform:scale on
  // <body> never scales the overlay, and so position:fixed stays viewport-anchored.
  document.documentElement.appendChild(overlay);
  overlayEl = overlay;

  return {
    overlayEl: overlay,
    pinsEl: pins,
    textPreviewHostEl: textPreviewHost,
    capturePopoverHostEl: capturePopoverHost,
    qaHostEl: qaHost,
    sidebarEl: sidebar,
    sidebarGripEl: grip,
    headerEl: header,
    canvasSelectorEl: canvasSelector,
    listEl: list,
    formEl: form,
    toastEl: toast,
  };
}

export function removeOverlay() {
  if (sidebarResizeHandler) {
    window.removeEventListener('resize', sidebarResizeHandler);
    sidebarResizeHandler = null;
  }
  if (overlayEl) {
    overlayEl.remove();
    overlayEl = null;
    return;
  }
  const existing = document.getElementById('jiratack-overlay');
  if (existing) existing.remove();
}

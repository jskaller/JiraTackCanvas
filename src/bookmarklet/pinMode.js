import { getBufferSnapshot } from './consoleProxy.js';
import { collectCaptureContext } from './captureContext.js';

const OUTLINE_CLASS = 'jiratack-pin-outline';

function cssEscape(value) {
  if (typeof window !== 'undefined' && window.CSS && typeof window.CSS.escape === 'function') {
    return window.CSS.escape(value);
  }
  return String(value).replace(/([^\w-])/g, '\\$1');
}

function isUniqueSelector(selector, element) {
  try {
    const matches = document.querySelectorAll(selector);
    return matches.length === 1 && matches[0] === element;
  } catch (e) {
    return false;
  }
}

function buildClassSelector(element) {
  const classes = Array.from(element.classList)
    .filter((name) => /^[a-zA-Z_][\w-]*$/.test(name))
    // Our own interaction classes exist only while pin mode is active, so a
    // selector built from one can never resolve afterwards.
    .filter((name) => !name.startsWith('jiratack-'))
    .slice(0, 2);
  if (classes.length === 0) return '';
  return `.${classes.map(cssEscape).join('.')}`;
}

export function generateSelector(element) {
  if (!element || element.nodeType !== 1) return null;

  const tag = element.tagName.toLowerCase();

  if (element.id) {
    const byId = `#${cssEscape(element.id)}`;
    if (isUniqueSelector(byId, element)) return byId;
  }

  const testId = element.getAttribute('data-testid');
  if (testId) {
    const byTestId = `[data-testid="${String(testId).replace(/"/g, '\\"')}"]`;
    if (isUniqueSelector(byTestId, element)) return byTestId;
  }

  const classSelector = buildClassSelector(element);
  if (classSelector) {
    const byClass = `${tag}${classSelector}`;
    if (isUniqueSelector(byClass, element)) return byClass;
  }

  const role = element.getAttribute('role');
  if (role) {
    const byRole = `${tag}[role="${String(role).replace(/"/g, '\\"')}"]`;
    if (isUniqueSelector(byRole, element)) return byRole;
  }

  const path = [];
  let node = element;
  for (let depth = 0; depth < 5 && node && node.nodeType === 1; depth += 1) {
    if (node.id) {
      path.unshift(`#${cssEscape(node.id)}`);
      const withId = path.join(' > ');
      if (isUniqueSelector(withId, element)) return withId;
      break;
    }

    let segment = node.tagName.toLowerCase();
    const parent = node.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
      if (siblings.length > 1) {
        segment += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
    }
    path.unshift(segment);
    node = node.parentElement;
  }

  const byPath = path.join(' > ');
  return isUniqueSelector(byPath, element) ? byPath : null;
}

export function computePinPosition(element, clientX, clientY) {
  const rawSelector = generateSelector(element);
  const captureContext = collectCaptureContext(element);

  // A click on the page background targets <body>, and a container spanning
  // most of the viewport is just as meaningless an anchor: a percentage inside
  // it moves whenever the page reflows. Both degrade to document pixels.
  // The root check is explicit: on a short page <body> can cover well under
  // 80% of the viewport and still be the page background.
  let selector = rawSelector;
  if (element === document.body || element === document.documentElement) {
    selector = null;
  } else if (element && element.getBoundingClientRect) {
    const box = element.getBoundingClientRect();
    const viewport = Math.max(1, window.innerWidth * window.innerHeight);
    if (box.width * box.height > viewport * 0.8) selector = null;
  }

  if (selector) {
    const rect = element.getBoundingClientRect();
    const relX = rect.width > 0 ? ((clientX - rect.left) / rect.width) * 100 : 50;
    const relY = rect.height > 0 ? ((clientY - rect.top) / rect.height) * 100 : 50;
    return { selector, pinPosition: `${relX.toFixed(1)},${relY.toFixed(1)}`, captureContext };
  }

  const absX = Math.round(clientX + window.scrollX);
  const absY = Math.round(clientY + window.scrollY);
  return { selector: null, pinPosition: `${absX},${absY}`, captureContext };
}

const HINT_IDLE = 'Pin an element, or select text to suggest an edit.';
const HINT_ARMED = 'Click an element, or press Enter, to pin it. Esc cancels.';
const TOOLTIP_ID = 'jiratack-pinmode-tooltip';

function tooltipLine(text) {
  const line = document.createElement('p');
  line.textContent = text;
  return line;
}

function tooltipHeading(text) {
  const heading = document.createElement('strong');
  heading.textContent = text;
  return heading;
}

export function installPinMode(options = {}) {
  const { header, session, onCapture } = options;
  const canCreate = session
    && (session.scope === 'create' || session.scope === 'universal' || session.scope === 'guest_create');
  if (!header || !canCreate) return null;

  const shell = document.createElement('div');
  shell.className = 'jiratack-pinmode';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'jiratack-pinmode-toggle';
  button.textContent = 'New Pin';
  button.setAttribute('aria-pressed', 'false');
  // A native title is a second, always-available path to the same guidance.
  button.title = 'Click or hover + Enter to pin. Select text with New Pin off to suggest an edit.';

  const hint = document.createElement('div');
  hint.className = 'jiratack-pinmode-hint';
  hint.textContent = HINT_IDLE;

  const help = document.createElement('button');
  help.type = 'button';
  help.className = 'jiratack-pinmode-help';
  help.textContent = '?';
  help.setAttribute('aria-label', 'How pinning works');
  help.setAttribute('aria-expanded', 'false');
  help.setAttribute('aria-describedby', TOOLTIP_ID);

  const helpTooltip = document.createElement('div');
  helpTooltip.className = 'jiratack-pinmode-tooltip';
  helpTooltip.id = TOOLTIP_ID;
  helpTooltip.setAttribute('role', 'tooltip');
  helpTooltip.appendChild(tooltipHeading('Pinning'));
  helpTooltip.appendChild(tooltipLine(
    'Click an element, or hover it and press Enter, to place the pin. Esc cancels.',
  ));
  helpTooltip.appendChild(tooltipLine(
    'While New Pin is on, links, ads and page controls are paused so the page cannot navigate.',
  ));
  helpTooltip.appendChild(tooltipHeading('Menus and dropdowns'));
  helpTooltip.appendChild(tooltipLine(
    'Open a menu before turning on New Pin, hover the option, then press Enter. '
    + 'Native select options are browser UI and cannot be pinned — pin the field and name the option in the ticket.',
  ));

  function openTooltip() {
    helpTooltip.classList.add('jiratack-pinmode-tooltip-open');
    help.setAttribute('aria-expanded', 'true');
  }

  function closeTooltip() {
    helpTooltip.classList.remove('jiratack-pinmode-tooltip-open');
    help.setAttribute('aria-expanded', 'false');
  }

  help.addEventListener('mouseenter', openTooltip);
  help.addEventListener('focus', openTooltip);
  help.addEventListener('mouseleave', closeTooltip);
  help.addEventListener('blur', closeTooltip);

  shell.appendChild(button);
  shell.appendChild(hint);
  shell.appendChild(help);
  shell.appendChild(helpTooltip);
  header.appendChild(shell);

  // While armed, one transparent element covers the page above every ad,
  // iframe and full-bleed layer but below the JiraTack sidebar. Nothing on the
  // page receives a pointer event, so no link, frame or background handler can
  // navigate; the element under the cursor is recovered with elementsFromPoint
  // so the pin still has a target.
  const shield = document.createElement('div');
  shield.className = 'jiratack-pin-shield';
  shield.setAttribute('aria-hidden', 'true');

  const outline = document.createElement('div');
  outline.className = OUTLINE_CLASS;
  const tooltip = document.createElement('div');
  tooltip.className = 'jiratack-pin-tooltip';
  outline.appendChild(tooltip);

  let active = false;
  let lastPoint = null;

  function hideOutline() {
    outline.style.display = 'none';
  }

  function pageTargetAt(clientX, clientY) {
    let stack = [];
    try {
      stack = typeof document.elementsFromPoint === 'function'
        ? document.elementsFromPoint(clientX, clientY)
        : [document.elementFromPoint(clientX, clientY)];
    } catch (e) {
      stack = [];
    }
    return stack.find((element) => (
      element
      && element.nodeType === 1
      && !(element.closest && element.closest('#jiratack-overlay, #jiratack-viewport-bar'))
    )) || null;
  }

  function isOverlayTarget(node) {
    return Boolean(node && node !== shield && node.nodeType === 1 && node.closest
      && node.closest('#jiratack-overlay, #jiratack-viewport-bar'));
  }

  function onMove(event) {
    if (!active) return;
    if (isOverlayTarget(event.target)) {
      hideOutline();
      return;
    }
    const target = pageTargetAt(event.clientX, event.clientY);
    if (!target) {
      hideOutline();
      return;
    }
    lastPoint = { x: event.clientX, y: event.clientY };
    const rect = target.getBoundingClientRect();
    outline.style.display = 'block';
    outline.style.left = `${rect.left}px`;
    outline.style.top = `${rect.top}px`;
    outline.style.width = `${rect.width}px`;
    outline.style.height = `${rect.height}px`;
    const tag = target.tagName.toLowerCase();
    const id = target.id ? `#${target.id}` : '';
    const cls = target.classList && target.classList.length > 0
      ? `.${Array.from(target.classList)[0]}`
      : '';
    tooltip.textContent = `${tag}${id}${cls}`;
  }

  function placePin(clientX, clientY) {
    if (!active) return;
    const target = pageTargetAt(clientX, clientY) || document.body;
    const result = computePinPosition(target, clientX, clientY);
    const consoleSnapshot = getBufferSnapshot();
    const elementTag = target.tagName.toLowerCase();

    deactivate();
    if (onCapture) {
      onCapture({
        ...result,
        consoleSnapshot,
        elementTag,
        textSelection: null,
        clientX,
        clientY,
      });
    }
  }

  function onClick(event) {
    if (!active) return;
    if (isOverlayTarget(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    placePin(event.clientX, event.clientY);
  }

  function onShieldWheel(event) {
    if (!active) return;
    // The shield must not freeze the page. Forward wheel movement so the
    // reviewer can scroll to the element they want.
    event.preventDefault();
    window.scrollBy(event.deltaX || 0, event.deltaY || 0);
  }

  /**
   * Keep pointer events from bubbling out to page-level handlers. Target-level
   * element handlers are already unreachable under the shield; this closes the
   * bubble phase for anything listening on document/window.
   */
  function swallowPagePointer(event) {
    if (active) event.stopPropagation();
  }

  const SHIELD_POINTER_EVENTS = [
    'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick', 'contextmenu', 'dragstart',
  ];

  function isTypingTarget(node) {
    if (!node || node.nodeType !== 1 || !node.closest) return false;
    return Boolean(node.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));
  }

  function onKey(event) {
    if (!active) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      deactivate();
      return;
    }
    // Enter pins the element under the last pointer position without clicking
    // it, so an open custom menu stays open and the option can be targeted.
    if (event.key !== 'Enter') return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isTypingTarget(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    const point = lastPoint || {
      x: Math.round(window.innerWidth / 2),
      y: Math.round(window.innerHeight / 2),
    };
    placePin(point.x, point.y);
  }

  function activate() {
    if (active) return;
    active = true;
    button.classList.add('jiratack-pinmode-toggle-active');
    button.setAttribute('aria-pressed', 'true');
    hint.textContent = HINT_ARMED;
    shell.classList.add('jiratack-pinmode-armed');
    document.body.classList.add('jiratack-pin-mode');
    lastPoint = null;

    // First child of the overlay: above the page, below every sibling (pins,
    // text previews, sidebar, popovers) because those paint later.
    const scope = document.getElementById('jiratack-overlay') || document.documentElement;
    scope.insertBefore(shield, scope.firstChild);
    scope.appendChild(outline);

    shield.addEventListener('wheel', onShieldWheel, { passive: false });
    SHIELD_POINTER_EVENTS.forEach((name) => shield.addEventListener(name, swallowPagePointer, true));
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  }

  function deactivate() {
    if (!active) return;
    active = false;
    button.classList.remove('jiratack-pinmode-toggle-active');
    button.setAttribute('aria-pressed', 'false');
    hint.textContent = HINT_IDLE;
    shell.classList.remove('jiratack-pinmode-armed');
    document.body.classList.remove('jiratack-pin-mode');
    hideOutline();
    outline.remove();
    shield.removeEventListener('wheel', onShieldWheel, { passive: false });
    SHIELD_POINTER_EVENTS.forEach((name) => shield.removeEventListener(name, swallowPagePointer, true));
    shield.remove();
    closeTooltip();
    lastPoint = null;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
  }

  function destroy() {
    deactivate();
    shell.remove();
  }

  button.addEventListener('click', () => {
    if (active) deactivate();
    else activate();
  });

  return {
    activate,
    deactivate,
    destroy,
    isActive: () => active,
  };
}

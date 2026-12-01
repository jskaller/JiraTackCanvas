/**
 * Builders for the QA dock's shared vocabulary (D85).
 *
 * Tool code should reach for these instead of writing `style.cssText`: every
 * literal that lives in a builder or in `styles.css` is one place to change,
 * and the ratchet test (`qaStyle.test.js`) keeps raw hex and font sizes out of
 * the tool modules.
 */

const VARIANTS = {
  primary: 'jt-btn jt-btn--primary',
  secondary: 'jt-btn',
  danger: 'jt-btn jt-btn--danger',
  ghost: 'jt-btn jt-btn--ghost',
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/** A button with one of four intents, and its behaviour attached. */
export function button({
  label,
  variant = 'secondary',
  title,
  onClick,
  dataset,
  disabled = false,
  hidden = false,
} = {}) {
  const node = element('button', VARIANTS[variant] || VARIANTS.secondary, label);
  node.type = 'button';
  if (title) node.title = title;
  if (disabled) node.disabled = true;
  if (hidden) node.hidden = true;
  if (dataset && typeof dataset === 'object') {
    Object.keys(dataset).forEach((key) => {
      node.dataset[key] = String(dataset[key]);
    });
  }
  if (typeof onClick === 'function') {
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      onClick(event);
    });
  }
  return node;
}

/** A filter or status chip; `active` is the pressed state. */
export function chip({ label, active = false, title, onClick, dataset } = {}) {
  const node = element('button', `jt-chip${active ? ' jt-chip--active' : ''}`, label);
  node.type = 'button';
  if (title) node.title = title;
  if (active) node.setAttribute('aria-pressed', 'true');
  if (dataset && typeof dataset === 'object') {
    Object.keys(dataset).forEach((key) => {
      node.dataset[key] = String(dataset[key]);
    });
  }
  if (typeof onClick === 'function') {
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      onClick(event);
    });
  }
  return node;
}

/** The index's count badge: a number, not a sentence. */
export function badge(text, { failed = false, title } = {}) {
  const node = element('span', `jt-badge${failed ? ' jt-badge--failed' : ''}`, text);
  if (title) node.title = title;
  return node;
}

/** A section heading: small caps label, with an optional action on the right. */
export function sectionHead(label, action) {
  const row = element('div', 'jt-section-head');
  row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:10px 0 4px;';
  const text = element('span', null, label);
  text.style.cssText = 'flex:1 1 auto;font-size:var(--jt-text-xs);font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--jt-text-subtle);';
  row.appendChild(text);
  if (action) row.appendChild(action);
  return row;
}

export { element };

/**
 * QA pack launcher (D51).
 *
 * Rendered only when both gates are open: the server said this installation has
 * the pack (`session.qaAvailable`) and the user turned it on for this browser
 * (`config.qaTools`). Guests never see it.
 *
 * The panel is deliberately inert for now. Every tool reports its own run
 * state, and a tool that has not run must never look like one that found
 * nothing — so the placeholder state is "Not run", not an empty result.
 */

export const QA_TOOLS = [
  { id: 'style-guide', name: 'Style guide' },
  { id: 'accessibility', name: 'Accessibility (WCAG 2.2)' },
  { id: 'links', name: 'Link checker' },
  { id: 'assets', name: 'Large assets' },
  { id: 'network', name: 'Network failures' },
  { id: 'spelling', name: 'Spelling' },
  { id: 'grammar', name: 'Common grammar' },
  { id: 'readability', name: 'Readability' },
  { id: 'diff', name: 'Diff check' },
  { id: 'copy-doc', name: 'Copy doc review' },
  { id: 'hygiene', name: 'Page hygiene' },
  { id: 'missing-assets', name: 'Missing assets' },
  { id: 'status', name: 'Status automation' },
];

const FONT = 'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
const SHADOW = 'box-shadow:0 8px 24px rgba(9,30,66,.28);';

export function createQaLauncher({ host }) {
  if (!host) return null;

  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'jiratack-qa-launcher';
  button.textContent = 'QA';
  button.title = 'QA tools';
  button.setAttribute('aria-expanded', 'false');
  button.style.cssText = `position:fixed;left:8px;bottom:44px;z-index:2147483647;padding:5px 10px;border:1px solid #dfe1e6;border-radius:6px;background:#fff;color:#172b4d;color-scheme:light;${FONT}font-weight:700;cursor:pointer;pointer-events:auto;box-shadow:0 2px 8px rgba(9,30,66,.2);`;

  const panel = document.createElement('div');
  panel.id = 'jiratack-qa-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'QA tools');
  panel.style.cssText = `position:fixed;left:8px;bottom:80px;z-index:2147483647;width:300px;max-width:calc(100vw - 16px);max-height:60vh;display:none;flex-direction:column;border:1px solid #dfe1e6;border-radius:8px;background:#fff;color:#172b4d;color-scheme:light;${FONT}${SHADOW}pointer-events:auto;`;

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid #f4f5f7;font-weight:700;';
  head.appendChild(document.createTextNode('QA tools'));

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '\u00d7';
  close.setAttribute('aria-label', 'Close QA tools');
  close.style.cssText = 'border:none;background:transparent;color:#42526e;font:inherit;font-size:16px;line-height:1;cursor:pointer;';
  head.appendChild(close);

  const list = document.createElement('div');
  list.style.cssText = 'overflow:auto;padding:4px 0;';
  QA_TOOLS.forEach((tool) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;';
    const name = document.createElement('span');
    name.textContent = tool.name;
    const state = document.createElement('span');
    state.textContent = 'Not run';
    state.style.cssText = 'flex:0 0 auto;color:#6b778c;font-size:11px;';
    row.appendChild(name);
    row.appendChild(state);
    list.appendChild(row);
  });

  const foot = document.createElement('div');
  foot.style.cssText = 'padding:8px 10px;border-top:1px solid #f4f5f7;color:#6b778c;font-size:11px;';
  foot.textContent = 'Nothing runs until you start it.';

  panel.appendChild(head);
  panel.appendChild(list);
  panel.appendChild(foot);
  host.appendChild(button);
  host.appendChild(panel);

  let open = false;
  function setOpen(value) {
    open = Boolean(value);
    panel.style.display = open ? 'flex' : 'none';
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  button.addEventListener('click', () => setOpen(!open));
  close.addEventListener('click', () => setOpen(false));
  setOpen(false);

  return {
    // The host is hidden rather than removed so reopening is free.
    setEnabled(enabled) {
      host.style.display = enabled ? '' : 'none';
      if (!enabled) setOpen(false);
    },
    setOpen,
    isOpen: () => open,
    destroy() {
      button.remove();
      panel.remove();
    },
  };
}

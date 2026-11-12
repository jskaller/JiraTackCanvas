/**
 * The QA / Tickets switch (D53).
 *
 * One dock, two views. The control is rendered by both views at the same place
 * so switching is always in the same spot, rather than a floating button that
 * moves depending on what is open.
 */
export function createQaSwitch({ active = 'qa', count = 0, onSelect } = {}) {
  const wrap = document.createElement('div');
  wrap.dataset.qaSwitch = 'true';
  wrap.setAttribute('role', 'tablist');
  wrap.style.cssText = 'display:inline-flex;gap:2px;padding:2px;border:1px solid #dfe1e6;border-radius:6px;background:#f4f5f7;';

  const buttons = {};

  function label(view, value) {
    return view === 'qa' ? (value > 0 ? `QA tools \u00b7 ${value}` : 'QA tools') : 'Tickets';
  }

  function paint(view, value) {
    const button = buttons[view];
    if (!button) return;
    const selected = view === active;
    button.textContent = label(view, value);
    button.setAttribute('aria-selected', selected ? 'true' : 'false');
    button.style.background = selected ? '#0c66e4' : 'transparent';
    button.style.color = selected ? '#ffffff' : '#42526e';
    button.style.fontWeight = selected ? '700' : '600';
  }

  [['qa', count], ['tickets', 0]].forEach(([view, value]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.qaSwitchView = view;
    button.setAttribute('role', 'tab');
    button.style.cssText = 'padding:3px 10px;border:1px solid transparent;border-radius:4px;background:transparent;color:#42526e;font:inherit;font-size:11px;font-weight:600;cursor:pointer;';
    // Register before painting: paint reads the registry.
    buttons[view] = button;
    paint(view, value);
    button.addEventListener('click', () => {
      if (view === active) return;
      if (typeof onSelect === 'function') onSelect(view);
    });
    wrap.appendChild(button);
  });

  return {
    element: wrap,
    setCount(next) {
      paint('qa', Number(next) || 0);
    },
    setActive(next) {
      active = next === 'tickets' ? 'tickets' : 'qa';
      paint('qa', count);
      paint('tickets', 0);
    },
  };
}

/**
 * The visible wait between "Add to ticket" and the sidebar form.
 *
 * The tab capture hides the capture popover for the instant it needs a clean
 * bitmap, so the composer's own busy line cannot be the feedback. This layer
 * lives in the sidebar, which is already masked out of the screenshot: it can
 * stay on screen for the whole capture without becoming evidence.
 */
function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function skeletonRow({ avatar = false, wide = false, label = false } = {}) {
  const row = make('div', 'jiratack-interstitial-row');
  if (avatar) row.appendChild(make('span', 'jiratack-interstitial-avatar'));
  const lines = make('div', 'jiratack-interstitial-lines');
  lines.appendChild(make(
    'span',
    `jiratack-interstitial-line${wide ? ' jiratack-interstitial-line-wide' : ''}${label ? ' jiratack-interstitial-line-label' : ''}`,
  ));
  if (wide) lines.appendChild(make('span', 'jiratack-interstitial-line jiratack-interstitial-line-short'));
  row.appendChild(lines);
  return row;
}

export function showCaptureInterstitial(host, options = {}) {
  if (!host) return null;

  const layer = make('div', 'jiratack-capture-interstitial');
  layer.setAttribute('role', 'status');
  layer.setAttribute('aria-live', 'polite');
  layer.setAttribute('aria-label', 'Preparing ticket');

  const card = make('div', 'jiratack-capture-interstitial-card');
  const head = make('div', 'jiratack-capture-interstitial-head');
  head.appendChild(make('span', 'jiratack-capture-spinner'));
  head.appendChild(make('span', 'jiratack-capture-interstitial-label', 'Preparing ticket…'));
  card.appendChild(head);

  const skeleton = make('div', 'jiratack-interstitial-skeleton');
  skeleton.setAttribute('aria-hidden', 'true');
  skeleton.appendChild(skeletonRow({ avatar: true, wide: true }));
  skeleton.appendChild(skeletonRow({ wide: false }));
  skeleton.appendChild(skeletonRow({ wide: true }));
  skeleton.appendChild(skeletonRow({ wide: true }));
  const evidence = make('div', 'jiratack-interstitial-evidence');
  evidence.appendChild(make('span', 'jiratack-interstitial-thumb'));
  evidence.appendChild(make('span', 'jiratack-interstitial-line'));
  skeleton.appendChild(evidence);
  card.appendChild(skeleton);

  let cancelled = false;
  function cancel() {
    if (cancelled) return;
    cancelled = true;
    destroy();
    if (typeof options.onCancel === 'function') options.onCancel();
  }

  const cancelButton = make('button', 'jiratack-capture-interstitial-cancel', 'Cancel');
  cancelButton.type = 'button';
  cancelButton.addEventListener('click', cancel);
  if (typeof options.onCancel === 'function') card.appendChild(cancelButton);

  function onKey(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  layer.appendChild(card);
  host.appendChild(layer);
  document.addEventListener('keydown', onKey, true);

  function destroy() {
    document.removeEventListener('keydown', onKey, true);
    layer.remove();
  }

  return { element: layer, destroy };
}

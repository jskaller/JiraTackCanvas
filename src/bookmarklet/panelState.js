/**
 * The QA workspace's own state, kept by the extension.
 *
 * The dock lives inside the page, so any navigation destroys it. The extension
 * can put the overlay back; remembering which tool was open — and the result it
 * was showing — is what makes that a restore rather than a reset.
 *
 * `chrome.storage.session` is keyed by tab in the service worker, so it works
 * across origins; the page only asks, it never names a tab.
 */

const TIMEOUT_MS = 2000;

function request(op, value) {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !window.postMessage) {
      resolve(null);
      return;
    }
    const requestId = `panel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve(null);
    }, TIMEOUT_MS);

    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'panel-state-result') return;
      if (data.requestId !== requestId || settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data.value === undefined ? null : data.value);
    }

    window.addEventListener('message', onMessage);
    window.postMessage({
      source: 'jiratack',
      type: 'panel-state-request',
      requestId,
      op,
      value: value === undefined ? null : value,
    }, '*');
  });
}

/** The stored `{ open, result }`, or null when there is nothing (or no bridge). */
export function readPanelState() {
  return request('get');
}

/** Store it. Failures are silent: a lost dock state is not worth an error. */
export function writePanelState(state) {
  return request('set', state).then(() => undefined, () => undefined);
}

/**
 * Keep the value small enough for session storage. A result with hundreds of
 * rows is megabytes of sentences; the dock state is worth more than the rows.
 */
export function compactPanelState(state) {
  const base = { open: Boolean(state && state.open), result: null };
  const result = state && state.result;
  if (!result) return base;
  try {
    const text = JSON.stringify(result);
    // One result per tab keeps session storage well inside its quota; a page
    // with thousands of rows keeps the dock state and loses only the rows.
    if (text.length < 350000) base.result = result;
  } catch (e) {
    // Unserialisable: keep the open state only.
  }
  return base;
}

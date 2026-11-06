/**
 * Link checker (QA pack, tool 6) — page links.
 *
 * Collects every http(s) anchor on the page, deduplicated, and asks the service
 * worker for a status. The page cannot read cross-origin statuses (opaque
 * responses have no status), which is why the network step lives in the
 * extension and not here.
 *
 * Depth-0 only in this slice: it checks the links on the page you are reviewing.
 * Following those links to check their links is the next increment.
 */

const SKIP_SCHEME = /^(mailto:|tel:|javascript:|data:|blob:|sms:|#)/i;

export function collectPageLinks() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const seen = new Set();
  const links = [];

  document.querySelectorAll('a[href]').forEach((anchor) => {
    const raw = anchor.getAttribute('href') || '';
    if (!raw || SKIP_SCHEME.test(raw.trim())) return;

    let absolute;
    try {
      absolute = new URL(raw, window.location.href).toString();
    } catch (e) {
      return;
    }
    if (!/^https?:/i.test(absolute)) return;

    // A fragment is the same document, not a separate link.
    const withoutHash = absolute.split('#')[0];
    if (seen.has(withoutHash)) return;
    seen.add(withoutHash);

    links.push({
      url: withoutHash,
      text: (anchor.textContent || '').trim().slice(0, 120),
    });
  });

  return { ok: true, scanned: links.length, links };
}

/**
 * Round trip through the isolated-world bridge to the service worker. Resolves
 * to `{ ok: false }` rather than throwing, so the panel reports a failed scan
 * instead of hanging.
 */
export function checkLinks(links, timeoutMs = 60000) {
  return new Promise((resolve) => {
    if (!links || links.length === 0) {
      resolve({ ok: true, checked: 0, results: [], counts: { broken: 0, unverified: 0 } });
      return;
    }

    const requestId = `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve({ ok: false, error: 'The link check timed out.' });
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'link-check-result') return;
      if (data.requestId !== requestId) return;
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data.result || { ok: false, error: 'No result from the extension.' });
    }

    window.addEventListener('message', onMessage);
    window.postMessage({
      source: 'jiratack',
      type: 'link-check-request',
      requestId,
      links: links.map((link) => link.url),
    }, '*');
  });
}

export function summariseLinks(result) {
  if (!result || result.ok !== true) return 'Check failed';
  const counts = result.counts || {};
  const broken = counts.broken || 0;
  const unverified = counts.unverified || 0;
  const parts = [broken === 0 ? 'No broken links' : `${broken} broken`];
  if (unverified > 0) parts.push(`${unverified} unverified`);
  return parts.join(' \u00b7 ');
}

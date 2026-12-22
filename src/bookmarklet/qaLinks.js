/**
 * Link checker (QA pack, tool 6) — page links.
 *
 * Collects every http(s) anchor on the page, deduplicated, and asks the service
 * worker for a status. The page cannot read cross-origin statuses (opaque
 * responses have no status), which is why the network step lives in the
 * extension and not here.
 *
 * Depth-0 checks the links on the page you are reviewing. With a depth and a
 * base host, same-site pages are fetched so their links can be checked too —
 * cross-site links are checked but never followed, because crawling someone
 * else's site is not what a reviewer asked for.
 */

import { isOwnNode } from './qaDom.js';

const SKIP_SCHEME = /^(mailto:|tel:|javascript:|data:|blob:|sms:|#)/i;

export const LINK_RULE_BY_ID = new Map([
  ['broken', {
    label: 'Broken link',
    category: 'Link status',
    description: 'The link returned a 404, 410 or another missing-resource response.',
  }],
  ['server-error', {
    label: 'Server error',
    category: 'Link status',
    description: 'The server failed while answering the link (5xx).',
  }],
  ['rate-limited', {
    label: 'Rate-limited link',
    category: 'Link status',
    description: 'The server refused the check with 429 Too Many Requests.',
  }],
  ['unreachable', {
    label: 'Unreachable link',
    category: 'Link status',
    description: 'The request failed before any HTTP response arrived.',
  }],
  ['timeout', {
    label: 'Timed-out link',
    category: 'Link status',
    description: 'The link did not answer before the check timed out.',
  }],
  ['unverified', {
    label: 'Unverified link',
    category: 'Link status',
    description: 'The server requires sign-in (401 or 403), so the link could not be verified automatically.',
  }],
]);

export function collectPageLinks() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const seen = new Set();
  const links = [];

  document.querySelectorAll('a[href]').forEach((anchor) => {
    if (isOwnNode(anchor)) return;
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
      // Depth 2 by default (D51): follow same-site pages two hops out, page cap
      // 20. Cross-site links are checked at depth 0 but never followed.
      baseHost: window.location.hostname,
      depth: 2,
      pageCap: 20,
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
  const pages = result.pagesCrawled || 0;
  if (pages > 0) parts.push(`${pages} page${pages === 1 ? '' : 's'}`);
  return parts.join(' \u00b7 ');
}

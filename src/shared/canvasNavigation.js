import { normalizeUrl } from './urlNormalize.js';
import { toSafeHttpUrl } from './safeUrl.js';

/**
 * Which pages a canvas represents and which page "Open canvas" should load
 * (D97/D126).
 *
 * Both the personal launcher and the guest selector use this one rule:
 * selecting a canvas stays on the current page when that page is one of the
 * canvas's represented URLs; otherwise it opens the canvas's stored target URL
 * (falling back to its first recorded page).
 */
export function canvasPageUrls(entry) {
  const out = [];
  const add = (value) => {
    const safe = toSafeHttpUrl(value);
    if (!safe) return;
    const normalized = normalizeUrl(safe) || safe;
    if (!out.includes(normalized)) out.push(normalized);
  };
  if (!entry || typeof entry !== 'object') return out;
  add(entry.targetUrl);
  if (Array.isArray(entry.urls)) {
    entry.urls.forEach((item) => {
      if (typeof item === 'string') add(item);
      else if (item && typeof item.url === 'string') add(item.url);
    });
  }
  return out;
}

export function canvasDefaultPageUrl(entry) {
  const pages = canvasPageUrls(entry);
  return pages.length > 0 ? pages[0] : null;
}

export function pageIsInCanvas(entry, pageUrl) {
  if (!entry) return false;
  const target = normalizeUrl(pageUrl) || String(pageUrl || '');
  if (!target) return false;
  return canvasPageUrls(entry).some((url) => normalizeUrl(url) === target);
}

/**
 * Whether selecting this canvas should navigate the tab: only when the canvas
 * has a default page and the current page is not one of its represented pages.
 */
export function shouldOpenCanvasDefault(entry, pageUrl) {
  const target = canvasDefaultPageUrl(entry);
  if (!target) return null;
  if (pageIsInCanvas(entry, pageUrl)) return null;
  return target;
}

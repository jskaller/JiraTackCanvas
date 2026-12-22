/**
 * Missing assets (QA pack, tool 7).
 *
 * Pure DOM: asks the elements that already tried to load whether they have
 * anything to show. No requests are issued, so the only cost is the walk.
 *
 * "Still loading" is not "missing": a lazy image below the fold has
 * `complete === false`, and reporting it would be a false positive on every
 * long page.
 */

import { isOwnNode } from './qaDom.js';

const MEDIA_NO_SOURCE = 3;

export const MISSING_ASSET_RULE_BY_ID = new Map([
  ['image', {
    label: 'Missing image',
    category: 'Image',
    description: 'The image failed to load, so the element has no bitmap to show.',
  }],
  ['media', {
    label: 'Missing media',
    category: 'Media',
    description: 'The audio or video element failed to load or has no source.',
  }],
  ['stylesheet', {
    label: 'Missing stylesheet',
    category: 'Stylesheet',
    description: 'The stylesheet failed to load or was blocked by the page CSP.',
  }],
]);

function ruleFor(tag) {
  const name = String(tag || '').toLowerCase();
  if (name === 'img') return 'image';
  if (name === 'video' || name === 'audio') return 'media';
  if (name === 'link') return 'stylesheet';
  return 'image';
}

function filenameOf(url) {
  const raw = String(url || '');
  try {
    const base = typeof window !== 'undefined' && window.location && window.location.href
      ? window.location.href
      : 'https://example.invalid/';
    const parsed = new URL(raw, base);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
    return parsed.hostname || raw;
  } catch (e) {
    return raw;
  }
}

export function collectMissingAssets() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const findings = [];
  const seen = new Set();
  let scanned = 0;

  const report = (element, url, message) => {
    if (!url) return;
    const key = `${element.tagName.toLowerCase()}:${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    const tag = element.tagName.toLowerCase();
    findings.push({
      id: key,
      rule: ruleFor(tag),
      keyParts: [tag, url],
      url,
      filename: filenameOf(url),
      tag,
      message,
      severity: 'error',
    });
  };

  document.querySelectorAll('img').forEach((img) => {
    if (isOwnNode(img)) return;
    scanned += 1;
    // Not loaded yet (lazy, or still in flight) is not missing.
    if (!img.complete) return;
    if (img.naturalWidth > 0) return;
    report(img, img.currentSrc || img.getAttribute('src') || '', 'Image failed to load');
  });

  document.querySelectorAll('video, audio').forEach((media) => {
    scanned += 1;
    if (!media.error && media.networkState !== MEDIA_NO_SOURCE) return;
    const source = media.currentSrc
      || media.getAttribute('src')
      || (media.querySelector('source') && media.querySelector('source').getAttribute('src'))
      || '';
    report(media, source, 'Media failed to load');
  });

  document.querySelectorAll('link[rel~="stylesheet"]').forEach((link) => {
    scanned += 1;
    // A stylesheet that parsed has a sheet object; null means it failed or the
    // page's CSP blocked it. Both are worth reporting.
    if (link.sheet) return;
    report(link, link.getAttribute('href') || '', 'Stylesheet failed or was blocked');
  });

  return {
    ok: true,
    scanned,
    missing: findings.length,
    findings,
  };
}

export function summariseMissingAssets(result) {
  if (!result || result.ok !== true) return 'Could not scan assets';
  if (result.missing === 0) return 'No missing assets';
  return `${result.missing} missing`;
}

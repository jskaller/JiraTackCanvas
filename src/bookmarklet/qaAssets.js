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
    findings.push({
      id: key,
      url,
      tag: element.tagName.toLowerCase(),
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

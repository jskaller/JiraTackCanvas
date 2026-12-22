/**
 * Large asset identifier (QA pack, tool 13).
 *
 * Three cheap signals first: what the image is, how big it is drawn, and what it
 * weighs. Bytes come from resource timing when the browser exposes them (same
 * origin, or a server that sends Timing-Allow-Origin) and from a header probe
 * through the service worker otherwise.
 *
 * The expensive tier — actually re-encoding to prove a smaller file exists — is
 * deliberately absent: it needs a codec, and the first three tiers already name
 * the fix.
 */

import { isOwnNode } from './qaDom.js';

const MAX_ASSETS = 60;
const MIN_HEAVY_BYTES = 100 * 1024;

// Bytes per pixel above which an image is worth compressing, by format.
const HEAVY_BPP = { jpeg: 0.5, jpg: 0.5, png: 1.5, webp: 0.4, avif: 0.3 };

/**
 * Rule metadata shared with the findings view (D138).
 *
 * One asset can violate both rules; each (asset, rule) pair is its own
 * finding so the panel can group and triage them independently, the same way
 * an accessibility element can appear under more than one WCAG rule.
 */
export const LARGE_ASSET_RULE_BY_ID = new Map([
  ['oversized', {
    label: 'Oversized image',
    category: 'Dimensions',
    description: 'The file is served more than twice as wide as it is drawn, so visitors download pixels they never see.',
  }],
  ['heavy', {
    label: 'Heavy image file',
    category: 'File weight',
    description: 'The file is heavier than expected for its format and dimensions, so it slows the page down.',
  }],
]);

const RULE_ORDER = { oversized: 0, heavy: 1 };

function filenameOf(url) {
  const raw = String(url || '');
  try {
    const parsed = new URL(raw);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    if (last) return decodeURIComponent(last);
    return parsed.hostname || raw;
  } catch (e) {
    return raw;
  }
}

function cssEscape(value) {
  if (typeof window !== 'undefined' && window.CSS && typeof window.CSS.escape === 'function') {
    return window.CSS.escape(value);
  }
  return String(value).replace(/([^\w-])/g, '\\$1');
}

/**
 * A stable selector for the `<img>` actually scanned, so Large assets
 * findings can be located on the page like accessibility nodes (D139).
 * Prefers a unique id, then a full nth-of-type path; the asset URL stays the
 * displayed identifier while this locator lives in `evidence.selector`.
 */
function selectorOfElement(element) {
  if (!element || element.nodeType !== 1) return '';
  const doc = element.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const isUnique = (selector) => {
    if (!doc || typeof doc.querySelectorAll !== 'function') return false;
    try {
      const matches = doc.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === element;
    } catch (e) {
      return false;
    }
  };
  if (element.id) {
    const byId = `#${cssEscape(element.id)}`;
    if (isUnique(byId)) return byId;
  }
  const path = [];
  let node = element;
  for (let depth = 0; node && node.nodeType === 1 && depth < 80; depth += 1) {
    const tag = String(node.tagName || '').toLowerCase();
    if (!tag) break;
    if (node.id) {
      const ancestorId = `#${cssEscape(node.id)}`;
      if (isUnique(ancestorId)) {
        path.unshift(ancestorId);
        break;
      }
    }
    let segment = tag;
    const parent = node.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children || [])
        .filter((child) => child.tagName === node.tagName);
      if (siblings.length > 1) {
        segment += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
    }
    path.unshift(segment);
    if (!parent || tag === 'body') break;
    node = parent;
  }
  return path.join(' > ');
}

function formatOf(url, type) {
  const mime = /^image\/([a-z0-9.+-]+)/i.exec(type || '');
  if (mime) return mime[1].toLowerCase();
  const ext = /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(url || '');
  return ext ? ext[1].toLowerCase() : '';
}

function probeAssets(urls, timeoutMs = 60000) {
  return new Promise((resolve) => {
    if (!urls || urls.length === 0) {
      resolve({ ok: true, assets: [] });
      return;
    }
    const requestId = `asset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve({ ok: false, error: 'The asset probe timed out.' });
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'asset-probe-result') return;
      if (data.requestId !== requestId || settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data.result || { ok: false, error: 'No result from the extension.' });
    }

    window.addEventListener('message', onMessage);
    window.postMessage({ source: 'jiratack', type: 'asset-probe-request', requestId, urls }, '*');
  });
}

function timingSizes() {
  const sizes = new Map();
  try {
    performance.getEntriesByType('resource').forEach((entry) => {
      if (!entry || !entry.name) return;
      const bytes = Math.max(Number(entry.decodedBodySize) || 0, Number(entry.transferSize) || 0);
      if (bytes > 0) sizes.set(entry.name.split('#')[0], bytes);
    });
  } catch (e) {
    // No timing data: the probe covers it.
  }
  return sizes;
}

export async function collectLargeAssetIssues() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const dpr = window.devicePixelRatio || 1;
  const seen = new Set();
  const images = [];

  document.querySelectorAll('img').forEach((img) => {
    if (isOwnNode(img)) return;
    const url = (img.currentSrc || img.src || '').split('#')[0];
    if (!url || !/^https?:/i.test(url)) return;
    if (seen.has(url)) return;
    seen.add(url);
    const naturalWidth = img.naturalWidth || 0;
    const naturalHeight = img.naturalHeight || 0;
    if (naturalWidth === 0 || naturalHeight === 0) return; // not loaded
    const rect = img.getBoundingClientRect();
    images.push({
      url,
      naturalWidth,
      naturalHeight,
      renderedWidth: Math.round((rect.width || img.clientWidth || 0) * dpr),
      renderedCssWidth: Math.round(rect.width || img.clientWidth || 0),
      renderedCssHeight: Math.round(rect.height || img.clientHeight || 0),
      selector: selectorOfElement(img),
    });
  });

  if (images.length === 0) {
    return { ok: true, images: 0, findings: [], note: 'No loaded images to check.' };
  }

  const known = timingSizes();
  const unknown = images.filter((image) => !known.has(image.url)).map((image) => image.url).slice(0, MAX_ASSETS);
  const probe = unknown.length > 0 ? await probeAssets(unknown) : { ok: true, assets: [] };
  const probed = new Map();
  if (probe && probe.ok === true) {
    (probe.assets || []).forEach((asset) => {
      if (asset && asset.url) probed.set(asset.url, asset);
    });
  }

  const findings = [];
  images.slice(0, MAX_ASSETS).forEach((image) => {
    const asset = probed.get(image.url) || {};
    const bytes = known.get(image.url) || Number(asset.bytes) || 0;
    const format = formatOf(image.url, asset.type);
    const filename = filenameOf(image.url);
    const evidence = {
      filename,
      src: image.url,
      selector: image.selector || '',
      intrinsic: { width: image.naturalWidth, height: image.naturalHeight },
      rendered: { width: image.renderedCssWidth, height: image.renderedCssHeight },
      bytes,
    };
    const base = {
      url: image.url,
      target: `${image.naturalWidth}\u00d7${image.naturalHeight}`,
      severity: 'warning',
      bytes,
      format,
      evidence,
    };

    if (image.renderedWidth > 0 && image.naturalWidth > image.renderedWidth * 2) {
      const target = image.renderedCssWidth || Math.round(image.naturalWidth / 2);
      findings.push({
        ...base,
        id: `${image.url}#oversized`,
        rule: 'oversized',
        keyParts: [image.url, 'oversized'],
        message: `Drawn at ${image.renderedCssWidth}px but the file is ${image.naturalWidth}px wide`,
        fix: `Serve an image near ${Math.max(320, target)}px`,
      });
    }

    if (bytes > 0) {
      const pixels = image.naturalWidth * image.naturalHeight;
      const bpp = pixels > 0 ? bytes / pixels : 0;
      const threshold = HEAVY_BPP[format] || 0.6;
      if (bytes >= MIN_HEAVY_BYTES && bpp > threshold) {
        const kb = Math.round(bytes / 1024);
        findings.push({
          ...base,
          id: `${image.url}#heavy`,
          rule: 'heavy',
          keyParts: [image.url, 'heavy'],
          message: `${kb} KB at ${bpp.toFixed(2)} bytes/pixel`,
          fix: format === 'png'
            ? 'Compress it, or serve WebP/AVIF'
            : 'Compress it at a lower quality',
        });
      }
    }
  });

  findings.sort((a, b) => (
    (RULE_ORDER[a.rule] ?? 9) - (RULE_ORDER[b.rule] ?? 9)
    || (b.bytes || 0) - (a.bytes || 0)
    || String(a.url).localeCompare(String(b.url))
  ));

  return {
    ok: true,
    images: images.length,
    probed: probed.size,
    // `images` is already capped; each asset can raise at most the two rules
    // above, so the finding list stays bounded without dropping a whole rule.
    findings,
  };
}

export function summariseLargeAssets(result) {
  if (!result || result.ok !== true) return 'Could not scan';
  if (result.note) return 'No images to check';
  if (!result.findings || result.findings.length === 0) return 'No oversized assets';
  const count = result.findings.length;
  const rules = new Set(
    result.findings.map((finding) => finding && finding.rule).filter(Boolean),
  ).size;
  return `${count} ${count === 1 ? 'issue' : 'issues'} across ${rules} ${rules === 1 ? 'rule' : 'rules'}`;
}

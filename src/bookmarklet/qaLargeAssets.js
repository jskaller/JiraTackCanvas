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

  const findings = images.slice(0, MAX_ASSETS).map((image) => {
    const asset = probed.get(image.url) || {};
    const bytes = known.get(image.url) || Number(asset.bytes) || 0;
    const format = formatOf(image.url, asset.type);
    const reasons = [];
    const fixes = [];

    if (image.renderedWidth > 0 && image.naturalWidth > image.renderedWidth * 2) {
      const target = image.renderedCssWidth || Math.round(image.naturalWidth / 2);
      reasons.push(`drawn at ${image.renderedCssWidth}px but the file is ${image.naturalWidth}px wide`);
      fixes.push(`serve an image near ${Math.max(320, target)}px`);
    }

    if (bytes > 0) {
      const pixels = image.naturalWidth * image.naturalHeight;
      const bpp = pixels > 0 ? bytes / pixels : 0;
      const threshold = HEAVY_BPP[format] || 0.6;
      if (bytes >= MIN_HEAVY_BYTES && bpp > threshold) {
        const kb = Math.round(bytes / 1024);
        reasons.push(`${kb} KB at ${bpp.toFixed(2)} bytes/pixel`);
        fixes.push(format === 'png' ? 'compress it, or serve WebP/AVIF' : 'compress it at a lower quality');
      }
    }

    if (reasons.length === 0) return null;
    return {
      id: image.url,
      url: image.url,
      message: `${reasons.join('; ')}`,
      target: `${image.naturalWidth}\u00d7${image.naturalHeight}`,
      fix: fixes.join('; '),
      severity: 'warning',
      bytes,
      format,
    };
  }).filter(Boolean);

  findings.sort((a, b) => (b.bytes || 0) - (a.bytes || 0));

  return {
    ok: true,
    images: images.length,
    probed: probed.size,
    findings: findings.slice(0, MAX_ASSETS),
  };
}

export function summariseLargeAssets(result) {
  if (!result || result.ok !== true) return 'Could not scan';
  if (result.note) return 'No images to check';
  if (!result.findings || result.findings.length === 0) return 'No oversized assets';
  return `${result.findings.length} to fix`;
}

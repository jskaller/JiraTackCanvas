/**
 * Style guide checker (QA pack, tool 14).
 *
 * Brand consistency, not accessibility: contrast is axe's job. This compares the
 * colours, font families and type sizes a page actually renders against the
 * design tokens the page declares on `:root`.
 *
 * Using the page's own tokens means no configuration is needed for the first
 * version. An explicit per-canvas guide — a pasted `:root` block or a list from
 * the design system — is the next step, because a page can declare no tokens at
 * all or declare a subset of the brand.
 */

import { isOwnNode } from './qaDom.js';
const MAX_ELEMENTS = 2500;
const MAX_FINDINGS = 120;

export const STYLE_GUIDE_RULE_BY_ID = new Map([
  ['colour', {
    label: 'Colour outside the style guide',
    category: 'Colour',
    description: 'Text and background colours should come from the canvas style guide.',
  }],
  ['font', {
    label: 'Font outside the style guide',
    category: 'Typography',
    description: 'Font families should come from the canvas style guide.',
  }],
  ['size', {
    label: 'Font size outside the style guide',
    category: 'Typography',
    description: 'Font sizes should come from the canvas style guide.',
  }],
]);

const COLOUR_TOKEN = /(color|colour|bg|background|surface|border|text|fill|stroke|shadow)/i;
const FONT_TOKEN = /font/i;

function parseCssColour(value) {
  const input = String(value || '').trim();
  if (!input || input === 'transparent' || input === 'currentcolor') return null;

  const rgb = /^rgba?\(([^)]+)\)$/i.exec(input);
  if (rgb) {
    const parts = rgb[1].split(',').map((part) => part.trim());
    if (parts.length < 3) return null;
    const r = Number(parts[0]);
    const g = Number(parts[1]);
    const b = Number(parts[2]);
    const a = parts.length > 3 ? Number(parts[3]) : 1;
    if (![r, g, b].every(Number.isFinite)) return null;
    if (!Number.isFinite(a) || a === 0) return null;
    return `rgb(${r}, ${g}, ${b})`;
  }

  const hex = /^#([0-9a-f]{3,8})$/i.exec(input);
  if (hex) {
    let body = hex[1];
    if (body.length === 3 || body.length === 4) {
      body = body.split('').map((ch) => ch + ch).join('');
    }
    if (body.length !== 6 && body.length !== 8) return null;
    const r = parseInt(body.slice(0, 2), 16);
    const g = parseInt(body.slice(2, 4), 16);
    const b = parseInt(body.slice(4, 6), 16);
    const a = body.length === 8 ? parseInt(body.slice(6, 8), 16) / 255 : 1;
    if (a === 0) return null;
    return `rgb(${r}, ${g}, ${b})`;
  }

  return null;
}

function firstFamily(stack) {
  return String(stack || '')
    .split(',')[0]
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase();
}

/** Tokens the page declares on :root. */
export function readDeclaredTokens() {
  const colours = new Set();
  const fonts = new Set();
  const sizes = new Set();

  if (typeof window === 'undefined' || !document.documentElement) {
    return { colours, fonts, sizes };
  }

  const computed = getComputedStyle(document.documentElement);
  const names = [];
  for (let index = 0; index < computed.length; index += 1) {
    const name = computed[index];
    if (name && name.indexOf('--') === 0) names.push(name);
  }

  names.forEach((name) => {
    const value = String(computed.getPropertyValue(name) || '').trim();
    if (!value) return;

    if (COLOUR_TOKEN.test(name)) {
      const colour = parseCssColour(value);
      if (colour) colours.add(colour);
    }
    if (FONT_TOKEN.test(name)) {
      if (/,/.test(value) || /["']/.test(value)) {
        const family = firstFamily(value);
        if (family) fonts.add(family);
      }
      const size = /^(\d+(?:\.\d+)?)px$/.exec(value);
      if (size) sizes.add(`${Number(size[1])}px`);
    }
  });

  return { colours, fonts, sizes };
}

function elementLabel(element) {
  if (!element) return 'element';
  const tag = element.tagName.toLowerCase();
  if (element.id) return `${tag}#${element.id}`;
  const cls = String(element.className || '').trim().split(/\s+/)[0];
  return cls ? `${tag}.${cls}` : tag;
}

export function collectStyleGuideIssues(configured) {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const declared = readDeclaredTokens();

  // A canvas-level guide wins when it exists; otherwise the page's own tokens
  // stand in, so the tool works before anyone configures it.
  const configuredColours = Array.isArray(configured && configured.colours) ? configured.colours : [];
  const configuredFonts = Array.isArray(configured && configured.fonts) ? configured.fonts : [];
  const useConfigured = configuredColours.length > 0 || configuredFonts.length > 0;

  const guide = {
    colours: new Set(
      (useConfigured ? configuredColours : Array.from(declared.colours))
        .map(parseCssColour)
        .filter(Boolean),
    ),
    fonts: new Set(
      (useConfigured ? configuredFonts : Array.from(declared.fonts))
        .map(firstFamily)
        .filter(Boolean),
    ),
    sizes: useConfigured ? new Set() : declared.sizes,
  };
  const source = useConfigured ? 'canvas' : 'tokens';

  if (guide.colours.size === 0 && guide.fonts.size === 0) {
    return {
      ok: true,
      source,
      declared: { colours: 0, fonts: 0, sizes: 0 },
      findings: [],
      note: useConfigured
        ? 'The canvas style guide has no usable colours or fonts.'
        : 'This page declares no design tokens on :root.',
    };
  }

  const seen = new Map();
  let scanned = 0;

  const record = (kind, value, label, element) => {
    if (!value) return;
    const key = `${kind}:${value}`;
    if (!seen.has(key)) {
      seen.set(key, {
        id: key,
        kind,
        value,
        label,
        target: elementLabel(element),
        count: 0,
      });
    }
    const entry = seen.get(key);
    entry.count += 1;
  };

  const elements = document.body ? document.body.querySelectorAll('*') : [];
  for (let index = 0; index < elements.length && scanned < MAX_ELEMENTS; index += 1) {
    const element = elements[index];
    if (isOwnNode(element)) continue;
    scanned += 1;
    let computed;
    try {
      computed = getComputedStyle(element);
    } catch (e) {
      continue;
    }

    const textColour = parseCssColour(computed.color);
    if (textColour && !guide.colours.has(textColour)) {
      record('colour', textColour, 'Text colour', element);
    }
    const background = parseCssColour(computed.backgroundColor);
    if (background && !guide.colours.has(background)) {
      record('colour', background, 'Background', element);
    }

    if (guide.fonts.size > 0) {
      const family = firstFamily(computed.fontFamily);
      if (family && !guide.fonts.has(family)) {
        record('font', family, 'Font', element);
      }
    }

    if (guide.sizes.size > 0 && computed.fontSize && !guide.sizes.has(computed.fontSize)) {
      record('size', computed.fontSize, 'Font size', element);
    }
  }

  const findings = Array.from(seen.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_FINDINGS)
    .map((entry) => ({
      id: entry.id,
      rule: entry.kind,
      keyParts: [entry.kind, entry.value],
      label: entry.label,
      message: `${entry.label} ${entry.value} is not in the style guide (${entry.count} ${entry.count === 1 ? 'element' : 'elements'})`,
      target: entry.target,
      severity: 'warning',
      value: entry.value,
      count: entry.count,
    }));

  return {
    ok: true,
    source,
    declared: {
      colours: guide.colours.size,
      fonts: guide.fonts.size,
      sizes: guide.sizes.size,
    },
    scanned,
    findings,
  };
}

export function summariseStyleGuide(result) {
  if (!result || result.ok !== true) return 'Could not scan';
  if (result.note) return 'No tokens declared';
  if (!result.findings || result.findings.length === 0) return 'Matches the guide';
  return `${result.findings.length} outside the guide`;
}

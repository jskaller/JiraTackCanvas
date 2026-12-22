/**
 * Page hygiene (QA pack, tool 15).
 *
 * The browser has already repaired the HTML by the time the DOM exists, so true
 * syntax validation is impossible from here. What can be checked is the residue
 * that survives parsing: duplicate ids, skipped heading levels, deprecated
 * tags, handler attributes, unlabelled fields and anchors that point at nothing.
 *
 * Every rule names the element it is about, because "12 issues" without a
 * target is not actionable.
 */

import { isOwnNode } from './qaDom.js';

const DEPRECATED_TAGS = ['center', 'font', 'marquee', 'blink', 'big', 'strike', 'tt'];

const HANDLER_ATTRIBUTES = [
  'onclick', 'onchange', 'oninput', 'onsubmit', 'onload', 'onerror',
  'onmouseover', 'onmouseout', 'onfocus', 'onblur', 'onkeydown', 'onkeyup',
];

const SKIP_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image']);

export const HYGIENE_RULE_BY_ID = new Map([
  ['lang', {
    label: 'Missing page language',
    category: 'Document',
    description: 'The html element should declare a lang attribute for assistive technology and translation.',
  }],
  ['duplicate-id', {
    label: 'Duplicate id',
    category: 'Document',
    description: 'id values must be unique so labels, anchors and scripts target one element.',
  }],
  ['heading-order', {
    label: 'Skipped heading level',
    category: 'Structure',
    description: 'Headings should descend one level at a time so the page outline is navigable.',
  }],
  ['deprecated-tag', {
    label: 'Deprecated element',
    category: 'Markup',
    description: 'Deprecated HTML elements should be replaced with current markup and CSS.',
  }],
  ['inline-handler', {
    label: 'Inline event handler',
    category: 'Markup',
    description: 'Event handler attributes mix behaviour into markup and are easily blocked by CSP.',
  }],
  ['javascript-href', {
    label: 'javascript: link',
    category: 'Links',
    description: 'Links should point at a real URL rather than run script.',
  }],
  ['unlabelled-field', {
    label: 'Unlabelled form field',
    category: 'Forms',
    description: 'Every input, select and textarea needs a programmatic label.',
  }],
  ['broken-anchor', {
    label: 'Broken in-page anchor',
    category: 'Links',
    description: 'The fragment target does not exist on this page.',
  }],
]);

function describe(element) {
  if (!element) return 'document';
  const tag = element.tagName ? element.tagName.toLowerCase() : 'node';
  const id = element.id ? `#${element.id}` : '';
  const name = element.getAttribute && element.getAttribute('name')
    ? `[name="${element.getAttribute('name')}"]`
    : '';
  return `${tag}${id}${name}`;
}

export function collectHygieneIssues() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const findings = [];
  let scanned = 0;

  const add = (rule, message, target, severity) => {
    findings.push({
      id: `${rule}:${target}:${findings.length}`,
      rule,
      message,
      target,
      severity: severity || 'warning',
    });
  };

  // 1. Missing language on the document.
  if (!document.documentElement.getAttribute('lang')) {
    add('lang', '<html> has no lang attribute', 'html', 'error');
  }

  // 2. Duplicate ids.
  const idCounts = new Map();
  document.querySelectorAll('[id]').forEach((element) => {
    if (isOwnNode(element)) return;
    scanned += 1;
    const id = element.id;
    if (!id) return;
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
  });
  idCounts.forEach((count, id) => {
    if (count > 1) add('duplicate-id', `id "${id}" is used ${count} times`, `#${id}`, 'error');
  });

  // 3. Heading order: a skipped level makes the outline unusable.
  let previousLevel = 0;
  document.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((heading) => {
    if (isOwnNode(heading)) return;
    scanned += 1;
    const level = Number(heading.tagName.slice(1));
    if (previousLevel > 0 && level > previousLevel + 1) {
      add(
        'heading-order',
        `${heading.tagName.toLowerCase()} skips from h${previousLevel}`,
        describe(heading),
      );
    }
    previousLevel = level;
  });

  // 4. Deprecated elements.
  document.querySelectorAll(DEPRECATED_TAGS.join(',')).forEach((element) => {
    if (isOwnNode(element)) return;
    scanned += 1;
    add(
      'deprecated-tag',
      `<${element.tagName.toLowerCase()}> is deprecated`,
      describe(element),
      'error',
    );
  });

  // 5. Inline event handlers.
  HANDLER_ATTRIBUTES.forEach((attribute) => {
    document.querySelectorAll(`[${attribute}]`).forEach((element) => {
      if (isOwnNode(element)) return;
      scanned += 1;
      add('inline-handler', `${attribute} attribute on ${describe(element)}`, describe(element));
    });
  });

  // 6. javascript: links.
  document.querySelectorAll('a[href]').forEach((anchor) => {
    if (isOwnNode(anchor)) return;
    scanned += 1;
    const href = (anchor.getAttribute('href') || '').trim();
    if (/^javascript:/i.test(href)) {
      add('javascript-href', 'link uses a javascript: URL', (anchor.textContent || '').trim().slice(0, 60) || 'a');
    }
  });

  // 7. Form fields with no accessible name.
  document.querySelectorAll('input, select, textarea').forEach((field) => {
    if (isOwnNode(field)) return;
    scanned += 1;
    const type = (field.getAttribute('type') || '').toLowerCase();
    if (field.tagName.toLowerCase() === 'input' && SKIP_INPUT_TYPES.has(type)) return;
    if (field.getAttribute('aria-label') || field.getAttribute('aria-labelledby') || field.getAttribute('title')) return;
    if (field.closest('label')) return;
    if (field.id && document.querySelector(`label[for="${CSS.escape(field.id)}"]`)) return;
    add('unlabelled-field', `${describe(field)} has no label`, describe(field), 'error');
  });

  // 8. In-page anchors that point at nothing.
  document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
    if (isOwnNode(anchor)) return;
    scanned += 1;
    const href = anchor.getAttribute('href') || '';
    const target = href.slice(1);
    if (!target || target === 'top') return;
    if (document.getElementById(target)) return;
    if (document.getElementsByName(target).length > 0) return;
    add('broken-anchor', `#${target} does not exist on this page`, describe(anchor));
  });

  return { ok: true, scanned, findings };
}

export function summariseHygiene(result) {
  if (!result || result.ok !== true) return 'Could not scan';
  if (!result.findings || result.findings.length === 0) return 'No issues';
  return `${result.findings.length} ${result.findings.length === 1 ? 'issue' : 'issues'}`;
}

/**
 * Common grammar mistakes (QA pack, tool 2).
 *
 * Rule-based, no engine and no dependency: every rule here is one a careful
 * editor would agree with, and each names the snippet and a suggestion. Rules
 * that need real parsing (its/it's, subject–verb agreement) are deliberately
 * absent — a wrong flag costs more trust than a missed one.
 *
 * Spelling is a separate tool: it needs a dictionary and is not bundled here.
 */

import { isOwnNode } from './qaDom.js';
const BLOCK_SELECTOR = 'p, li, blockquote, dd, figcaption, td, h1, h2, h3, h4, h5, h6';

const RULES = [
  {
    id: 'repeated-word',
    pattern: /\b([A-Za-z]{2,})\s+\1\b/gi,
    message: (match) => `Repeated word: "${match}"`,
  },
  {
    id: 'double-space',
    pattern: /[^\s] {2,}[^\s]/g,
    message: () => 'Double space between words',
  },
  {
    id: 'missing-space-after-punctuation',
    pattern: /[.!?][A-Za-z]/g,
    message: (match) => `Missing space after "${match[0]}"`,
  },
  {
    id: 'could-of',
    pattern: /\b(should|could|would|must)\s+of\b/gi,
    message: (match) => `"${match}" should be "${match.split(/\s+/)[0]} have"`,
  },
  {
    id: 'alot',
    pattern: /\balot\b/gi,
    message: () => '"alot" should be "a lot"',
  },
  {
    id: 'your-welcome',
    pattern: /\byour\s+welcome\b/gi,
    message: () => '"your welcome" should be "you\u2019re welcome"',
  },
  {
    id: 'their-is',
    pattern: /\btheir\s+(is|are|was|were)\b/gi,
    message: (match) => `"${match}" should start with "there"`,
  },
  {
    id: 'a-vowel',
    // "a user"/"a university" are correct, so "u" is excluded.
    pattern: /\ba\s+([aeio][a-z]+)\b/g,
    message: (match, groups) => `"${match}" should be "an ${groups[0]}"`,
  },
  {
    id: 'an-consonant',
    pattern: /\ban\s+([bcdfgjklmnpqrstvwxyz][a-z]+)\b/g,
    message: (match, groups) => `"${match}" should be "a ${groups[0]}"`,
  },
];

function snippet(text, index, length) {
  const start = Math.max(0, index - 24);
  const end = Math.min(text.length, index + length + 24);
  return `${start > 0 ? '\u2026' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '\u2026' : ''}`;
}

function label(element) {
  const tag = element.tagName.toLowerCase();
  if (element.id) return `${tag}#${element.id}`;
  const cls = String(element.className || '').trim().split(/\s+/)[0];
  return cls ? `${tag}.${cls}` : tag;
}

export function lintText(text) {
  const issues = [];
  const source = String(text || '');
  if (!source) return issues;

  RULES.forEach((rule) => {
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match = pattern.exec(source);
    let guard = 0;
    while (match && guard < 20) {
      guard += 1;
      issues.push({
        id: `${rule.id}:${issues.length}`,
        rule: rule.id,
        message: rule.message(match[0], match.slice(1)),
        snippet: snippet(source, match.index, match[0].length),
      });
      match = pattern.exec(source);
    }
  });

  return issues;
}

export function collectGrammarIssues() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const findings = [];
  let scanned = 0;

  const blocks = document.body ? document.body.querySelectorAll(BLOCK_SELECTOR) : [];
  blocks.forEach((element) => {
    if (isOwnNode(element)) return;
    const text = (element.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 12) return;
    scanned += 1;
    lintText(text).forEach((issue) => {
      findings.push({
        id: issue.id,
        message: issue.message,
        target: label(element),
        snippet: issue.snippet,
        severity: 'warning',
      });
    });
  });

  return {
    ok: true,
    blocks: scanned,
    findings: findings.slice(0, 150),
  };
}

export function summariseGrammar(result) {
  if (!result || result.ok !== true) return 'Could not scan';
  if (!result.findings || result.findings.length === 0) return 'No issues';
  return `${result.findings.length} ${result.findings.length === 1 ? 'issue' : 'issues'}`;
}

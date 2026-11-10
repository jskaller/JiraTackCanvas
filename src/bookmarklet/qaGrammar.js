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

import { makeFinding, sentenceAround, textFindingParts } from './qaFindings.js';
import { collectTextBlocks } from './qaText.js';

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
        matched: match[0],
        index: match.index,
        length: match[0].length,
      });
      match = pattern.exec(source);
    }
  });

  return issues;
}

/**
 * Identity is (sentence, matched phrase), like spelling's (sentence, word), so
 * a stet survives an edit elsewhere in the block and a reworded sentence
 * re-flags. Evidence carries the same sentence the ticket body will quote.
 */
export function buildFindings(blocks) {
  const findings = [];

  (blocks || []).forEach((block) => {
    const text = String(block.text || '');
    lintText(text).forEach((issue) => {
      const parts = textFindingParts(text, issue.index, issue.length, issue.matched);
      findings.push(makeFinding('grammar', {
        rule: issue.rule,
        severity: 'warning',
        target: block.label,
        message: issue.message,
        keyParts: parts,
        evidence: {
          matched: issue.matched,
          sentence: sentenceAround(text, issue.index, issue.length),
        },
      }));
    });
  });

  return findings;
}

export function collectGrammarIssues() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const blocks = collectTextBlocks();
  if (blocks.length === 0) {
    return { ok: true, blocks: 0, findings: [], note: 'No text to check.' };
  }

  return {
    ok: true,
    blocks: blocks.length,
    selection: blocks.length === 1 && blocks[0].selection === true,
    findings: buildFindings(blocks).slice(0, 150),
  };
}

export function summariseGrammar(result) {
  if (!result || result.ok !== true) return 'Could not scan';
  if (result.note) return 'No text to check';
  if (!result.findings || result.findings.length === 0) return 'No issues';
  const prefix = result.selection ? 'Selection: ' : '';
  return `${prefix}${result.findings.length} ${result.findings.length === 1 ? 'issue' : 'issues'}`;
}

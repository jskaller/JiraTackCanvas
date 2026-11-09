/**
 * Readability (QA pack, tool 3).
 *
 * Flesch reading ease and Flesch–Kincaid grade over the page's prose blocks.
 * Pure maths on text the browser already has: no requests, no dependency.
 *
 * Readability is a quality signal, not a defect, so nothing is reported unless a
 * block is genuinely hard (grade 14+, or reading ease under 40). A page of short
 * marketing lines should come back clean, or the tool teaches people to ignore it.
 */

import { isOwnNode } from './qaDom.js';
const HARD_GRADE = 14;
const HARD_EASE = 40;
const MAX_FINDINGS = 40;
const BLOCK_SELECTOR = 'p, li, blockquote, dd, figcaption, h1, h2, h3, h4, h5, h6';

function countSyllables(word) {
  const clean = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!clean) return 0;
  if (clean.length <= 3) return 1;
  const stripped = clean.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '');
  const groups = stripped.match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

function splitSentences(text) {
  return String(text || '')
    .split(/[.!?]+(?=\s|$)/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function words(text) {
  return String(text || '').split(/\s+/).filter((word) => /[a-z0-9]/i.test(word));
}

export function measureReadability(text) {
  const sentenceList = splitSentences(text);
  const wordList = words(text);
  const sentenceCount = Math.max(1, sentenceList.length);
  const wordCount = wordList.length;
  if (wordCount === 0) return null;

  const syllables = wordList.reduce((total, word) => total + countSyllables(word), 0);
  const wordsPerSentence = wordCount / sentenceCount;
  const syllablesPerWord = syllables / wordCount;

  return {
    words: wordCount,
    sentences: sentenceList.length,
    readingEase: 206.835 - (1.015 * wordsPerSentence) - (84.6 * syllablesPerWord),
    grade: (0.39 * wordsPerSentence) + (11.8 * syllablesPerWord) - 15.59,
  };
}

function label(element) {
  const tag = element.tagName.toLowerCase();
  if (element.id) return `${tag}#${element.id}`;
  const cls = String(element.className || '').trim().split(/\s+/)[0];
  return cls ? `${tag}.${cls}` : tag;
}

export function collectReadabilityIssues() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const blocks = [];
  const findings = [];

  (document.body ? document.body.querySelectorAll(BLOCK_SELECTOR) : []).forEach((element) => {
    if (isOwnNode(element)) return;
    const text = (element.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 80) return; // too short to be meaningful
    const metrics = measureReadability(text);
    if (!metrics) return;
    blocks.push(metrics);

    if (metrics.grade >= HARD_GRADE || metrics.readingEase < HARD_EASE) {
      findings.push({
        id: `${label(element)}:${findings.length}`,
        message: `Hard to read: grade ${metrics.grade.toFixed(1)}, ease ${Math.round(metrics.readingEase)}`,
        target: label(element),
        severity: 'warning',
        words: metrics.words,
      });
    }
  });

  if (blocks.length === 0) {
    return { ok: true, note: 'No prose blocks long enough to measure.', findings: [] };
  }

  const totalWords = blocks.reduce((sum, block) => sum + block.words, 0);
  const weighted = (key) => blocks.reduce((sum, block) => sum + (block[key] * block.words), 0) / totalWords;

  return {
    ok: true,
    blocks: blocks.length,
    words: totalWords,
    readingEase: weighted('readingEase'),
    grade: weighted('grade'),
    findings: findings.slice(0, MAX_FINDINGS),
  };
}

export function summariseReadability(result) {
  if (!result || result.ok !== true) return 'Could not measure';
  if (result.note) return 'Nothing to measure';
  if (!result.findings || result.findings.length === 0) {
    return `Grade ${result.grade.toFixed(1)} \u00b7 no hard blocks`;
  }
  return `Grade ${result.grade.toFixed(1)} \u00b7 ${result.findings.length} hard`;
}

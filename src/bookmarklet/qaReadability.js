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

import { makeFinding } from './qaFindings.js';
import { collectTextBlocks } from './qaText.js';

const HARD_GRADE = 14;
const HARD_EASE = 40;
const MAX_FINDINGS = 40;

export const READABILITY_RULE_BY_ID = new Map([
  ['hard-block', {
    label: 'Hard-to-read block',
    category: 'Reading ease',
    description: 'The block is below the reading-ease target or above the grade threshold.',
  }],
]);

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

/**
 * The worst sentence in a block, so the ticket quotes prose rather than a score.
 * Sentences under five words are skipped: one long word cannot make a sentence
 * unreadable on its own, and short lines otherwise dominate.
 */
export function worstSentence(text) {
  const sentences = splitSentences(text)
    .map((sentence) => ({ sentence, metrics: measureReadability(sentence) }))
    .filter((entry) => entry.metrics && entry.metrics.words >= 5);
  if (sentences.length === 0) {
    const trimmed = String(text || '').trim();
    return trimmed ? { sentence: trimmed.slice(0, 240), grade: null, ease: null } : null;
  }
  const worst = sentences.reduce((best, entry) => (entry.metrics.grade > best.metrics.grade ? entry : best));
  return {
    sentence: worst.sentence,
    grade: worst.metrics.grade,
    ease: worst.metrics.readingEase,
  };
}

/**
 * Identity is (block, opening sentence). Readability is a property of the block,
 * so the reviewer is stetting "this block reads acceptably despite the score",
 * not a number: the stet survives edits further down the paragraph, and a block
 * whose opening is rewritten is a different block.
 */
export function buildFindings(blocks) {
  const findings = [];

  (blocks || []).forEach((block) => {
    const metrics = measureReadability(block.text);
    if (!metrics) return;
    if (metrics.grade < HARD_GRADE && metrics.readingEase >= HARD_EASE) return;

    const worst = worstSentence(block.text);
    const opening = splitSentences(block.text)[0] || String(block.text).slice(0, 160);
    findings.push(makeFinding('readability', {
      rule: 'hard-block',
      severity: 'warning',
      target: block.label,
      message: `Hard to read: grade ${metrics.grade.toFixed(1)}, ease ${Math.round(metrics.readingEase)}`,
      keyParts: [block.label, opening],
      evidence: {
        grade: Number(metrics.grade.toFixed(1)),
        ease: Math.round(metrics.readingEase),
        words: metrics.words,
        sentence: worst ? worst.sentence : '',
        sentenceGrade: worst && worst.grade !== null ? Number(worst.grade.toFixed(1)) : null,
      },
    }));
  });

  return findings;
}

export function collectReadabilityIssues() {
  if (typeof document === 'undefined') {
    return { ok: false, error: 'No document to scan' };
  }

  const blocks = collectTextBlocks({ minLength: 80 });
  if (blocks.length === 0) {
    return { ok: true, note: 'No prose blocks long enough to measure.', findings: [] };
  }

  const measured = blocks
    .map((block) => ({ block, metrics: measureReadability(block.text) }))
    .filter((entry) => entry.metrics);
  if (measured.length === 0) {
    return { ok: true, note: 'No prose blocks long enough to measure.', findings: [] };
  }

  const totalWords = measured.reduce((sum, entry) => sum + entry.metrics.words, 0);
  const weighted = (key) => measured.reduce(
    (sum, entry) => sum + (entry.metrics[key] * entry.metrics.words),
    0,
  ) / totalWords;

  return {
    ok: true,
    blocks: measured.length,
    selection: blocks.length === 1 && blocks[0].selection === true,
    words: totalWords,
    readingEase: weighted('readingEase'),
    grade: weighted('grade'),
    findings: buildFindings(blocks).slice(0, MAX_FINDINGS),
  };
}

export function summariseReadability(result) {
  if (!result || result.ok !== true) return 'Could not measure';
  if (result.note) return 'Nothing to measure';
  if (typeof result.grade !== 'number') return 'Measured';
  const prefix = result.selection ? 'Selection: ' : '';
  if (!result.findings || result.findings.length === 0) {
    return `${prefix}Grade ${result.grade.toFixed(1)} \u00b7 no hard blocks`;
  }
  return `${prefix}Grade ${result.grade.toFixed(1)} \u00b7 ${result.findings.length} hard`;
}

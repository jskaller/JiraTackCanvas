/**
 * Common grammar mistakes (QA pack, tool 2; D134).
 *
 * High-confidence rules only: every finding names the snippet and, where one
 * exists, the suggested correction. Part-of-speech context comes from
 * `compromise` solely for the handful of homophone rules where a bare word list
 * would be wrong more often than right. Style rules live in the same tool but
 * are deliberately a separate, later pass so grammar stays predictable.
 *
 * Spelling is a separate tool: it needs a dictionary and is not bundled here.
 */

import nlp from 'compromise/two';
import { GRAMMAR_RULE_BY_ID } from '../shared/qaGrammarRules.js';
import { makeFinding, sentenceAround, textFindingParts } from './qaFindings.js';
import { collectTextBlocks } from './qaText.js';

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'vs', 'etc', 'inc', 'ltd', 'co',
  'st', 'no', 'fig', 'approx', 'e.g', 'i.e', 'a.m', 'p.m', 'u.s', 'u.k', 'ph.d',
]);

const CONTRACTIONS = new Map([
  ['dont', "don't"],
  ['cant', "can't"],
  ['wont', "won't"],
  ['didnt', "didn't"],
  ['doesnt', "doesn't"],
  ['isnt', "isn't"],
  ['arent', "aren't"],
  ['wasnt', "wasn't"],
  ['werent', "weren't"],
  ['havent', "haven't"],
  ['hasnt', "hasn't"],
  ['hadnt', "hadn't"],
  ['couldnt', "couldn't"],
  ['shouldnt', "shouldn't"],
  ['wouldnt', "wouldn't"],
  ['mustnt', "mustn't"],
  ['youre', "you're"],
  ['theyre', "they're"],
  ['weve', "we've"],
  ['ive', "I've"],
]);

const COMPOUNDS = new Map([
  ['aswell', 'as well'],
  ['atleast', 'at least'],
  ['infact', 'in fact'],
  ['incase', 'in case'],
  ['everytime', 'every time'],
  ['eachother', 'each other'],
  ['noone', 'no one'],
  ['eventhough', 'even though'],
  ['aslong', 'as long'],
  ['inspite', 'in spite'],
]);

const CONFUSED_PHRASES = [
  ['for all intensive purposes', 'for all intents and purposes'],
  ['case and point', 'case in point'],
  ['nip it in the butt', 'nip it in the bud'],
  ['on accident', 'by accident'],
  ['could care less', "couldn't care less"],
  ['take it for granite', 'take it for granted'],
  ['escape goat', 'scapegoat'],
  ['baited breath', 'bated breath'],
  ['deep-seeded', 'deep-seated'],
  ['one in the same', 'one and the same'],
  ['free reign', 'free rein'],
  ['peak my interest', 'pique my interest'],
  ['peaked my interest', 'piqued my interest'],
];

// Words that look vowel-initial but start with a consonant sound ("a user"),
// plus consonant-initial words that start with a vowel sound ("an hour").
const A_VOWEL_EXCEPTIONS = new Set([
  'university', 'universities', 'user', 'users', 'uniform', 'uniforms', 'unique',
  'unit', 'units', 'united', 'universal', 'universe', 'unison', 'unify', 'unicorn',
  'unilateral', 'union', 'unions', 'useful', 'usefulness', 'usual', 'usually',
  'utility', 'utilities', 'utensil', 'utensils', 'utopia', 'ukulele', 'uranium',
  'euro', 'euros', 'european', 'eulogy', 'ewe', 'ewes', 'one', 'once', 'ouija',
  'ubiquitous', 'unanimous',
]);
const AN_CONSONANT_EXCEPTIONS = new Set([
  'hour', 'hours', 'hourly', 'honest', 'honestly', 'honesty', 'honor', 'honors',
  'honour', 'honours', 'honorable', 'honourable', 'heir', 'heirs', 'herb', 'herbs',
  'homage',
]);

/**
 * Reconstruct the dotted token around a full stop and decide whether the stop
 * is an abbreviation/initialism stop rather than a sentence boundary.
 *
 * Dotted abbreviations are structurally shaped: `M.D.`, `Ph.D.`, `U.S.News`
 * and `J.K.` have short initial/initialism segments, while real glued
 * sentences (`One.Two`) have ordinary word segments. Checking the whole token
 * rather than only the characters immediately before the dot is what keeps
 * credentials and institution names out of the findings.
 */
function isAbbreviationDot(text, dotIndex) {
  let start = dotIndex;
  while (start > 0 && /[A-Za-z0-9.'\u2019-]/.test(text[start - 1])) start -= 1;
  let end = dotIndex + 1;
  while (end < text.length && /[A-Za-z0-9.'\u2019-]/.test(text[end])) end += 1;
  const token = text.slice(start, end).replace(/[.'\u2019-]+$/g, '');
  if (!token) return false;
  const segments = token.split('.').filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  if (!segments.every((segment) => /^[A-Za-z]+$/.test(segment))) return false;
  if (ABBREVIATIONS.has(token.toLowerCase())) return true;
  if (segments.length === 1) {
    const only = segments[0];
    if (ABBREVIATIONS.has(only.toLowerCase())) return true;
    if (only.length === 1 && only === only.toUpperCase()) return true;
    return false;
  }
  const dotInToken = dotIndex - start;
  const before = token.slice(0, Math.max(0, Math.min(token.length, dotInToken)));
  const after = token.slice(Math.max(0, Math.min(token.length, dotIndex - start + 1)));
  const leftParts = before.split('.').filter(Boolean);
  const rightParts = after.split('.').filter(Boolean);
  const left = leftParts[leftParts.length - 1] || '';
  const right = rightParts[0] || '';
  if (left.length === 1) return true;
  if (ABBREVIATIONS.has(left.toLowerCase())) return true;
  if (right.length === 1 && left.length <= 2) return true;
  // `U.S.News` and similar initialism prefixes: an earlier single-letter
  // segment before the current dot marks the whole token as an abbreviation.
  if (leftParts.length > 0 && leftParts.every((part) => part.length <= 1)) return true;
  return false;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchCase(original, replacement) {
  const source = String(original || '');
  const target = String(replacement || '');
  if (!target) return target;
  if (source === source.toUpperCase() && source !== source.toLowerCase()) return target.toUpperCase();
  if (source[0] === source[0].toUpperCase() && source[0] !== source[0].toLowerCase()) {
    return target[0].toUpperCase() + target.slice(1);
  }
  return target;
}

function snippet(text, index, length) {
  const start = Math.max(0, index - 24);
  const end = Math.min(text.length, index + length + 24);
  return `${start > 0 ? '\u2026' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '\u2026' : ''}`;
}

function isRuleEnabled(id, overrides) {
  const rule = GRAMMAR_RULE_BY_ID.get(id);
  if (!rule) return false;
  if (overrides && typeof overrides === 'object' && typeof overrides[id] === 'boolean') {
    return overrides[id];
  }
  return rule.defaultEnabled !== false;
}

function termChain(text) {
  let sentences;
  try {
    sentences = nlp(text).json({ terms: { normal: true } });
  } catch (e) {
    return [];
  }
  const terms = [];
  let cursor = 0;
  (Array.isArray(sentences) ? sentences : []).forEach((sentence) => {
    (sentence.terms || []).forEach((raw) => {
      if (!raw || typeof raw.text !== 'string' || raw.text.length === 0) return;
      let at = text.indexOf(raw.text, cursor);
      if (at === -1) at = text.toLowerCase().indexOf(raw.text.toLowerCase(), cursor);
      if (at === -1) return;
      terms.push({
        text: raw.text,
        lower: raw.text.toLowerCase(),
        tags: new Set(Array.isArray(raw.tags) ? raw.tags : []),
        start: at,
        end: at + raw.text.length,
      });
      cursor = at + raw.text.length;
    });
  });
  return terms;
}

function hasTag(term, ...names) {
  return Boolean(term && names.some((name) => term.tags.has(name)));
}

function isFiniteVerb(term) {
  return Boolean(term && (hasTag(term, 'Verb', 'Copula') && !hasTag(term, 'Gerund')));
}

function isGerund(term) {
  return Boolean(term && (hasTag(term, 'Gerund') || /ing$/i.test(term.lower)));
}

const ADVERBIAL_NOUNS = new Set([
  'home', 'there', 'here', 'away', 'back', 'outside', 'inside', 'abroad',
  'downtown', 'uptown', 'now', 'today', 'tonight', 'tomorrow', 'yesterday',
]);

function isNoun(term) {
  return Boolean(term && hasTag(term, 'Noun'));
}

function isNounPhraseHead(term) {
  return Boolean(term && isNoun(term) && !ADVERBIAL_NOUNS.has(term.lower));
}

function isDeterminer(term) {
  return Boolean(term && (hasTag(term, 'Determiner')
    || ['a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'her', 'our', 'their'].includes(term.lower)));
}

function onlyWhitespaceBetween(text, left, right) {
  return /^[\s]*$/.test(text.slice(left.end, right.start));
}

function nextTerms(terms, index) {
  const out = [];
  let cursor = index + 1;
  for (let i = cursor; i < terms.length && out.length < 3; i += 1) {
    out.push({ term: terms[i], i });
  }
  return out;
}

function patternRule(id, pattern, describe, validate) {
  return {
    id,
    pattern: new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`),
    describe,
    validate,
  };
}

function rulePatterns() {
  const confusedPattern = new RegExp(
    `\\b(?:${CONFUSED_PHRASES.map(([phrase]) => phrase.split(/\s+/).map(escapeRegExp).join('\\s+')).join('|')})\\b`,
    'gi',
  );
  const contractionPattern = new RegExp(`\\b(${Array.from(CONTRACTIONS.keys()).join('|')})\\b`, 'gi');
  const compoundPattern = new RegExp(`\\b(${Array.from(COMPOUNDS.keys()).join('|')})\\b`, 'gi');

  return [
    patternRule(
      'repeated-word',
      /\b([A-Za-z]{2,})\s+\1\b/gi,
      (match) => ({ message: `Repeated word: "${match[0]}"`, suggestions: [match[0].split(/\s+/)[0]] }),
    ),
    patternRule(
      'double-space',
      /[^\s] {2,}[^\s]/g,
      (match) => ({ message: 'Double space between words', suggestions: [match[0].replace(/ {2,}/g, ' ')] }),
    ),
    patternRule(
      'missing-space-after-punctuation',
      /[.!?][A-Za-z]/g,
      (match) => ({
        message: `Missing space after "${match[0][0]}"`,
        suggestions: [`${match[0][0]} ${match[0][1]}`],
      }),
      (match, text) => {
        const punct = match[0][0];
        const next = match[0][1];
        if (punct !== '.') return true;
        if (isAbbreviationDot(text, match.index)) return false;
        const before = text.slice(Math.max(0, match.index - 16), match.index + 1).toLowerCase();
        const word = (before.match(/([a-z.]+)\.$/) || [])[1] || '';
        if (ABBREVIATIONS.has(word)) return false;
        if (next === next.toLowerCase()) return false;
        return true;
      },
    ),
    patternRule(
      'space-before-punctuation',
      /[ \t]+([.,;:!?])(?=[ \t]|$)/g,
      (match) => ({ message: `Remove the space before "${match[1]}"`, suggestions: [match[1]] }),
    ),
    patternRule(
      'capitalisation-after-period',
      /[.!?]\s+([a-z][a-z']*)/g,
      (match) => {
        const word = match[1];
        const capped = `${word[0].toUpperCase()}${word.slice(1)}`;
        return {
          message: `Capitalise the first word after "${match[0][0]}": "${word}" should be "${capped}"`,
          suggestions: [capped],
          index: match.index + match[0].length - word.length,
          length: word.length,
          matched: word,
        };
      },
      (match, text) => {
        const punct = match[0][0];
        const beforeIndex = match.index;
        if (beforeIndex > 0 && /[.!?]/.test(text[beforeIndex - 1])) return false;
        if (punct !== '.') return true;
        if (isAbbreviationDot(text, beforeIndex)) return false;
        const before = text.slice(Math.max(0, beforeIndex - 16), beforeIndex);
        if (/\d$/.test(before)) return false;
        const wordBefore = (before.match(/([A-Za-z.]+)$/) || [])[1] || '';
        if (!wordBefore) return false;
        if (ABBREVIATIONS.has(wordBefore.toLowerCase())) return false;
        if (/^[A-Za-z]$/.test(wordBefore)) return false;
        if (/\./.test(wordBefore)) return false;
        return true;
      },
    ),
    patternRule(
      'could-of',
      /\b(should|could|would|must|might)\s+of\b/gi,
      (match) => ({
        message: `"${match[0]}" should be "${match[1]} have"`,
        suggestions: [`${match[1]} have`],
      }),
    ),
    patternRule(
      'your-welcome',
      /\byour\s+welcome\b/gi,
      (match) => ({ message: '"your welcome" should be "you\u2019re welcome"', suggestions: ["you\u2019re welcome"] }),
    ),
    patternRule(
      'their-is',
      /\btheir\s+(is|are|was|were)\b/gi,
      (match) => ({
        message: `"${match[0]}" should start with "there"`,
        suggestions: [`there ${match[1]}`],
      }),
    ),
    patternRule(
      'contraction-apostrophe',
      contractionPattern,
      (match) => {
        const replacement = CONTRACTIONS.get(match[1].toLowerCase()) || match[1];
        const cased = matchCase(match[1], replacement);
        return { message: `"${match[1]}" should be "${cased}"`, suggestions: [cased] };
      },
    ),
    patternRule(
      'then-than',
      /\b(more|less|rather|other|better|worse|bigger|smaller|sooner|later|older|younger|faster|slower|higher|lower|greater|fewer|different)\s+then\b/gi,
      (match) => ({
        message: `"${match[0]}" should be "${match[1]} than"`,
        suggestions: [`${match[1]} than`],
      }),
    ),
    patternRule(
      'loose-lose',
      /\b((?:do|does|did|will|would|could|should|might|must|can)\s+not|don['\u2019]t|doesn['\u2019]t|didn['\u2019]t|won['\u2019]t|can['\u2019]t|cannot|will|would|could|should|might|must)\s+loose\b/gi,
      (match) => ({
        message: `"${match[0]}" should be "${match[1]} lose"`,
        suggestions: [`${match[1]} lose`],
      }),
    ),
    patternRule(
      'to-too',
      /\bto\s+(much|many)\b/gi,
      (match) => ({
        message: `"${match[0]}" should be "too ${match[1]}"`,
        suggestions: [`too ${match[1]}`],
      }),
    ),
    patternRule(
      'alot',
      /\balot\b/gi,
      (match) => ({
        message: '"alot" should be "a lot"',
        suggestions: [matchCase(match[0], 'a lot')],
      }),
    ),
    patternRule(
      'compound-words',
      compoundPattern,
      (match) => {
        const replacement = COMPOUNDS.get(match[1].toLowerCase()) || match[1];
        const cased = matchCase(match[1], replacement);
        return { message: `"${match[1]}" should be "${cased}"`, suggestions: [cased] };
      },
    ),
    patternRule(
      'confused-phrase',
      confusedPattern,
      (match) => {
        const key = match[0].toLowerCase().replace(/\s+/g, ' ');
        const found = CONFUSED_PHRASES.find(([phrase]) => phrase === key);
        const replacement = found ? found[1] : match[0];
        const cased = matchCase(match[0], replacement);
        return { message: `"${match[0]}" should be "${cased}"`, suggestions: [cased] };
      },
    ),
    patternRule(
      'a-vowel',
      /\ba\s+([a-z][a-z'-]*)\b/gi,
      (match) => {
        const expected = `${match[0][0] === 'A' ? 'An' : 'an'} ${match[1]}`;
        return { message: `"${match[0]}" should be "${expected}"`, suggestions: [expected] };
      },
      (match) => {
        const word = match[1].toLowerCase();
        const startsVowel = /^[aeiou]/.test(word);
        const needsAn = AN_CONSONANT_EXCEPTIONS.has(word)
          || (startsVowel && !A_VOWEL_EXCEPTIONS.has(word));
        return needsAn;
      },
    ),
    patternRule(
      'an-consonant',
      /\ban\s+([a-z][a-z'-]*)\b/gi,
      (match) => {
        const expected = `${match[0][0] === 'A' ? 'A' : 'a'} ${match[1]}`;
        return { message: `"${match[0]}" should be "${expected}"`, suggestions: [expected] };
      },
      (match) => {
        const word = match[1].toLowerCase();
        const startsVowel = /^[aeiou]/.test(word);
        if (AN_CONSONANT_EXCEPTIONS.has(word)) return false;
        if (startsVowel) return A_VOWEL_EXCEPTIONS.has(word);
        const startsConsonant = /^[bcdfghjklmnpqrstvwxyz]/.test(word);
        return startsConsonant;
      },
    ),
  ];
}

function posIssues(text, overrides) {
  const wanted = ['their-verb', 'there-verb', 'theyre-possessive', 'your-verb', 'youre-possessive', 'its-contraction', 'its-possessive'];
  if (!wanted.some((id) => isRuleEnabled(id, overrides))) return [];
  if (!/\b(their|they['\u2019]re|there|your|you['\u2019]re|its|it['\u2019]s)\b/i.test(text)) return [];
  const terms = termChain(text);
  if (terms.length === 0) return [];
  const issues = [];

  function push(ruleId, term, suggestion, message) {
    if (!isRuleEnabled(ruleId, overrides)) return;
    const cased = matchCase(term.text, suggestion);
    issues.push({
      rule: ruleId,
      message: message || `"${term.text}" should be "${cased}"`,
      suggestions: [cased],
      matched: term.text,
      index: term.start,
      length: term.text.length,
    });
  }

  terms.forEach((term, index) => {
    const next = nextTerms(terms, index);
    const n1 = next[0] && next[0].term;
    const n2 = next[1] && next[1].term;
    const n3 = next[2] && next[2].term;
    if (!n1) return;
    const adjacent = onlyWhitespaceBetween(text, term, n1);

    if (term.lower === 'their' && adjacent) {
      if (isGerund(n1) && !isNounPhraseHead(n2)) push('their-verb', term, "they're");
      return;
    }
    if (term.lower === 'there' && adjacent) {
      if (isGerund(n1)) push('there-verb', term, "they're");
      return;
    }
    if (term.lower === "they're" && adjacent) {
      const nounPhrase = (isNounPhraseHead(n1) && isFiniteVerb(n2))
        || (isGerund(n1) && isNounPhraseHead(n2) && isFiniteVerb(n3));
      if (nounPhrase) push('theyre-possessive', term, 'their');
      return;
    }
    if (term.lower === 'your' && adjacent) {
      if (n1.lower === 'not') {
        push('your-verb', term, "you're");
        return;
      }
      if (isGerund(n1) && !isNounPhraseHead(n2)) push('your-verb', term, "you're");
      return;
    }
    if (term.lower === "you're" && adjacent) {
      if (isNoun(n1) && isFiniteVerb(n2)) push('youre-possessive', term, 'your');
      return;
    }
    if (term.lower === 'its' && adjacent) {
      if (isDeterminer(n1) || n1.lower === 'not' || n1.lower === 'been') {
        push('its-contraction', term, "it's");
        return;
      }
      if (isGerund(n1) && !isNounPhraseHead(n2)) push('its-contraction', term, "it's");
      return;
    }
    if (term.lower === "it's" && adjacent) {
      const rawNext = text.slice(n1.start, n1.end);
      const lowerWord = rawNext[0] === rawNext[0].toLowerCase();
      if (lowerWord && isNoun(n1) && (isFiniteVerb(n2) || !n2)) {
        push('its-possessive', term, 'its');
      }
    }
  });

  return issues;
}

const PATTERN_RULES = rulePatterns();

export function lintText(text, options = {}) {
  const source = String(text || '');
  if (!source) return [];
  const overrides = options && options.rules ? options.rules : null;
  const issues = [];

  PATTERN_RULES.forEach((rule) => {
    if (!isRuleEnabled(rule.id, overrides)) return;
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match = pattern.exec(source);
    let guard = 0;
    while (match && guard < 60) {
      guard += 1;
      if (!rule.validate || rule.validate(match, source)) {
        const described = rule.describe(match, source);
        issues.push({
          rule: rule.id,
          message: described.message,
          suggestions: Array.isArray(described.suggestions) ? described.suggestions : [],
          matched: described.matched || match[0],
          index: typeof described.index === 'number' ? described.index : match.index,
          length: typeof described.length === 'number' ? described.length : match[0].length,
        });
      }
      match = pattern.exec(source);
    }
  });

  posIssues(source, overrides).forEach((issue) => issues.push(issue));

  issues.sort((a, b) => (a.index - b.index) || a.rule.localeCompare(b.rule) || (a.length - b.length));
  return issues.map((issue, index) => ({
    id: `${issue.rule}:${index}`,
    rule: issue.rule,
    message: issue.message,
    suggestions: issue.suggestions,
    snippet: snippet(source, issue.index, issue.length),
    matched: issue.matched,
    index: issue.index,
    length: issue.length,
  }));
}

/**
 * Identity is (sentence, matched phrase), like spelling's (sentence, word), so
 * a stet survives an edit elsewhere in the block and a reworded sentence
 * re-flags. Evidence carries the same sentence the ticket body will quote.
 */
export function buildFindings(blocks, options = {}) {
  const findings = [];

  (blocks || []).forEach((block) => {
    const text = String(block.text || '');
    lintText(text, options).forEach((issue) => {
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
          ...(issue.suggestions && issue.suggestions.length > 0 ? { suggestions: issue.suggestions } : {}),
        },
      }));
    });
  });

  return findings;
}

export function collectGrammarIssues(options = {}) {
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
    findings: buildFindings(blocks, options).slice(0, 150),
  };
}

export function summariseGrammar(result) {
  if (!result || result.ok !== true) return 'Could not scan';
  if (result.note) return 'No text to check';
  if (!result.findings || result.findings.length === 0) return 'No issues';
  const count = result.findings.length;
  const rules = new Set(result.findings.map((finding) => finding && finding.rule).filter(Boolean)).size;
  const prefix = result.selection ? 'Selection: ' : '';
  return `${prefix}${count} ${count === 1 ? 'issue' : 'issues'} across ${rules} ${rules === 1 ? 'rule' : 'rules'}`;
}

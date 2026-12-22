import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildFindings, lintText } from './qaGrammar.js';

function rules(text) {
  return lintText(text).map((issue) => issue.rule).sort();
}

test('repeated words are caught once', () => {
  assert.deepEqual(rules('We shipped the the release.'), ['repeated-word']);
});

test('double spaces and missing spaces after punctuation', () => {
  assert.ok(rules('Two  spaces here.').includes('double-space'));
  assert.ok(rules('One.Two sentences.').includes('missing-space-after-punctuation'));
});

test('could of becomes could have', () => {
  const issues = lintText('We could of shipped it.');
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /could have/);
});

test('a/an agreement, and the u exception', () => {
  assert.ok(rules('This is a apple.').includes('a-vowel'));
  assert.ok(rules('This is an banana.').includes('an-consonant'));
  // "a user" is correct and must not be flagged.
  assert.ok(!rules('This is a user.').includes('a-vowel'));
});

test('their + is suggests there', () => {
  assert.deepEqual(rules('Their is a problem.'), ['their-is']);
});

test('clean prose produces nothing', () => {
  assert.deepEqual(rules('The release is ready and the team is happy.'), []);
});

test('a finding carries the sentence and the matched phrase', () => {
  const findings = buildFindings([
    { label: 'p#intro', text: 'We could of shipped it. Then we went home.' },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'could-of');
  assert.equal(findings[0].evidence.matched, 'could of');
  assert.equal(findings[0].evidence.sentence, 'We could of shipped it.');
});

test('identity follows the sentence, not the block', () => {
  const before = buildFindings([{ label: 'p', text: 'We could of shipped it. Then we went home.' }])[0];
  const otherSentence = buildFindings([{ label: 'p', text: 'We could of shipped it. A different ending.' }])[0];
  assert.equal(before.key, otherSentence.key);

  const reworded = buildFindings([{ label: 'p', text: 'We could of shipped the release. Then we went home.' }])[0];
  assert.notEqual(before.key, reworded.key);
});

test('their / they\u2019re / there use part-of-speech context', () => {
  // The false-positive fixtures from the QA pack.
  assert.deepEqual(rules('Their car is red.'), []);
  assert.ok(rules('Their going home.').includes('their-verb'));
  assert.ok(rules("They're booking process is broken.").includes('theyre-possessive'));
  assert.deepEqual(rules("They're booking flights."), []);
  assert.deepEqual(rules('There is a problem.'), []);
  assert.ok(rules('There going to the park.').includes('there-verb'));
});

test('its / it\u2019s and your / you\u2019re use context, not word lists', () => {
  assert.ok(rules('Its a great day.').includes('its-contraction'));
  assert.deepEqual(rules('Its color is red.'), []);
  assert.ok(rules("It's color is red.").includes('its-possessive'));
  assert.deepEqual(rules("It's Monday."), []);
  assert.deepEqual(rules("It's going to rain."), []);
  assert.ok(rules('Your going to love it.').includes('your-verb'));
  assert.deepEqual(rules('Your car is red.'), []);
  assert.ok(rules("You're car is red.").includes('youre-possessive'));
  assert.deepEqual(rules("You're welcome."), []);
});

test('contractions, then/than, loose/lose, to/too and compounds', () => {
  assert.ok(rules('We dont know.').includes('contraction-apostrophe'));
  assert.ok(rules('More then enough.').includes('then-than'));
  assert.ok(rules('Do not loose it.').includes('loose-lose'));
  assert.ok(rules('We have to much to do.').includes('to-too'));
  assert.ok(rules('Atleast we tried.').includes('compound-words'));
  assert.ok(rules('Noone told us.').includes('compound-words'));
  const issue = lintText('We dont know.').find((item) => item.rule === 'contraction-apostrophe');
  assert.match(issue.message, /don't/);
  assert.deepEqual(issue.suggestions, ["don't"]);
});

test('confused set phrases and punctuation spacing', () => {
  assert.ok(rules('For all intensive purposes, it works.').includes('confused-phrase'));
  assert.ok(rules('Hello , world').includes('space-before-punctuation'));
  assert.ok(rules('One.Two').includes('missing-space-after-punctuation'));
  assert.deepEqual(rules('Use example.com and e.g. this.'), []);
});

test('capitalisation after a sentence, while abbreviations and initials pass', () => {
  assert.ok(rules('This is it. next sentence.').includes('capitalisation-after-period'));
  assert.ok(rules('I like it. i am happy.').includes('capitalisation-after-period'));
  assert.deepEqual(rules('This is Dr. smith here.'), []);
  assert.deepEqual(rules('Call me at 5 p.m. tomorrow.'), []);
  const issue = lintText('This is it. next sentence.').find((item) => item.rule === 'capitalisation-after-period');
  assert.equal(issue.matched, 'next');
  assert.deepEqual(issue.suggestions, ['Next']);
});

test('a/an agreement handles silent h and consonant-sound vowels', () => {
  assert.ok(rules('This is a hour.').includes('a-vowel'));
  assert.deepEqual(rules('This is an hour.'), []);
  assert.deepEqual(rules('This is a user.'), []);
  assert.ok(rules('This is an user.').includes('an-consonant'));
  assert.match(lintText('This is a hour.')[0].message, /an hour/);
});

test('rule overrides can disable one rule without disabling the tool', () => {
  const text = 'We dont know. More then enough.';
  assert.ok(lintText(text).length >= 2);
  const filtered = lintText(text, { rules: { 'then-than': false } });
  assert.ok(filtered.some((issue) => issue.rule === 'contraction-apostrophe'));
  assert.ok(!filtered.some((issue) => issue.rule === 'then-than'));
});

test('dotted abbreviations and credential initials are not missing-space findings', () => {
  const cleanCases = [
    'M.D.',
    'Ph.D.',
    'U.S.',
    'U.S.News',
    'B.A.',
    'M.S.',
    'J.K. Rowling',
    'e.g. this',
    'example.com',
    'Ulrich Steidl, M.D., Ph.D., Named Director, according to U.S.News.',
  ];
  cleanCases.forEach((text) => {
    const issues = lintText(text).filter((issue) => issue.rule === 'missing-space-after-punctuation' || issue.rule === 'capitalisation-after-period');
    assert.deepEqual(issues, [], `unexpected punctuation finding in ${JSON.stringify(text)}`);
  });
  assert.deepEqual(rules('Ulrich Steidl, M.D., Ph.D., Named Director.'), []);
});

test('genuine glued sentences still flag after the abbreviation guard', () => {
  assert.ok(rules('One.Two sentences.').includes('missing-space-after-punctuation'));
  assert.ok(rules('Done!Next step.').includes('missing-space-after-punctuation'));
  assert.ok(rules('Ready?Go now.').includes('missing-space-after-punctuation'));
  assert.deepEqual(lintText('One.Two sentences.').map((issue) => issue.message), ['Missing space after "."']);
});

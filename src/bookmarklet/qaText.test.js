import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cleanProseText } from './qaText.js';

/**
 * The QA text tools scan prose, not source. Two things leaked into block text:
 *
 *  - a `<noscript>` fallback is raw markup when scripting is on, so
 *    `<picture><source srcset="/static/bde-kamara.jpg 2x">` arrived as text and
 *    `srcset`, `static`, `bde` and `kamara` were flagged as misspellings;
 *  - a visible URL (`https://example.com/static/bde-kamara.html`) was split
 *    into words the dictionary does not know.
 *
 * Neither is something a reviewer can act on.
 */

test('markup is not prose', () => {
  assert.equal(
    cleanProseText('<picture><source srcset="/static/d1bc2e4.jpg 2x"></picture>'),
    '',
  );
});

test('a tag around real text leaves the text', () => {
  assert.equal(cleanProseText('Our <strong>transformative</strong> care'), 'Our transformative care');
});

test('URLs and file paths are not words to check', () => {
  assert.equal(
    cleanProseText('See https://example.com/static/bde-kamara.html for details'),
    'See for details',
  );
  assert.equal(cleanProseText('/static/bde-kamara-2x.jpg'), '');
});

test('domains are addresses, not words', () => {
  assert.equal(cleanProseText('Einsteinmed.edu CHAM.org'), '');
  assert.equal(cleanProseText('Write to care@einsteinmed.edu today'), 'Write to today');
});

test('sentence punctuation is not a domain', () => {
  assert.equal(cleanProseText('The end.The next'), 'The end.The next');
  assert.equal(cleanProseText('Version 1.2.3 shipped'), 'Version 1.2.3 shipped');
});

test('ordinary prose survives untouched', () => {
  const prose = 'Please recieve the accomodation details seperately.';
  assert.equal(cleanProseText(prose), prose);
});

test('a comparison such as and/or is not a path', () => {
  assert.equal(cleanProseText('Use the left and/or right panel'), 'Use the left and/or right panel');
});

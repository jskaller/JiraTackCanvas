import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQaDescriptionText } from './qaDescriptionText.js';

test('the generated description states the rule statement first, then each element', () => {
  const text = buildQaDescriptionText({
    toolId: 'accessibility',
    toolName: 'Accessibility (WCAG 2.2)',
    findings: [
      {
        rule: 'color-contrast',
        message: 'Text contrast too low',
        target: '#low',
        fix: 'Darken the text',
        evidence: {
          label: 'Low contrast sample',
          selector: '#low',
          reason: 'contrast 1.9:1',
          wcag: '1.4.3',
          impact: 'serious',
          help: 'Make contrast at least 4.5:1',
        },
      },
      {
        rule: 'color-contrast',
        message: 'Text contrast too low',
        target: '#low2',
        fix: 'Darken the text',
        evidence: {
          label: 'Second sample',
          selector: '#low2',
          reason: 'contrast 2.1:1',
          wcag: '1.4.3',
          impact: 'serious',
        },
      },
    ],
    cycleAt: '2026-12-18T12:00:00.000Z',
    reviewerName: 'Alex',
  });
  const lines = text.split('\n');
  assert.equal(lines[0], 'Reviewed by Alex \u00b7 2026-12-18 12:00 UTC');
  const ruleLine = lines.findIndex((line) => line.includes('Text contrast too low (2)'));
  const firstItem = lines.findIndex((line) => line.includes('Low contrast sample'));
  const secondItem = lines.findIndex((line) => line.includes('Second sample'));
  assert.ok(ruleLine >= 0);
  assert.ok(ruleLine < firstItem && firstItem < secondItem);
  assert.match(text, /WCAG 1\.4\.3/);
  assert.match(text, /Make contrast at least 4\.5:1/);
});

test('an empty selection produces the server wording', () => {
  const text = buildQaDescriptionText({ toolId: 'spelling', toolName: 'Spelling', findings: [] });
  assert.equal(text, 'Spelling\nNo kept findings.');
});

test('S9-02: long link URLs, missing-copy locator and accepted stet count mirror qaBodies', () => {
  const longUrl = `https://example.com/${'a'.repeat(450)}`;
  const linkText = buildQaDescriptionText({
    toolId: 'links',
    toolName: 'Link checker',
    findings: [{
      message: 'Broken link',
      evidence: { status: 'HTTP 404', url: longUrl },
    }],
  });
  assert.ok(linkText.includes(longUrl), 'URL cap is 2000, not 300');

  const diffText = buildQaDescriptionText({
    toolId: 'copy-diff',
    toolName: 'Copy diff',
    findings: [{
      rule: 'wording',
      message: 'Wording differs',
      target: 'Marketing brief',
      evidence: { expected: 'New sentence', segments: [{ type: 'added', text: 'New sentence' }] },
    }],
  });
  assert.match(diffText, /near \u201cMarketing brief\u201d \u00b7 missing “New sentence”/);

  const stetText = buildQaDescriptionText({
    toolId: 'spelling',
    toolName: 'Spelling',
    findings: [{ message: 'Typo', evidence: {} }],
    accepted: 2,
  });
  assert.match(stetText, /2 further findings were accepted \(stet\) and are not listed\./);

  const oneStet = buildQaDescriptionText({
    toolId: 'spelling',
    toolName: 'Spelling',
    findings: [],
    accepted: 1,
  });
  assert.match(oneStet, /1 further finding was accepted \(stet\) and are not listed\./);
  assert.match(oneStet, /No kept findings\./);
});

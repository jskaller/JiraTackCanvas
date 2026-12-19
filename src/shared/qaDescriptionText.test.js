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

test('an empty selection produces the clean reviewed message', () => {
  const text = buildQaDescriptionText({ toolId: 'spelling', toolName: 'Spelling', findings: [] });
  assert.equal(text, 'Spelling\nReviewed for Spelling \u2014 no findings.');
});

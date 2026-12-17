import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accessibilityDetail,
  accessibilityNote,
  buildAccessibilityFindings,
  elementLabel,
  formatWcagTag,
  summariseAccessibility,
  wcagReference,
} from './qaAccessibility.js';
import { findingKey } from './qaFindings.js';

function contrastNode(selector, html, text, ratio = 2.1) {
  return {
    target: selector,
    html,
    summary: `Fix any of the following:\n  Element has insufficient color contrast of ${ratio} (foreground color: #aaaaaa, background color: #ffffff, font size: 12.0pt (16px), font weight: normal). Expected contrast ratio of 4.5:1`,
    any: [{
      id: 'color-contrast',
      impact: 'serious',
      message: 'Element has insufficient color contrast',
      data: {
        contrastRatio: ratio,
        expectedContrastRatio: '4.5:1',
        fgColor: '#aaaaaa',
        bgColor: '#ffffff',
        fontSize: '12px',
        fontWeight: 'normal',
      },
    }],
    all: [],
    none: [],
  };
}

function sampleResult() {
  return {
    ok: true,
    axeVersion: '4.14.0',
    rulesRun: 70,
    tags: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
    violations: [
      {
        id: 'color-contrast',
        impact: 'serious',
        help: 'Elements must meet minimum color contrast ratio thresholds',
        description: 'Ensures the contrast between foreground and background colors meets WCAG 2.0 AA contrast ratio thresholds',
        helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/color-contrast',
        tags: ['cat.color', 'wcag2aa', 'wcag143'],
        totalNodes: 2,
        nodes: [
          contrastNode('#low', '<p id="low">Low contrast</p>', 'Low contrast'),
          contrastNode('#low-copy', '<span id="low-copy">Second</span>', 'Second'),
        ],
      },
      {
        id: 'label-content-name-mismatch',
        impact: 'serious',
        help: 'Elements must have their visible text as part of their accessible name',
        description: 'Ensures that elements labelled through their content must have their visible text included in their accessible name',
        helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/label-content-name-mismatch',
        tags: ['cat.semantics', 'wcag21a', 'wcag253'],
        totalNodes: 1,
        nodes: [{
          target: 'a[data-action="explore"]',
          html: '<a data-action="explore" href="/explore" aria-label="Go">Explore Education</a>',
          summary: 'Fix any of the following:\n  Text does not match the accessible name',
          any: [],
          all: [],
          none: [],
        }],
      },
    ],
  };
}

test('axe nodes become actionable findings with the evidence intact', () => {
  const findings = buildAccessibilityFindings(sampleResult());
  assert.equal(findings.length, 3);

  const contrast = findings[0];
  assert.equal(contrast.rule, 'color-contrast');
  assert.equal(contrast.message, 'Text contrast too low');
  assert.match(contrast.fix, /contrast/i);
  assert.equal(contrast.target, '#low');
  assert.equal(contrast.severity, 'error');
  assert.equal(contrast.evidence.label, 'Paragraph \u201cLow contrast\u201d');
  assert.equal(contrast.evidence.wcag, '1.4.3 AA');
  assert.equal(contrast.evidence.impact, 'serious');
  assert.equal(
    contrast.evidence.reason,
    'Contrast 2.1:1 \u00b7 needs 4.5:1 \u00b7 #aaaaaa on #ffffff \u00b7 12px normal',
  );
  assert.deepEqual(contrast.evidence.contrast, {
    ratio: '2.1',
    expected: '4.5',
    foreground: '#aaaaaa',
    background: '#ffffff',
    fontSize: '12px',
    fontWeight: 'normal',
  });
  assert.match(contrast.evidence.helpUrl, /dequeuniversity/);

  const mismatch = findings[2];
  assert.equal(mismatch.rule, 'label-content-name-mismatch');
  assert.equal(mismatch.message, 'Visible text is missing from the accessible name');
  assert.equal(mismatch.evidence.label, 'Link \u201cExplore Education\u201d');
  assert.equal(mismatch.evidence.wcag, '2.5.3 A');
});

test('findings carry stable key parts and duplicate selectors do not collide', () => {
  const first = buildAccessibilityFindings(sampleResult());
  const second = buildAccessibilityFindings(sampleResult());
  assert.deepEqual(first[0].keyParts, ['color-contrast', '#low', 0]);
  assert.deepEqual(first[0].keyParts, second[0].keyParts);

  const duplicated = buildAccessibilityFindings({
    ok: true,
    violations: [{
      id: 'button-name',
      impact: 'critical',
      help: 'Buttons must have discernible text',
      tags: ['wcag2a', 'wcag412'],
      nodes: [
        { target: 'button', html: '<button></button>', any: [], all: [], none: [] },
        { target: 'button', html: '<button aria-hidden="true"></button>', any: [], all: [], none: [] },
      ],
    }],
  });
  assert.deepEqual(duplicated[0].keyParts, ['button-name', 'button', 0]);
  assert.deepEqual(duplicated[1].keyParts, ['button-name', 'button', 1]);
  assert.notEqual(
    findingKey('accessibility', duplicated[0].rule, duplicated[0].keyParts),
    findingKey('accessibility', duplicated[1].rule, duplicated[1].keyParts),
  );
});

test('element labels lead with visible text and fall back to the role and selector', () => {
  assert.equal(
    elementLabel('<a href="/x" aria-label="Go">Explore Education</a>', 'a.x'),
    'Link \u201cExplore Education\u201d',
  );
  assert.equal(elementLabel('<img src="x" alt="Clinic logo">', 'img.logo'), 'Image \u201cClinic logo\u201d');
  assert.equal(elementLabel('<button></button>', 'button#save'), 'Button button#save');
  assert.equal(elementLabel('<html lang="en"><body>x</body></html>', 'html'), 'Page');
  assert.equal(elementLabel('<div>&amp; <span>More</span></div>', 'div.card'), 'Element \u201c& More\u201d');
  assert.equal(
    elementLabel('<button class="mf-select__button"></button>', 'button.mf-select__button', {
      rule: 'button-name',
      nameRequired: true,
    }),
    'Button without an accessible name',
  );
  assert.equal(
    elementLabel('<img src="x">', 'img.logo', { rule: 'image-alt', nameRequired: true }),
    'Image without alt text',
  );
});

test('label-in-name findings carry the visible text and accessible name comparison', () => {
  const [finding] = buildAccessibilityFindings({
    ok: true,
    violations: [{
      id: 'label-content-name-mismatch',
      impact: 'serious',
      help: 'Elements must have their visible text as part of their accessible name',
      tags: ['wcag21a', 'wcag253'],
      nodes: [{
        target: 'button.mf-select__button',
        html: '<button class="mf-select__button" aria-label="Choose">Select service</button>',
        text: 'Select service',
        accessibleName: 'Choose',
        any: [],
        all: [],
        none: [],
      }],
    }],
  });
  assert.equal(finding.evidence.visibleText, 'Select service');
  assert.equal(finding.evidence.accessibleName, 'Choose');
  assert.equal(
    finding.evidence.reason,
    'Visible text \u201cSelect service\u201d \u00b7 Accessible name \u201cChoose\u201d',
  );
});

test('WCAG tags become success criteria and a level', () => {
  assert.equal(formatWcagTag('wcag143'), '1.4.3');
  assert.equal(formatWcagTag('wcag1412'), '1.4.12');
  assert.equal(formatWcagTag('wcag253'), '2.5.3');
  assert.equal(formatWcagTag('wcag258'), '2.5.8');
  assert.equal(wcagReference(['cat.color', 'wcag2aa', 'wcag143']), '1.4.3 AA');
  assert.equal(wcagReference(['cat.semantics', 'wcag21a', 'wcag253']), '2.5.3 A');
  assert.equal(wcagReference(['cat.keyboard']), '');
});

test('the summary counts elements and rules, with honest clean wording', () => {
  const findings = buildAccessibilityFindings(sampleResult());
  const result = {
    ok: true,
    rules: 2,
    totalFindings: 3,
    findings,
  };
  assert.equal(summariseAccessibility(result), '3 elements across 2 rules');
  assert.equal(
    summariseAccessibility({ ok: true, rules: 0, totalFindings: 0, findings: [] }),
    'No automated accessibility issues found',
  );
  assert.equal(
    summariseAccessibility({ ok: true, rules: 1, totalFindings: 1, findings: findings.slice(0, 1) }),
    '1 element across 1 rule',
  );
  assert.equal(summariseAccessibility({ ok: false, error: 'failed' }), 'Scan failed');
});

test('details and notes state coverage, manual review and truncation', () => {
  const result = {
    ok: true,
    axeVersion: '4.14.0',
    rulesRun: 70,
    totalFindings: 160,
    findings: new Array(150).fill({}),
    truncated: true,
    incomplete: [{ id: 'aria-roles', help: 'ARIA roles used must conform to valid values', totalNodes: 2 }],
    incompleteNodes: 2,
  };
  assert.equal(
    accessibilityDetail(result),
    'axe-core 4.14.0 \u00b7 70 rules run \u00b7 WCAG 2.0/2.1/2.2 A+AA \u00b7 Manual review: 2 elements (not counted above)',
  );
  const note = accessibilityNote(result);
  assert.match(note, /Coverage: 2 elements need manual review \(not counted above\)/);
  assert.match(note, /Showing the first 150 of 160 findings/);
  assert.ok(!/ARIA roles used/.test(note), 'the warning note must not repeat rule descriptions');
  assert.match(
    accessibilityNote({ ok: true, totalFindings: 0, findings: [], incompleteNodes: 0 }),
    /Automated checks cover only part of WCAG/,
  );
});

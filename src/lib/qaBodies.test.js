import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  qaEmptyBody,
  qaEpicBody,
  qaEpicSummary,
  qaTaskBody,
  qaTaskSummary,
} from './qaBodies.js';

const PAGE = 'https://shopify.example/pricing?currency=USD';

function textOf(doc) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node !== 'object') return;
    if (node.type === 'text') out.push(node.text);
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(doc);
  return out;
}

function nodesOfType(doc, type) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === type) out.push(node);
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(doc);
  return out;
}

function assertValidAdf(doc) {
  const walk = (node) => {
    assert.ok(node && typeof node === 'object', 'node must be an object');
    assert.equal(typeof node.type, 'string');
    if (node.type === 'text') {
      assert.equal(typeof node.text, 'string');
      assert.ok(node.text.length > 0, 'text nodes must not be empty');
    }
    if (node.content) {
      assert.ok(Array.isArray(node.content));
      assert.ok(node.content.length > 0, `${node.type} must not have empty content`);
      node.content.forEach(walk);
    }
  };
  walk(doc);
}

function finding(extra = {}) {
  return {
    key: 'k',
    tool: 'spelling',
    rule: 'dictionary',
    severity: 'warning',
    target: 'p#intro',
    message: '"teh" \u2192 the',
    fix: '',
    evidence: null,
    ...extra,
  };
}

test('a task summary carries the page and the tool, not a count', () => {
  assert.equal(
    qaTaskSummary({ pageUrl: PAGE, toolName: 'Spelling' }),
    '[/pricing?currency=USD] [Spelling]',
  );
  assert.equal(
    qaTaskSummary({ pageUrl: PAGE, toolName: 'Copy diff', label: 'Marketing brief' }),
    '[/pricing?currency=USD] [Copy diff]: Marketing brief',
  );
});

test('the epic summary names the canvas only', () => {
  assert.equal(
    qaEpicSummary({ canvasName: 'Fixture canvas' }),
    '[JiraTack] QA \u2014 Fixture canvas',
  );
});

test('a long summary is truncated rather than rejected by Jira', () => {
  const summary = qaTaskSummary({
    pageUrl: `https://shopify.example/${'p'.repeat(300)}`,
    toolName: 'Copy diff',
    label: 'L'.repeat(300),
  });
  assert.ok(summary.length <= 250);
  assert.ok(summary.endsWith('\u2026'));
});

test('a subtask body carries the finding, its target and the accepted count', () => {
  const doc = qaTaskBody({
    toolId: 'spelling',
    toolName: 'Spelling',
    findings: [finding()],
    pageUrl: PAGE,
    cycleAt: '2026-11-09T17:00:00.000Z',
    reviewerName: 'Alex',
    accepted: 4,
  });
  assertValidAdf(doc);
  const text = textOf(doc).join(' | ');
  assert.ok(text.includes('Reviewed by Alex'));
  assert.ok(text.includes('2026-11-09 17:00 UTC'));
  assert.ok(text.includes('4 further findings were accepted'));
  assert.ok(text.includes('"teh" \u2192 the'));
  assert.ok(text.includes('p#intro'));
  assert.ok(text.includes('Page: '));
});

test('one accepted finding reads in the singular', () => {
  const doc = qaTaskBody({ toolId: 'spelling', findings: [finding()], accepted: 1 });
  assert.ok(textOf(doc).join(' ').includes('1 further finding was accepted'));
});

test('a text finding quotes the sentence it sits in', () => {
  const doc = qaTaskBody({
    toolId: 'spelling',
    findings: [finding({ evidence: { sentence: 'Teh cat sat on the mat.', word: 'teh' } })],
  });
  assert.ok(textOf(doc).join(' ').includes('Teh cat sat on the mat.'));
});

test('a link finding carries the anchor text and the surrounding sentence', () => {
  const doc = qaTaskBody({
    toolId: 'links',
    findings: [finding({
      tool: 'links',
      rule: '404',
      message: 'Broken link',
      evidence: {
        url: 'https://shopify.example/gone',
        status: '404',
        anchor: 'Delivery options',
        context: 'See delivery options for the full list.',
      },
    })],
  });
  assertValidAdf(doc);
  const text = textOf(doc).join(' ');
  assert.ok(text.includes('404'));
  assert.ok(text.includes('Delivery options'));
  assert.ok(text.includes('https://shopify.example/gone'));
  assert.ok(text.includes('See delivery options for the full list.'));
});

test('a large asset leads with its filename, then sizes and weight', () => {
  const doc = qaTaskBody({
    toolId: 'assets',
    findings: [finding({
      tool: 'assets',
      message: 'Large image',
      evidence: {
        filename: 'hero-banner.png',
        bytes: 2 * 1024 * 1024,
        intrinsic: { width: 4000, height: 3000 },
        rendered: { width: 800, height: 600 },
      },
      fix: 'Serve WebP at 1200 px',
    })],
  });
  const items = nodesOfType(doc, 'listItem');
  const text = textOf(items[0]).join(' ');
  assert.ok(text.startsWith('hero-banner.png'));
  assert.ok(text.includes('4000\u00d73000 \u2192 rendered 800\u00d7600'));
  assert.ok(text.includes('2.0 MB'));
  assert.ok(text.includes('Serve WebP at 1200 px'));
});

test('a style finding shows expected and actual values', () => {
  const doc = qaTaskBody({
    toolId: 'style-guide',
    findings: [finding({
      tool: 'style-guide',
      evidence: {
        property: 'color',
        actual: '#FF0000',
        expected: '#0052CC',
        selector: '.cta',
        scheme: 'light',
      },
    })],
  });
  const text = textOf(doc).join(' ');
  assert.ok(text.includes('#FF0000'));
  assert.ok(text.includes('#0052CC'));
  assert.ok(text.includes('.cta'));
  assert.ok(text.includes('light scheme'));
});

test('accessibility groups nodes under their rule with plain-language spec', () => {
  const doc = qaTaskBody({
    toolId: 'accessibility',
    findings: [
      finding({
        tool: 'accessibility',
        rule: 'image-alt',
        message: 'Image has no alternative text',
        fix: 'Add a short description in alt, or mark a decorative image with alt="".',
        evidence: {
          selector: 'img.logo',
          label: 'Image \u201cClinic logo\u201d',
          help: 'Images must have alternative text.',
          wcag: '1.1.1 A',
          impact: 'critical',
          reason: 'Element does not have an alt attribute',
        },
      }),
      finding({
        tool: 'accessibility',
        rule: 'image-alt',
        message: 'Image has no alternative text',
        evidence: {
          selector: 'img.hero',
          label: 'Image img.hero',
        },
      }),
      finding({
        tool: 'accessibility',
        rule: 'label',
        message: 'Form field has no label',
        evidence: {
          selector: 'input#email',
          label: 'Field input#email',
        },
      }),
    ],
  });
  assertValidAdf(doc);

  const headings = nodesOfType(doc, 'heading').map((node) => textOf(node).join(''));
  assert.deepEqual(headings, ['Image has no alternative text (2)', 'Form field has no label (1)']);

  const lists = nodesOfType(doc, 'listItem').map((node) => textOf(node).join(''));
  assert.deepEqual(lists, [
    'Image \u201cClinic logo\u201d \u2014 img.logo \u00b7 Element does not have an alt attribute',
    'Image img.hero \u2014 img.hero',
    'Field input#email \u2014 input#email',
  ]);
  const body = textOf(doc).join(' ');
  assert.ok(body.includes('image-alt'));
  assert.ok(body.includes('WCAG 1.1.1 A'));
  assert.ok(body.includes('Images must have alternative text.'));
  assert.ok(body.includes('Add a short description in alt'));
});

test('a long list is capped and says how many were left out', () => {
  const findings = Array.from({ length: 150 }, (_, index) => finding({ key: `k${index}`, target: `p#${index}` }));
  const doc = qaTaskBody({ toolId: 'spelling', findings });
  assert.equal(nodesOfType(doc, 'listItem').length, 100);
  assert.ok(textOf(doc).join(' ').includes('\u2026and 50 more not listed.'));
});

test('a very long finding is truncated, not dropped', () => {
  const doc = qaTaskBody({
    toolId: 'spelling',
    findings: [finding({ message: 'x'.repeat(900) })],
  });
  const item = textOf(nodesOfType(doc, 'listItem')[0]).join('');
  assert.ok(item.length <= 520);
  // The message is truncated in place; the target still follows it.
  assert.ok(item.includes('\u2026'));
  assert.ok(item.includes('p#intro'));
});

test('separators keep their spacing between nodes', () => {
  const doc = qaTaskBody({ toolId: 'spelling', findings: [finding()] });
  const item = textOf(nodesOfType(doc, 'listItem')[0]).join('');
  assert.equal(item, '"teh" \u2192 the \u2014 p#intro');
});

function markedText(doc, type) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'text' && Array.isArray(node.marks)
      && node.marks.some((mark) => mark.type === type)) {
      out.push(node.text);
    }
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(doc);
  return out.join('');
}

function diffFinding(extra = {}) {
  return finding({
    rule: 'wording',
    target: 'p#hero',
    message: 'Differs from the reference',
    evidence: {
      actual: 'The quick brown fox',
      expected: 'The quick red fox',
      segments: [
        { type: 'same', text: 'The quick' },
        { type: 'removed', text: 'brown' },
        { type: 'added', text: 'red' },
        { type: 'same', text: 'fox' },
      ],
    },
    ...extra,
  });
}

test('a diff item shows the current sentence and what it should read', () => {
  const doc = qaTaskBody({
    toolId: 'copy-diff',
    toolName: 'Diff check',
    findings: [diffFinding()],
  });
  assertValidAdf(doc);

  const item = textOf(nodesOfType(doc, 'listItem')[0]).join('');
  assert.ok(item.includes('current'));
  assert.ok(item.includes('should read'));
  // The current sentence is its own locator.
  assert.ok(item.includes('The quick'));
  // The removed word leaves the page and the added word replaces it.
  assert.ok(markedText(doc, 'strike').includes('brown'));
  assert.ok(markedText(doc, 'strong').includes('red'));
});

test('a sentence that exists only in the reference names the comparison', () => {
  const doc = qaTaskBody({
    toolId: 'copy-diff',
    toolName: 'Diff check',
    findings: [diffFinding({
      target: 'p#hero',
      evidence: {
        actual: '',
        expected: 'Add this line.',
        segments: [{ type: 'added', text: 'Add this line.' }],
      },
    })],
  });
  const item = textOf(nodesOfType(doc, 'listItem')[0]).join('');
  assert.ok(item.includes('p#hero'));
  assert.ok(item.includes('Add this line.'));
});

test('a diff subtask says the reference was reviewer-supplied', () => {
  const doc = qaTaskBody({
    toolId: 'copy-diff',
    toolName: 'Diff check',
    findings: [diffFinding()],
  });
  assert.ok(textOf(doc).join(' ').includes('Expected copy was supplied by the reviewer'));
  assert.ok(textOf(doc).join(' ').includes('JiraTack did not verify it'));
});

test('a copy diff ticket groups its differences by document section', () => {
  const base = diffFinding();
  const doc = qaTaskBody({
    toolId: 'copy-diff',
    toolName: 'Copy diff',
    findings: [
      diffFinding({ key: 'a', evidence: { ...base.evidence, section: 'Hero paragraph' } }),
      diffFinding({ key: 'b', evidence: { ...base.evidence, section: 'Pricing paragraph' } }),
    ],
  });
  assertValidAdf(doc);
  const headings = nodesOfType(doc, 'heading').map((node) => textOf(node).join(''));
  assert.deepEqual(headings, ['Hero paragraph', 'Pricing paragraph']);
});

test('a low-confidence comparison is labelled in the ticket', () => {
  const doc = qaTaskBody({
    toolId: 'copy-diff',
    toolName: 'Diff check',
    findings: [diffFinding({ evidence: { ...diffFinding().evidence, lowConfidence: true } })],
  });
  assert.ok(textOf(doc).join(' ').includes('did not closely match'));
});

test('a sentence that is not in the reference says so', () => {
  const doc = qaTaskBody({
    toolId: 'copy-diff',
    toolName: 'Diff check',
    findings: [diffFinding({
      evidence: {
        actual: 'Drop this one.',
        expected: '',
        segments: [{ type: 'removed', text: 'Drop this one.' }],
      },
    })],
  });
  const item = textOf(nodesOfType(doc, 'listItem')[0]).join('');
  assert.ok(item.includes('not in the reference'));
  assert.ok(markedText(doc, 'strike').includes('Drop this one.'));
});

test('a diff finding with no segments still reads', () => {
  const doc = qaTaskBody({
    toolId: 'copy-diff',
    findings: [diffFinding({ evidence: { actual: 'Old wording', expected: 'New wording' } })],
  });
  assertValidAdf(doc);
  const item = textOf(nodesOfType(doc, 'listItem')[0]).join('');
  assert.ok(item.includes('Old wording'));
  assert.ok(item.includes('New wording'));
});


test('a finding with no evidence still produces a readable line', () => {  const doc = qaTaskBody({
    toolId: 'links',
    findings: [finding({ rule: 'unknown', message: 'Could not check', target: 'a#cta' })],
  });
  assert.ok(textOf(doc).join(' ').includes('Could not check'));
  assert.ok(textOf(doc).join(' ').includes('a#cta'));
});

test('an empty subtask says so rather than pretending it is clean', () => {
  const doc = qaTaskBody({ toolId: 'spelling', findings: [] });
  assert.ok(textOf(doc).join(' ').includes('No kept findings.'));
});

test('the epic indexes tasks by page', () => {
  const doc = qaEpicBody({
    canvasName: 'Fixture canvas',
    pageUrl: PAGE,
    cycleAt: '2026-11-09T17:00:00.000Z',
    reviewerName: 'Alex',
    groups: [
      {
        pageUrl: 'https://shopify.example/pricing',
        tickets: [
          { key: 'DEV-12', tool: 'Copy diff', label: 'Marketing brief' },
          { key: 'DEV-9', tool: 'Spelling' },
        ],
      },
      { pageUrl: 'https://shopify.example/', tickets: [{ key: 'DEV-4', tool: 'Links' }] },
    ],
  });
  assertValidAdf(doc);

  const text = textOf(doc).join(' ');
  assert.ok(text.includes('Updated by Alex'));
  assert.ok(text.includes('Fixture canvas'));
  assert.ok(text.includes('DEV-12'));
  assert.ok(text.includes('Copy diff: Marketing brief'));
  assert.ok(text.includes('DEV-9'));
  const headings = nodesOfType(doc, 'heading').map((node) => textOf(node).join(''));
  assert.deepEqual(headings, ['/pricing', '/']);
});

test('an emptied task says so in its body', () => {
  const doc = qaEmptyBody({
    toolName: 'Copy diff',
    label: 'Marketing brief',
    pageUrl: PAGE,
    cycleAt: '2026-11-09T17:00:00.000Z',
    reviewerName: 'Alex',
  });
  assertValidAdf(doc);
  const text = textOf(doc).join(' ');
  assert.ok(text.includes('No kept findings in this cycle, or findings have been removed'));
  assert.ok(text.includes('no longer requires work or action'));
});

test('a task records the words Custom Terms excluded', () => {
  const body = qaTaskBody({
    toolId: 'spelling',
    toolName: 'Spelling',
    findings: [{
      key: 'k1',
      message: '"Necrology"',
      placement: '12% down this page',
      evidence: { sentence: 'The Necrology ward.' },
    }],
    pageUrl: 'https://example.test/a',
    skippedWords: ['montefiore', 'taxol'],
  });
  // ADF splits runs into separate text nodes, so assert on the parts.
  const text = JSON.stringify(body);
  assert.match(text, /Skipped by Custom Terms: /);
  assert.match(text, /montefiore, taxol/);
  assert.match(text, /Necrology/);
});

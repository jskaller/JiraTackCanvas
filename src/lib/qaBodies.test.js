import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  qaMasterBody,
  qaMasterSummary,
  qaSubtaskBody,
  qaSubtaskSummary,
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

test('the subtask summary is singular for one finding', () => {
  assert.equal(qaSubtaskSummary({ toolName: 'Spelling', count: 1 }), '[JiraTack] QA \u2014 Spelling (1 finding)');
  assert.equal(qaSubtaskSummary({ toolName: 'Spelling', count: 12 }), '[JiraTack] QA \u2014 Spelling (12 findings)');
});

test('the master summary names the canvas and the page path', () => {
  assert.equal(
    qaMasterSummary({ canvasName: 'Fixture canvas', pageUrl: PAGE }),
    '[JiraTack] QA \u2014 Fixture canvas \u2014 /pricing?currency=USD',
  );
});

test('a long summary is truncated rather than rejected by Jira', () => {
  const summary = qaMasterSummary({
    canvasName: 'C'.repeat(300),
    pageUrl: `https://shopify.example/${'p'.repeat(300)}`,
  });
  assert.ok(summary.length <= 250);
  assert.ok(summary.endsWith('\u2026'));
});

test('a subtask body carries the finding, its target and the accepted count', () => {
  const doc = qaSubtaskBody({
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
  const doc = qaSubtaskBody({ toolId: 'spelling', findings: [finding()], accepted: 1 });
  assert.ok(textOf(doc).join(' ').includes('1 further finding was accepted'));
});

test('a text finding quotes the sentence it sits in', () => {
  const doc = qaSubtaskBody({
    toolId: 'spelling',
    findings: [finding({ evidence: { sentence: 'Teh cat sat on the mat.', word: 'teh' } })],
  });
  assert.ok(textOf(doc).join(' ').includes('Teh cat sat on the mat.'));
});

test('a link finding carries the anchor text and the surrounding sentence', () => {
  const doc = qaSubtaskBody({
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
  const doc = qaSubtaskBody({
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
  const doc = qaSubtaskBody({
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

test('accessibility groups nodes under their rule', () => {
  const doc = qaSubtaskBody({
    toolId: 'accessibility',
    findings: [
      finding({ tool: 'accessibility', rule: 'image-alt', evidence: { selector: 'img.logo', help: 'Images need alternate text.' } }),
      finding({ tool: 'accessibility', rule: 'image-alt', evidence: { selector: 'img.hero' } }),
      finding({ tool: 'accessibility', rule: 'label', evidence: { selector: 'input#email' } }),
    ],
  });
  assertValidAdf(doc);

  const headings = nodesOfType(doc, 'heading').map((node) => textOf(node).join(''));
  assert.deepEqual(headings, ['image-alt (2)', 'label (1)']);

  const lists = nodesOfType(doc, 'listItem').map((node) => textOf(node).join(''));
  assert.deepEqual(lists, ['img.logo', 'img.hero', 'input#email']);
  assert.ok(textOf(doc).join(' ').includes('Images need alternate text.'));
});

test('a long list is capped and says how many were left out', () => {
  const findings = Array.from({ length: 150 }, (_, index) => finding({ key: `k${index}`, target: `p#${index}` }));
  const doc = qaSubtaskBody({ toolId: 'spelling', findings });
  assert.equal(nodesOfType(doc, 'listItem').length, 100);
  assert.ok(textOf(doc).join(' ').includes('\u2026and 50 more not listed.'));
});

test('a very long finding is truncated, not dropped', () => {
  const doc = qaSubtaskBody({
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
  const doc = qaSubtaskBody({ toolId: 'spelling', findings: [finding()] });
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
  const doc = qaSubtaskBody({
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
  const doc = qaSubtaskBody({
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
  const doc = qaSubtaskBody({
    toolId: 'copy-diff',
    toolName: 'Diff check',
    findings: [diffFinding()],
  });
  assert.ok(textOf(doc).join(' ').includes('Expected copy was supplied by the reviewer'));
  assert.ok(textOf(doc).join(' ').includes('JiraTack did not verify it'));
});

test('a copy diff ticket groups its differences by document section', () => {
  const base = diffFinding();
  const doc = qaSubtaskBody({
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
  const doc = qaSubtaskBody({
    toolId: 'copy-diff',
    toolName: 'Diff check',
    findings: [diffFinding({ evidence: { ...diffFinding().evidence, lowConfidence: true } })],
  });
  assert.ok(textOf(doc).join(' ').includes('did not closely match'));
});

test('a sentence that is not in the reference says so', () => {
  const doc = qaSubtaskBody({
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
  const doc = qaSubtaskBody({
    toolId: 'copy-diff',
    findings: [diffFinding({ evidence: { actual: 'Old wording', expected: 'New wording' } })],
  });
  assertValidAdf(doc);
  const item = textOf(nodesOfType(doc, 'listItem')[0]).join('');
  assert.ok(item.includes('Old wording'));
  assert.ok(item.includes('New wording'));
});


test('a finding with no evidence still produces a readable line', () => {  const doc = qaSubtaskBody({
    toolId: 'links',
    findings: [finding({ rule: 'unknown', message: 'Could not check', target: 'a#cta' })],
  });
  assert.ok(textOf(doc).join(' ').includes('Could not check'));
  assert.ok(textOf(doc).join(' ').includes('a#cta'));
});

test('an empty subtask says so rather than pretending it is clean', () => {
  const doc = qaSubtaskBody({ toolId: 'spelling', findings: [] });
  assert.ok(textOf(doc).join(' ').includes('No kept findings.'));
});

test('the master lists every tool, including the ones that did not run', () => {
  const doc = qaMasterBody({
    canvasName: 'Fixture canvas',
    pageUrl: PAGE,
    cycleAt: '2026-11-09T17:00:00.000Z',
    reviewerName: 'Alex',
    summary: 'Three spelling issues and one broken link.',
    tools: [
      { id: 'spelling', name: 'Spelling', status: 'raised', raised: 3, accepted: 9 },
      { id: 'links', name: 'Link checker', status: 'clean' },
      { id: 'accessibility', name: 'Accessibility', status: 'not-run' },
      { id: 'hygiene', name: 'Page hygiene', status: 'failed' },
    ],
  });
  assertValidAdf(doc);

  const text = textOf(doc).join('');
  assert.ok(text.includes('Reviewed by Alex'));
  assert.ok(text.includes('Three spelling issues and one broken link.'));
  assert.ok(text.includes('Spelling \u2014 3 raised, 9 accepted'));
  assert.ok(text.includes('Link checker \u2014 clean'));
  assert.ok(text.includes('Accessibility \u2014 not run'));
  assert.ok(text.includes('Page hygiene \u2014 failed'));
});

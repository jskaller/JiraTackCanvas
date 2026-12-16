import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mergeDescription, splitDescription } from './descriptionBlocks.js';
import { DESCRIPTION_LIMITS, buildIssueDescription } from './issueDescription.js';
import { adfToText, textToAdf } from '../shared/adfText.js';

function nodeText(node) {
  return (node && node.content && node.content[0] && node.content[0].text) || '';
}

function json(node) {
  return JSON.stringify(node);
}

const PAGE_URL = 'https://shopify.example/page';

// --- M-3: a clipped console log belongs to the console block (D100, §8.5) ---

test('a clipped console block splits as header + code + note and survives an edit', () => {
  const description = buildIssueDescription({
    bodyText: 'The button does nothing.',
    consoleLog: 'c'.repeat(DESCRIPTION_LIMITS.consoleLogChars + 1),
    pageUrl: PAGE_URL,
  });

  const split = splitDescription(description);

  // The note is part of the console block, not body text sitting after it.
  assert.equal(split.console.length, 3);
  assert.equal(nodeText(split.console[0]).trim(), 'Console output:');
  assert.equal(split.console[1].type, 'codeBlock');
  assert.equal(split.console[1].content[0].text.length, DESCRIPTION_LIMITS.consoleLogChars);
  assert.equal(nodeText(split.console[2]),
    '[JiraTack] The console output was truncated to fit the description limit.');

  // The body is only the user paragraph; nothing of the console is left in it.
  assert.equal(split.body.length, 1);
  assert.match(json(split.body), /The button does nothing\./);
  assert.doesNotMatch(json(split.body), /Console output/);
  assert.doesNotMatch(json(split.body), /truncated/);

  assert.equal(nodeText(split.header), '[JiraTack]');

  // An edit replaces the body and must not drop the clipped log.
  const merged = mergeDescription('A new body.', split);
  assert.deepEqual(
    merged.content.map((node) => node.type),
    ['paragraph', 'paragraph', 'paragraph', 'codeBlock', 'paragraph', 'paragraph'],
  );
  assert.equal(nodeText(merged.content[1]), 'A new body.');
  assert.equal(nodeText(merged.content[2]).trim(), 'Console output:');
  assert.equal(merged.content[3], split.console[1]);
  assert.equal(nodeText(merged.content[4]),
    '[JiraTack] The console output was truncated to fit the description limit.');
  assert.equal(merged.content[5].content[0].text, 'Page: ');
  assert.equal(merged.content[5].content[1].text, PAGE_URL);

  // And the merged description splits the same way again.
  assert.deepEqual(splitDescription(merged).console, split.console);
});

test('a console block without a truncation note still splits as header + code', () => {
  const description = buildIssueDescription({
    bodyText: 'The button does nothing.',
    consoleLog: 'a short log line',
    pageUrl: PAGE_URL,
  });

  const split = splitDescription(description);

  assert.equal(split.console.length, 2);
  assert.equal(nodeText(split.console[0]).trim(), 'Console output:');
  assert.equal(split.console[1].type, 'codeBlock');
  assert.equal(split.console[1].content[0].text, 'a short log line');
  assert.equal(split.body.length, 1);

  const merged = mergeDescription('A new body.', split);
  assert.deepEqual(
    merged.content.map((node) => node.type),
    ['paragraph', 'paragraph', 'paragraph', 'codeBlock', 'paragraph'],
  );
  assert.equal(merged.content[3].content[0].text, 'a short log line');
});

test('a body line saying Console output: without a code block is not a console block', () => {
  // The user may type anything; only the header + code shape identifies the
  // server-owned block. Otherwise an edit would delete the user's own text.
  const description = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: '[JiraTack]', marks: [{ type: 'strong' }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Console output:' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'no log follows this line' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Page: ' },
          { type: 'text', text: PAGE_URL, marks: [{ type: 'link', attrs: { href: PAGE_URL } }] },
        ],
      },
    ],
  };

  const split = splitDescription(description);

  assert.deepEqual(split.console, []);
  assert.equal(split.body.length, 2);
  assert.match(json(split.body), /Console output:/);
  assert.match(json(split.body), /no log follows this line/);
});

test('a stray console truncation line without a code block is not swallowed', () => {
  // The note is only collected when it trails a code block: on its own it is
  // body text, and capturing it would move text the user may have written.
  const note = '[JiraTack] The console output was truncated to fit the description limit.';
  const description = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: '[JiraTack]', marks: [{ type: 'strong' }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Something is wrong.' }] },
      { type: 'paragraph', content: [{ type: 'text', text: note }] },
    ],
  };

  const split = splitDescription(description);

  assert.deepEqual(split.console, []);
  assert.equal(split.body.length, 2);
  assert.equal(nodeText(split.body[1]), note);
});

test('header-only and empty descriptions do not throw or invent a console block', () => {
  for (const description of [
    null,
    { type: 'doc', version: 1, content: [] },
    { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '[JiraTack]' }] }] },
    { type: 'doc', version: 1, content: [{ type: 'codeBlock', content: [{ type: 'text', text: 'x' }] }] },
  ]) {
    const split = splitDescription(description);
    assert.deepEqual(split.console, []);
    assert.equal(split.footer, null);
  }
});

// --- M-3/W-A: the capture line is server-owned with or without a console block ---

const CAPTURE = {
  viewport: { width: 1440, height: 900, devicePixelRatio: 2 },
  environment: { browser: 'Chrome', os: 'macOS' },
};
const CAPTURE_LINE = 'Viewport 1440 \u00d7 900 @ 2\u00d7 \u00b7 Chrome on macOS';

function captureDescription(consoleLog) {
  return buildIssueDescription({
    bodyAdf: {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'The button does nothing.' }] }],
    },
    ...(consoleLog === undefined ? {} : { consoleLog }),
    capture: CAPTURE,
    pageUrl: PAGE_URL,
  });
}

test('a short console block with a capture line splits both out', () => {
  // The capture line sits between the log and the footer (CONTRACTS §8.4), so a
  // console block is not "the last two nodes": without peeling the capture
  // first, neither block is recognised.
  const split = splitDescription(captureDescription('a short log line'));

  assert.equal(split.console.length, 2);
  assert.equal(nodeText(split.console[0]).trim(), 'Console output:');
  assert.equal(split.console[1].content[0].text, 'a short log line');
  assert.ok(split.capture, 'the capture line is peeled, not left in the body');
  assert.equal(nodeText(split.capture), CAPTURE_LINE);

  // The body is the user paragraph alone: no console header, log or capture.
  assert.equal(split.body.length, 1);
  assert.equal(nodeText(split.body[0]), 'The button does nothing.');
  assert.doesNotMatch(json(split.body), /Console output|Viewport|Chrome/);
  // What an edit sends back as `descriptionText` (extractEditableBody's shape).
  assert.doesNotMatch(adfToText({ content: split.body }), /Console output|Viewport|Chrome/);

  const merged = mergeDescription('New body', split);
  assert.deepEqual(
    merged.content.map((node) => node.type),
    ['paragraph', 'paragraph', 'paragraph', 'codeBlock', 'paragraph', 'paragraph'],
  );
  assert.equal(nodeText(merged.content[1]), 'New body');
  assert.equal(nodeText(merged.content[2]).trim(), 'Console output:');
  assert.equal(merged.content[3], split.console[1]);
  assert.equal(nodeText(merged.content[4]), CAPTURE_LINE);
  assert.equal(merged.content[5].content[0].text, 'Page: ');

  // Re-splitting the merged description must find the same two blocks.
  const again = splitDescription(merged);
  assert.deepEqual(again.console, split.console);
  assert.deepEqual(again.capture, split.capture);
  assert.deepEqual(again.body.map(nodeText), ['New body']);
});

test('a clipped console block with a capture line keeps the note out of the body', () => {
  const split = splitDescription(captureDescription('c'.repeat(DESCRIPTION_LIMITS.consoleLogChars + 1)));

  assert.equal(split.console.length, 3, 'header + code + truncation note');
  assert.equal(split.console[1].type, 'codeBlock');
  assert.equal(split.console[1].content[0].text.length, DESCRIPTION_LIMITS.consoleLogChars);
  assert.equal(
    nodeText(split.console[2]),
    '[JiraTack] The console output was truncated to fit the description limit.',
  );
  assert.ok(split.capture, 'the capture line is peeled from behind the note');
  assert.equal(nodeText(split.capture), CAPTURE_LINE);

  assert.equal(split.body.length, 1);
  assert.doesNotMatch(json(split.body), /truncated|Viewport|Chrome/);
  assert.doesNotMatch(adfToText({ content: split.body }), /truncated|Viewport/);

  const merged = mergeDescription('New body', split);
  assert.deepEqual(
    merged.content.map((node) => node.type),
    ['paragraph', 'paragraph', 'paragraph', 'codeBlock', 'paragraph', 'paragraph', 'paragraph'],
  );
  assert.deepEqual(merged.content[4], split.console[2], 'the note stays with the log');
  assert.equal(nodeText(merged.content[5]), CAPTURE_LINE);

  const again = splitDescription(merged);
  assert.deepEqual(again.console, split.console);
  assert.deepEqual(again.capture, split.capture);
});

test('a capture line with no console block is still server-owned', () => {
  const split = splitDescription(captureDescription());

  assert.deepEqual(split.console, []);
  assert.ok(split.capture);
  assert.equal(nodeText(split.capture), CAPTURE_LINE);
  assert.equal(split.body.length, 1);
  assert.equal(nodeText(split.body[0]), 'The button does nothing.');

  const merged = mergeDescription('New body', split);
  assert.deepEqual(
    merged.content.map((node) => node.type),
    ['paragraph', 'paragraph', 'paragraph', 'paragraph'],
  );
  assert.equal(nodeText(merged.content[2]), CAPTURE_LINE);
  assert.equal(merged.content[3].content[0].text, 'Page: ');
  assert.deepEqual(splitDescription(merged).capture, split.capture);
});

test('every capture shape buildIssueDescription writes is recognised', () => {
  const shapes = [
    { viewport: { width: 1440, height: 900 } },
    { viewport: { width: 375, height: 812, devicePixelRatio: 3.5 } },
    CAPTURE,
    { environment: { browser: 'Chrome', os: 'macOS' } },
    { environment: { browser: 'Safari', os: 'iOS' } },
    { environment: { browser: 'Firefox', os: 'Windows' } },
    { environment: { browser: 'Edge', os: 'Android' } },
    { environment: { browser: 'Edge', os: 'Linux' } },
    { environment: { browser: 'Unknown', os: 'Unknown' } },
    { environment: { browser: 'Chrome' } },
  ];

  for (const capture of shapes) {
    const description = buildIssueDescription({
      bodyText: 'Something is wrong.',
      capture,
      pageUrl: PAGE_URL,
    });
    const split = splitDescription(description);
    assert.ok(split.capture, `capture not recognised: ${json(description.content[1])}`);
    assert.deepEqual(split.body.map(nodeText), ['Something is wrong.']);
  }
});

test('a body sentence mentioning a browser or environment is not a capture line', () => {
  // A capture line is a closed vocabulary. Prose that mentions the same words
  // must stay in the body, or an edit would move the user's text out of it.
  const sentences = [
    'Testing on staging',
    'Chrome is fast',
    'Chrome on staging',
    'Viewport 1440 is too wide',
    'Safari on iOS crashed',
    'Firefox is my browser',
  ];

  for (const sentence of sentences) {
    const description = buildIssueDescription({ bodyText: sentence, pageUrl: PAGE_URL });
    const split = splitDescription(description);

    assert.equal(split.capture, null, `"${sentence}" was mistaken for a capture line`);
    assert.deepEqual(split.body.map(nodeText), [sentence]);
    assert.equal(nodeText(mergeDescription(sentence, split).content[1]), sentence);
  }
});

test('mergeDescription writes no capture node when the split has none', () => {
  const split = splitDescription(buildIssueDescription({
    bodyText: 'Only user text.',
    pageUrl: PAGE_URL,
  }));

  assert.equal(split.capture, null);
  const merged = mergeDescription('New body', split);

  assert.equal(merged.content.length, 3, 'header + body + footer, nothing else');
  assert.deepEqual(
    merged.content.map((node) => node.type),
    ['paragraph', 'paragraph', 'paragraph'],
  );
  assert.doesNotMatch(json(merged), /Viewport|Chrome on/);
  assert.equal(splitDescription(merged).capture, null);
});

test('RC-2: a capture line uses the closed vocabulary, not a trailing separator', () => {
  const bodies = [
    'Chrome \u00b7 checkout button does nothing',
    'Viewport 1 \u00d7 1 \u00b7 prose',
  ];
  for (const body of bodies) {
    const description = buildIssueDescription({ bodyText: body, pageUrl: PAGE_URL });
    const split = splitDescription(description);

    assert.equal(split.capture, null, `"${body}" was mistaken for a capture line`);
    assert.deepEqual(split.body.map(nodeText), [body], `"${body}" stays in the body`);
  }

  const recognized = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: { environment: { browser: 'Chrome', os: 'macOS' } },
    pageUrl: PAGE_URL,
  });
  const split = splitDescription(recognized);
  assert.ok(split.capture, 'a real environment line is still a capture');
  assert.equal(nodeText(split.capture), 'Chrome on macOS');
  assert.deepEqual(split.body.map(nodeText), ['Something is wrong.']);
});

// --- M-3/D100: an update's body is what textToAdf would write, then bounded ---

const EMPTY_SPLIT = { header: null, body: [], console: [], capture: null, footer: null };

test('mergeDescription rebuilds an ordinary body byte-identically', () => {
  const bodies = ['', 'a', 'a\n\nb', 'a\nb\n', '\n\n', 'a\n\n\nb'];

  for (const text of bodies) {
    assert.deepEqual(
      mergeDescription(text, EMPTY_SPLIT),
      textToAdf(text),
      `body ${JSON.stringify(text)} changed shape`,
    );
  }
});

test('an update body at the node budget is kept whole; one line over is clipped and reported', () => {
  const lines = (count) => Array.from({ length: count }, (_, index) => `line ${index}`).join('\n');

  const atBudget = mergeDescription(lines(DESCRIPTION_LIMITS.bodyNodes), EMPTY_SPLIT);
  assert.equal(atBudget.content.length, DESCRIPTION_LIMITS.bodyNodes);
  assert.doesNotMatch(json(atBudget), /truncated/);
  assert.equal(nodeText(atBudget.content.at(-1)), `line ${DESCRIPTION_LIMITS.bodyNodes - 1}`);

  // One line past the block budget: the body keeps the first 500 lines and the
  // 501st is replaced by the truncation note, for 501 nodes in total.
  const overBudget = mergeDescription(lines(DESCRIPTION_LIMITS.bodyNodes + 1), EMPTY_SPLIT);
  assert.equal(overBudget.content.length, DESCRIPTION_LIMITS.bodyNodes + 1);
  assert.equal(
    nodeText(overBudget.content.at(-1)),
    '[JiraTack] The description was truncated to fit the description limit.',
  );
  assert.doesNotMatch(json(overBudget), new RegExp(`line ${DESCRIPTION_LIMITS.bodyNodes}"`));
});

test('a 3,000-line update body stays bounded', () => {
  const merged = mergeDescription(
    Array.from({ length: 3000 }, (_, index) => `line ${index}`).join('\n'),
    EMPTY_SPLIT,
  );

  assert.equal(merged.content.length, DESCRIPTION_LIMITS.bodyNodes + 1, '500 blocks plus the note');
  assert.match(json(merged), /\[JiraTack\] The description was truncated/);
  assert.doesNotMatch(json(merged), /line 2999/);
  assert.ok(json(merged).length < 100 * 1024, `body was ${json(merged).length} bytes`);
});

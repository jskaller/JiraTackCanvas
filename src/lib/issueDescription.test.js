import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DESCRIPTION_LIMITS, buildIssueDescription, sanitiseBodyAdf } from './issueDescription.js';
import { splitDescription } from './descriptionBlocks.js';
import { MAX_URL_CHARS } from '../shared/urlNormalize.js';

function textOf(adf) {
  return JSON.stringify(adf);
}

function nodeText(node) {
  if (!node || !Array.isArray(node.content)) return '';
  return node.content
    .filter((child) => child && child.type === 'text')
    .map((child) => child.text)
    .join('');
}

/** List containers that would be invalid ADF because they hold no children. */
function emptyListNodes(doc) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (['bulletList', 'orderedList', 'listItem'].includes(node.type)
      && (!Array.isArray(node.content) || node.content.length === 0)) {
      out.push(node.type);
    }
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

test('the capture line names the viewport at pin time', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    pageUrl: 'https://example.com/page',
    capture: {
      viewport: { width: 1440, height: 900, devicePixelRatio: 2 },
      environment: { browser: 'Chrome', os: 'macOS', userAgent: 'x' },
    },
  });
  const json = textOf(adf);
  assert.match(json, /Viewport 1440/);
  assert.match(json, /2\u00d7/);
  assert.match(json, /Chrome on macOS/);
});

test('no capture means no line', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    pageUrl: 'https://example.com/page',
  });
  assert.doesNotMatch(textOf(adf), /Viewport/);
});

test('the line is omitted when the capture carries nothing useful', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: { viewport: { width: 0, height: 0 }, environment: {} },
  });
  assert.doesNotMatch(textOf(adf), /Viewport/);
});

// --- M-3: the server caps everything the client can put in a description ---

test('a console log at the cap is reproduced exactly', () => {
  const exact = 'c'.repeat(DESCRIPTION_LIMITS.consoleLogChars);
  const adf = buildIssueDescription({ bodyText: 'Something is wrong.', consoleLog: exact });
  const blocks = nodesOfType(adf, 'codeBlock');

  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].content[0].text, exact);
  assert.doesNotMatch(textOf(adf), /console output was truncated/);
});

test('a console log over the cap is clipped and the truncation line follows it', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    consoleLog: 'c'.repeat(DESCRIPTION_LIMITS.consoleLogChars + 1),
  });
  const index = adf.content.findIndex((node) => node.type === 'codeBlock');
  assert.ok(index >= 0, 'the console block is present');

  const block = adf.content[index];
  assert.equal(block.content[0].text.length, DESCRIPTION_LIMITS.consoleLogChars);
  assert.equal(block.content[0].text, 'c'.repeat(DESCRIPTION_LIMITS.consoleLogChars));

  const note = adf.content[index + 1];
  assert.equal(note.type, 'paragraph');
  assert.match(textOf(note), /\[JiraTack\] The console output was truncated/);
});

test('a megabyte of console output stays bounded in the description', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    consoleLog: 'z'.repeat(1024 * 1024),
  });

  assert.ok(
    textOf(adf).length < 100 * 1024,
    `description was ${textOf(adf).length} bytes, expected under 100 KB`,
  );
  assert.match(textOf(adf), /console output was truncated/);
});

test('a hostile viewport string cannot widen the capture line', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: {
      viewport: { width: '9'.repeat(100000), height: '9'.repeat(100000) },
      environment: {},
    },
  });

  assert.doesNotMatch(textOf(adf), /Viewport/);
  assert.ok(textOf(adf).length < 5000, 'the raw viewport strings are not echoed');
});

test('a numeric viewport still renders the exact pin-time line', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: { viewport: { width: 1440, height: 900, devicePixelRatio: 2 } },
  });

  assert.match(textOf(adf), /Viewport 1440 \u00d7 900 @ 2\u00d7/);
});

test('an oversized viewport is clamped to the server ceiling', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: { viewport: { width: 1e9, height: 900 } },
  });
  const json = textOf(adf);

  assert.match(json, new RegExp(`Viewport ${DESCRIPTION_LIMITS.viewportMax} \\u00d7 900`));
  assert.doesNotMatch(json, /1000000000/);
});

// --- M-3/D100: writer and reader agree on the capture vocabulary ---

test('a crafted capture environment cannot write a line the splitter cannot peel', () => {
  // `captureNode` emits only the vocabulary `splitDescription` recognises.
  // Without the mapping, a crafted browser/OS was clipped and echoed, so the
  // line fell into the body on the next edit (writer/reader asymmetry).
  const cases = [
    { environment: { os: 'macOS' }, line: 'Unknown on macOS' },
    { environment: { browser: 'Brave' }, line: 'Unknown' },
    { environment: { browser: 'Chrome', os: 'ChromeOS' }, line: 'Chrome on Unknown' },
    { environment: { browser: 'B'.repeat(1024 * 1024) }, line: 'Unknown' },
    { environment: { browser: 'Chrome', os: 'macOS' }, line: 'Chrome on macOS' },
  ];

  for (const { environment, line } of cases) {
    const description = buildIssueDescription({
      bodyText: 'Something is wrong.',
      capture: { environment },
      pageUrl: 'https://example.com/page',
    });
    const split = splitDescription(description);

    assert.ok(split.capture, `capture not peeled for ${JSON.stringify(environment).slice(0, 80)}`);
    assert.equal(nodeText(split.capture), line);
    assert.deepEqual(split.body.map(nodeText), ['Something is wrong.'], 'user text stays in the body');
  }
});

test('out-of-vocabulary environment strings render as Unknown and stay bounded', () => {
  // The capture line is a closed vocabulary the splitter recognises. An
  // oversized or unknown value is not clipped and echoed into user text: it is
  // replaced, so the writer and reader cannot disagree about the line.
  const browser = 'B'.repeat(1024 * 1024);
  const os = 'O'.repeat(1024 * 1024);
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: { viewport: { width: 1440, height: 900 }, environment: { browser, os } },
  });
  const json = textOf(adf);
  const line = nodesOfType(adf, 'text').map((node) => node.text).find((text) => text.includes(' on '));

  assert.ok(line, 'the environment line is present');
  assert.ok(line.endsWith('Unknown on Unknown'), `environment line was ${JSON.stringify(line)}`);
  assert.ok(line.length <= 200, `environment line was ${line.length} chars`);
  assert.doesNotMatch(json, /B{100}|O{100}/, 'the raw environment strings are not echoed');
  assert.ok(json.length < 5000, `description was ${json.length} bytes`);

  // A known pair still renders exactly: the mapping only replaces values the
  // splitter could not peel.
  const known = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: { environment: { browser: 'Chrome', os: 'macOS' } },
  });
  const knownLine = nodesOfType(known, 'text').map((node) => node.text).find((text) => text.includes(' on '));
  assert.equal(knownLine, 'Chrome on macOS');
});

test('devicePixelRatio is clamped to the server ceiling', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: { viewport: { width: 1440, height: 900, devicePixelRatio: 1e9 } },
  });
  const json = textOf(adf);

  assert.match(json, /Viewport 1440 \u00d7 900 @ 10\u00d7/);
  assert.doesNotMatch(json, /1000000000/);
});

test('RC-3: a tiny devicePixelRatio renders fixed and round-trips through split', () => {
  const adf = buildIssueDescription({
    bodyText: 'Something is wrong.',
    capture: { viewport: { width: 1440, height: 900, devicePixelRatio: 1e-7 } },
    pageUrl: 'https://example.com/page',
  });
  const json = textOf(adf);

  assert.match(json, /Viewport 1440 \u00d7 900 @ 0\.1\u00d7/);
  assert.doesNotMatch(json, /1e-7/, 'no exponential notation reaches the description');

  const split = splitDescription(adf);
  assert.ok(split.capture, 'the emitted capture line is recognised by the splitter');
  assert.equal(
    split.capture.content.map((node) => node.text || '').join(''),
    'Viewport 1440 \u00d7 900 @ 0.1\u00d7',
  );
  assert.deepEqual(split.body.map((node) => node.content && node.content[0] && node.content[0].text), ['Something is wrong.']);
});

// RC-1: marks are a set of allowed types, not an unbounded echo of the client.
test('RC-1: 50,000 duplicate marks collapse to one per allowed type', () => {
  const marks = [];
  for (let index = 0; index < 50000; index += 1) {
    marks.push({ type: 'strong', attrs: { color: 'red' } });
  }
  marks.push({ type: 'link', attrs: { href: 'https://evil.example' } });
  marks.push({ type: 'code' });
  marks.push({ type: 'em' });
  marks.push({ type: 'em' });

  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [{
      type: 'paragraph',
      content: [{ type: 'text', text: 'hello', marks }],
    }],
  });

  const textNode = nodesOfType(adf, 'text')[0];
  assert.ok(textNode, 'the text node survives');
  assert.equal(textNode.marks.length, 3, 'the 50,000 duplicate marks were collapsed');
  assert.deepEqual(textNode.marks, [{ type: 'strong' }, { type: 'code' }, { type: 'em' }]);
  assert.ok(textOf(adf).length < 2000, `description was ${textOf(adf).length} bytes`);
});

test('a capture that is not an object still yields no line', () => {
  for (const capture of ['x'.repeat(1024 * 1024), 42, true]) {
    const adf = buildIssueDescription({ bodyText: 'Something is wrong.', capture });
    assert.doesNotMatch(textOf(adf), /Viewport/);
    assert.ok(textOf(adf).length < 5000);
  }
});

test('unknown block types are dropped and the body says it was truncated', () => {
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Injected heading' }] },
      { type: 'panel', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Injected panel' }] }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'Injected code' }] },
    ],
  });

  assert.ok(adf, 'the document survives as a truncation note');
  assert.deepEqual(nodesOfType(adf, 'heading'), []);
  assert.deepEqual(nodesOfType(adf, 'panel'), []);
  assert.deepEqual(nodesOfType(adf, 'codeBlock'), []);
  assert.match(textOf(adf), /\[JiraTack\] The description was truncated/);
});

test('unknown inline nodes are dropped and the body says it was truncated', () => {
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [{
      type: 'paragraph',
      content: [
        { type: 'text', text: 'keep me' },
        { type: 'mention', attrs: { id: 'acc-1' } },
      ],
    }],
  });
  const json = textOf(adf);

  assert.match(json, /keep me/);
  assert.doesNotMatch(json, /mention/);
  assert.doesNotMatch(json, /acc-1/);
  assert.match(json, /The description was truncated/);
});

test('no attrs or link payloads survive the sanitiser', () => {
  const href = `https://evil.example/${'e'.repeat(1024 * 1024)}`;
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [{
      type: 'paragraph',
      attrs: { blob: 'A'.repeat(1024 * 1024) },
      content: [
        { type: 'text', text: 'linked', marks: [{ type: 'link', attrs: { href } }] },
        { type: 'text', text: 'styled', marks: [{ type: 'strong', attrs: { color: 'red' } }] },
        { type: 'text', text: 'coloured', attrs: { color: 'red' } },
      ],
    }],
  });
  const json = textOf(adf);

  assert.doesNotMatch(json, /evil\.example/);
  assert.doesNotMatch(json, /A{100}/);
  assert.doesNotMatch(json, /"attrs"/);
  assert.doesNotMatch(json, /"color"/);
  // The allowed mark survives, minus its payload.
  assert.match(json, /"type":"strong"/);
  assert.ok(json.length < 5000, `description was ${json.length} bytes`);
});

test('nesting deeper than the limit is dropped and reported', () => {
  let node = { type: 'paragraph', content: [{ type: 'text', text: 'leaf' }] };
  for (let index = 0; index < 10; index += 1) {
    node = { type: 'bulletList', content: [{ type: 'listItem', content: [node] }] };
  }
  const adf = sanitiseBodyAdf({ type: 'doc', version: 1, content: [node] });
  const json = textOf(adf);

  assert.doesNotMatch(json, /leaf/);
  assert.match(json, /The description was truncated/);
  // The list at the limit has only an over-deep child, so it loses that child
  // and is itself invalid (an empty list). Dropping it empties every list above
  // it, so the whole chain goes rather than five childless containers.
  assert.deepEqual(nodesOfType(adf, 'bulletList'), []);
  assert.deepEqual(nodesOfType(adf, 'listItem'), []);
  assert.ok(
    adf.content.every((child) => child.type === 'paragraph'),
    'the probe leaves paragraphs only',
  );
  assert.deepEqual(emptyListNodes(adf), []);
});

test('the sanitiser never emits a list container with no children', () => {
  // Empty `bulletList`/`orderedList`/`listItem` is not valid ADF (Jira 400s
  // it). The three shapes below reach the drop rule by different routes: depth,
  // the node budget and a mix of both.
  const chain = (levels) => {
    let node = { type: 'paragraph', content: [{ type: 'text', text: 'leaf' }] };
    for (let index = 0; index < levels; index += 1) {
      node = { type: 'bulletList', content: [{ type: 'listItem', content: [node] }] };
    }
    return node;
  };
  const mixed = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Intro' }] },
      {
        type: 'bulletList',
        content: [{
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'kept item' }] }],
        }],
      },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'dropped' }] },
      chain(12),
      {
        type: 'orderedList',
        content: Array.from({ length: 3000 }, (_, index) => ({
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: `item ${index}` }] }],
        })),
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'a'.repeat(30000) }] },
    ],
  };

  const probes = [
    ['depth-12 chain', { type: 'doc', version: 1, content: [chain(12)] }],
    ['3,000-item list', {
      type: 'doc',
      version: 1,
      content: [{
        type: 'bulletList',
        content: Array.from({ length: 3000 }, (_, index) => ({
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: `i${index}` }] }],
        })),
      }],
    }],
    ['mixed body', mixed],
  ];

  for (const [label, doc] of probes) {
    const adf = sanitiseBodyAdf(doc);
    assert.ok(adf, `${label} survives as at least the truncation note`);
    assert.deepEqual(emptyListNodes(adf), [], `${label} emitted an empty list container`);
    assert.match(textOf(adf), /The description was truncated/, `${label} reports the drop`);
  }
});

test('the deepest valid chain round-trips; one list deeper drops the chain', () => {
  const chain = (levels) => {
    let node = { type: 'paragraph', content: [{ type: 'text', text: 'leaf' }] };
    for (let index = 0; index < levels; index += 1) {
      node = { type: 'bulletList', content: [{ type: 'listItem', content: [node] }] };
    }
    return node;
  };

  // The depth budget is 8 and counts block nodes from the doc: four lists and
  // four items put the leaf paragraph at depth 8, the deepest body that can
  // hold content. Five lists would need a listItem at depth 9, which is
  // dropped, cascading the whole chain away — so an eight-list body is not
  // expressible and the deepest valid chain is four lists.
  const deepest = sanitiseBodyAdf({ type: 'doc', version: 1, content: [chain(4)] });
  assert.deepEqual(deepest, { type: 'doc', version: 1, content: [chain(4)] });
  assert.deepEqual(emptyListNodes(deepest), []);

  const tooDeep = sanitiseBodyAdf({ type: 'doc', version: 1, content: [chain(5)] });
  assert.doesNotMatch(textOf(tooDeep), /leaf/);
  assert.match(textOf(tooDeep), /The description was truncated/);
  assert.deepEqual(emptyListNodes(tooDeep), []);
});

test('more than the node budget is clipped and says so', () => {
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: Array.from({ length: 1000 }, (_, index) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: `line ${index}` }],
    })),
  });
  const json = textOf(adf);

  assert.equal(
    nodesOfType(adf, 'paragraph').length,
    DESCRIPTION_LIMITS.bodyNodes + 1,
    '500 body blocks plus the truncation line',
  );
  assert.match(json, /The description was truncated/);
  assert.doesNotMatch(json, /line 999/);
});

test('a body of exactly the node budget gets no truncation note', () => {
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: Array.from({ length: DESCRIPTION_LIMITS.bodyNodes }, (_, index) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: `line ${index}` }],
    })),
  });
  const json = textOf(adf);

  assert.equal(nodesOfType(adf, 'paragraph').length, DESCRIPTION_LIMITS.bodyNodes);
  assert.match(json, /line 0/);
  assert.match(json, new RegExp(`line ${DESCRIPTION_LIMITS.bodyNodes - 1}`));
  assert.doesNotMatch(json, /The description was truncated/);
});

test('one block over the node budget is clipped and says so', () => {
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: Array.from({ length: DESCRIPTION_LIMITS.bodyNodes + 1 }, (_, index) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: `line ${index}` }],
    })),
  });
  const json = textOf(adf);

  // The truncation here is only from the node cap: every kept block keeps its
  // full text, so this cannot pass because the character budget clipped it.
  assert.equal(nodesOfType(adf, 'paragraph').length, DESCRIPTION_LIMITS.bodyNodes + 1);
  assert.match(json, new RegExp(`line ${DESCRIPTION_LIMITS.bodyNodes - 1}`));
  assert.doesNotMatch(json, new RegExp(`line ${DESCRIPTION_LIMITS.bodyNodes}"`));
  assert.match(json, /The description was truncated/);
});

test('more than the character budget is clipped and says so', () => {
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a'.repeat(100000) }] }],
  });
  const json = textOf(adf);

  assert.equal(nodesOfType(adf, 'text')[0].text.length, DESCRIPTION_LIMITS.bodyChars);
  assert.match(json, /The description was truncated/);
  assert.ok(json.length < 30000, `description was ${json.length} bytes`);
});

test('a document with no usable content is refused', () => {
  for (const input of [null, undefined, {}, { content: 'x' }, { content: [] }, [], 'string', 42]) {
    assert.equal(sanitiseBodyAdf(input), null, `expected null for ${JSON.stringify(input)}`);
  }
});

test('a clean body round-trips unchanged', () => {
  const doc = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'One' }] },
      {
        type: 'bulletList',
        content: [{
          type: 'listItem',
          content: [{
            type: 'paragraph',
            content: [{ type: 'text', text: 'Two', marks: [{ type: 'strong' }] }],
          }],
        }],
      },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Three' },
          { type: 'hardBreak' },
          { type: 'text', text: 'Four' },
        ],
      },
    ],
  };

  assert.deepEqual(sanitiseBodyAdf(doc), doc);
});

test('server-built bodies keep their headings and code blocks', () => {
  const heading = { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Group' }] };
  const codeBlock = { type: 'codeBlock', attrs: {}, content: [{ type: 'text', text: 'const x = 1;' }] };
  const long = 'L'.repeat(30000);
  const adf = buildIssueDescription({
    bodyAdf: {
      type: 'doc',
      version: 1,
      content: [
        heading,
        { type: 'paragraph', content: [{ type: 'text', text: long }] },
        codeBlock,
      ],
    },
  });
  const json = textOf(adf);

  assert.deepEqual(nodesOfType(adf, 'heading'), [heading]);
  assert.deepEqual(nodesOfType(adf, 'codeBlock'), [codeBlock]);
  assert.ok(nodesOfType(adf, 'text').some((node) => node.text === long));
  assert.doesNotMatch(json, /The description was truncated/);
});

// --- M-3/Warning 1: inline nodes need their own budget (hardBreak flood) ---

test('a flood of hardBreaks is capped at the inline budget, keeps the budget and says so', () => {
  // hardBreaks cost no characters and no block nodes, so only an inline-node
  // ceiling can see them: without it this single paragraph is 200,000 nodes.
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [{
      type: 'paragraph',
      content: Array.from({ length: 200000 }, () => ({ type: 'hardBreak' })),
    }],
  });
  const json = textOf(adf);
  const breaks = nodesOfType(adf, 'hardBreak').length;

  assert.equal(breaks, DESCRIPTION_LIMITS.inlineNodes);
  assert.match(json, /\[JiraTack\] The description was truncated to fit the description limit\./);
  assert.ok(json.length < 100 * 1024, `description was ${json.length} bytes, expected under 100 KB`);
  // 2,000 `{"type":"hardBreak"}` entries, not 200,000: ~42 KB, not ~4 MB.
  assert.ok(json.length < 50 * 1024, `description was ${json.length} bytes, expected ~42 KB`);
});

test('exactly the inline-node budget gets no truncation note', () => {
  const content = Array.from({ length: DESCRIPTION_LIMITS.inlineNodes }, (_, index) => (
    index % 2 === 0 ? { type: 'text', text: `w${index}` } : { type: 'hardBreak' }
  ));
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content }],
  });
  const json = textOf(adf);

  assert.equal(nodesOfType(adf, 'hardBreak').length, DESCRIPTION_LIMITS.inlineNodes / 2);
  assert.equal(nodesOfType(adf, 'text').length, DESCRIPTION_LIMITS.inlineNodes / 2);
  assert.doesNotMatch(json, /truncated/);
});

test('one inline node over the budget is clipped and says so', () => {
  const content = Array.from({ length: DESCRIPTION_LIMITS.inlineNodes }, (_, index) => (
    index % 2 === 0 ? { type: 'text', text: `w${index}` } : { type: 'hardBreak' }
  ));
  content.push({ type: 'hardBreak' });
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content }],
  });

  // Count inside the paragraph: the truncation line is a paragraph of its own.
  const kept = adf.content[0].content;
  assert.equal(kept.filter((node) => node.type === 'hardBreak').length, DESCRIPTION_LIMITS.inlineNodes / 2);
  assert.equal(kept.filter((node) => node.type === 'text').length, DESCRIPTION_LIMITS.inlineNodes / 2);
  assert.match(textOf(adf), /\[JiraTack\] The description was truncated/);
});

test('text plus hardBreaks hits the inline budget without touching the character one', () => {
  // 1,000 short text nodes (~3.9 KB) plus 1,500 hardBreaks is far inside the
  // 20,000-character budget, so only the inline ceiling can truncate this.
  const content = [
    ...Array.from({ length: 1000 }, (_, index) => ({ type: 'text', text: `t${index}` })),
    ...Array.from({ length: 1500 }, () => ({ type: 'hardBreak' })),
  ];
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content }],
  });
  const texts = nodesOfType(adf, 'text').map((node) => node.text);
  const json = textOf(adf);
  // Count inside the paragraph: the truncation line is a paragraph of its own.
  const kept = adf.content[0].content;

  // Every text node survives whole: the character budget did not clip anything.
  assert.equal(kept.filter((node) => node.type === 'text').length, 1000);
  assert.equal(texts[0], 't0');
  assert.equal(texts[999], 't999');
  // 1,000 text + 1,000 hardBreak filled the budget; the last 500 breaks are gone.
  assert.equal(kept.filter((node) => node.type === 'hardBreak').length, 1000);
  assert.match(json, /\[JiraTack\] The description was truncated/);
});

// --- M-3/Warning 2: the footer link is bounded inside the sink as well ---

test('an over-long page URL is replaced by a truncation line, not rendered', () => {
  // `createIssue` refuses this first; seed and QA callers reach the sink direct.
  const long = `https://example.com/${'x'.repeat(5000)}`;
  const adf = buildIssueDescription({ bodyText: 'Something is wrong.', pageUrl: long });
  const json = textOf(adf);

  assert.doesNotMatch(json, /"href"/, 'no link mark is produced');
  assert.doesNotMatch(json, /x{100}/, 'the long URL is not echoed');
  assert.doesNotMatch(json, /Page: /, 'no half-rendered footer');
  assert.match(json, /\[JiraTack\] The page link was truncated to fit the description limit\./);
  assert.ok(json.length < 4096, `description was ${json.length} bytes, expected a few KB`);
});

test('a page URL at exactly the cap is still rendered as a link', () => {
  const url = `https://example.com/${'a'.repeat(MAX_URL_CHARS - 'https://example.com/'.length)}`;
  assert.equal(url.length, MAX_URL_CHARS);
  const adf = buildIssueDescription({ bodyText: 'Something is wrong.', pageUrl: url });

  assert.deepEqual(adf.content[adf.content.length - 1], {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Page: ' },
      { type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] },
    ],
  });
});

test('one character over the URL cap is truncated in the sink', () => {
  const url = `https://example.com/${'a'.repeat(MAX_URL_CHARS - 'https://example.com/'.length + 1)}`;
  assert.equal(url.length, MAX_URL_CHARS + 1);
  const json = textOf(buildIssueDescription({ bodyText: 'Something is wrong.', pageUrl: url }));

  assert.doesNotMatch(json, /"href"/);
  assert.match(json, /The page link was truncated/);
});

test('a normal page URL still renders as a footer link', () => {
  const url = 'https://shopify.example/page?a=1&b=2';
  const adf = buildIssueDescription({ bodyText: 'Something is wrong.', pageUrl: url });

  assert.deepEqual(adf.content[adf.content.length - 1], {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Page: ' },
      { type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] },
    ],
  });
});

test('the inline budget is shared across paragraphs, not reset for each one', () => {
  // Three paragraphs of 700 breaks each is 2,100 inline nodes: a per-block
  // budget would keep all of them and never report the loss.
  const adf = sanitiseBodyAdf({
    type: 'doc',
    version: 1,
    content: Array.from({ length: 3 }, () => ({
      type: 'paragraph',
      content: Array.from({ length: 700 }, () => ({ type: 'hardBreak' })),
    })),
  });
  const breaks = adf.content
    .filter((node) => node.type === 'paragraph')
    .reduce((total, node) => total + node.content.filter((child) => child.type === 'hardBreak').length, 0);

  assert.equal(breaks, DESCRIPTION_LIMITS.inlineNodes);
  assert.match(textOf(adf), /\[JiraTack\] The description was truncated/);
});

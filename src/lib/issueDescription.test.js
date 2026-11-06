import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildIssueDescription } from './issueDescription.js';

function textOf(adf) {
  return JSON.stringify(adf);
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

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextPreview } from './textPreview.js';

test('showMany skips an unresolvable item without throwing (S6-01)', () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = { cancelAnimationFrame() {}, innerHeight: 800 };
  globalThis.document = {
    getElementById() { return null; },
    body: {},
    documentElement: { childNodes: [] },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createTreeWalker() { throw new Error('no walker in stub'); },
  };
  try {
    const preview = createTextPreview();
    assert.equal(
      preview.showMany([{ text: 'missing text', replacement: 'replacement' }]),
      0,
    );
    preview.hide();
  } finally {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  }
});

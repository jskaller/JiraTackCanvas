import { test } from 'node:test';
import assert from 'node:assert/strict';

import { submitSignature, RESUBMIT_WINDOW_MS } from './submitSig.js';

test('the window mirrors the server dedupe window', () => {
  assert.equal(RESUBMIT_WINDOW_MS, 30 * 60 * 1000);
});

test('case and whitespace do not change the signature', () => {
  const a = submitSignature({ canvasId: 'c1', url: 'https://x.test/a', summary: '  Broken Headline ', pinPosition: '1,2' });
  const b = submitSignature({ canvasId: 'c1', url: 'https://x.test/a', summary: 'broken headline', pinPosition: '1,2' });
  assert.equal(a, b);
});

test('selector wins over pin position, like the server place field', () => {
  const a = submitSignature({ canvasId: 'c1', url: 'u', summary: 's', selector: '#hero', pinPosition: '1,2' });
  const b = submitSignature({ canvasId: 'c1', url: 'u', summary: 's', selector: '', pinPosition: '1,2' });
  assert.notEqual(a, b);
});

test('different canvases, urls and text changes differ', () => {
  const base = { canvasId: 'c1', url: 'u', summary: 's', pinPosition: '1,2' };
  assert.notEqual(submitSignature(base), submitSignature({ ...base, canvasId: 'c2' }));
  assert.notEqual(submitSignature(base), submitSignature({ ...base, url: 'v' }));
  assert.notEqual(
    submitSignature(base),
    submitSignature({ ...base, textChange: { original: 'a', suggested: 'b' } }),
  );
});

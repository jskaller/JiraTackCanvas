import assert from 'node:assert/strict';
import { normaliseCanvasName } from './canvasNames.js';

assert.equal(normaliseCanvasName('  Shopify +  Example.com '), 'shopify + example.com');
assert.equal(normaliseCanvasName('A\u00a0B'), 'a b');

console.log('PASS  canvas labels');

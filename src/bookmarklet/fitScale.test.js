import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeFitScale } from './fitScale.js';

test('the page is scaled by the panel share of the viewport', () => {
  assert.equal(computeFitScale(1000, 320), 0.68);
});

test('a viewport no wider than the panel cannot fit', () => {
  assert.equal(computeFitScale(320, 320), null);
  assert.equal(computeFitScale(200, 320), null);
});

test('nonsense inputs are refused rather than scaled', () => {
  assert.equal(computeFitScale(NaN, 320), null);
  assert.equal(computeFitScale(1000, 0), null);
  assert.equal(computeFitScale(1000, NaN), null);
});

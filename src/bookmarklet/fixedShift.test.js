import { test } from 'node:test';
import assert from 'node:assert/strict';

import { KEEP, SHIFT, UNSHIFT, nextShiftState } from './fixedShift.js';

test('a fixed element that overlaps the panel is shifted', () => {
  assert.equal(nextShiftState({ fixed: true, overlap: true }), SHIFT);
});

test('an element that stops being fixed is unshifted', () => {
  assert.equal(nextShiftState({ fixed: false, overlap: true }), UNSHIFT);
});

test('a fixed layer covering the viewport is never shifted', () => {
  // A full-viewport fixed wrapper (menu overlay, modal backdrop, overlay
  // drawer) is page chrome, not a right-anchored widget; shifting it slides
  // a left drawer off-screen. A full-width but short fixed bar still shifts.
  assert.equal(nextShiftState({ fixed: true, coversViewport: true, overlap: true }), UNSHIFT);
  assert.equal(nextShiftState({ fixed: true, coversViewport: true, overlap: null }), UNSHIFT);
  assert.equal(nextShiftState({ fixed: true, coversViewport: false, overlap: true }), SHIFT);
});

test('a nested fixed layer is never shifted twice', () => {
  // Chat tools nest container/bubble/badge; each extra shift compounds the
  // offset and pushes the widget off-screen.
  assert.equal(nextShiftState({ fixed: true, ancestorShifted: true, overlap: true }), UNSHIFT);
});

test('an element that no longer overlaps gives its space back', () => {
  assert.equal(nextShiftState({ fixed: true, overlap: false }), UNSHIFT);
});

test('a hidden element keeps its last decision instead of thrashing', () => {
  // `overlap: null` is "no box yet" — a widget mid-animation must not be
  // unshifted and re-shifted while it has no geometry.
  assert.equal(nextShiftState({ fixed: true, overlap: null }), KEEP);
});

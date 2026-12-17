import { test } from 'node:test';
import assert from 'node:assert/strict';

import { KEEP, SHIFT, UNSHIFT, nextShiftState } from './fixedShift.js';

test('a fixed element that overlaps the panel is shifted', () => {
  assert.equal(nextShiftState({ fixed: true, overlap: true }), SHIFT);
});

test('an element that stops being fixed is unshifted', () => {
  assert.equal(nextShiftState({ fixed: false, overlap: true }), UNSHIFT);
});

test('a fixed layer spanning the viewport width is never shifted', () => {
  // A full-viewport fixed wrapper (menu overlay, backdrop, fixed header) is
  // page chrome, not a right-anchored widget; shifting it slides a left
  // drawer off-screen.
  assert.equal(nextShiftState({ fixed: true, spansViewport: true, overlap: true }), UNSHIFT);
  assert.equal(nextShiftState({ fixed: true, spansViewport: true, overlap: null }), UNSHIFT);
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

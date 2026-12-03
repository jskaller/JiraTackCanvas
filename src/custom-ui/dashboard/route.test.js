import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseRoute } from './route.js';

test('each pill is a view, and each view is exclusive', () => {
  assert.equal(parseRoute('#/install').view, 'install');
  assert.equal(parseRoute('#/qa').view, 'qa');
  assert.equal(parseRoute('#/canvases').view, 'canvases');
});

test('no hash lands on the working surface', () => {
  assert.equal(parseRoute('').view, 'canvases');
  assert.equal(parseRoute('#something-else').view, 'canvases');
});

test('a canvas lives inside Canvases', () => {
  const route = parseRoute('#/canvas/ET-1');
  assert.equal(route.view, 'canvases');
  assert.equal(route.key, 'ET-1');
  assert.equal(route.tab, null);
  assert.equal(parseRoute('#/canvas/ET-1/fields').tab, 'fields');
});

test('a malformed key does not throw', () => {
  const route = parseRoute('#/canvas/%E0%A4%A');
  assert.equal(route.view, 'canvases');
  assert.equal(route.key, null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canvasDefaultPageUrl,
  canvasPageUrls,
  pageIsInCanvas,
  shouldOpenCanvasDefault,
} from './canvasNavigation.js';

const ROOT = 'https://montefiore.example/';
const CANCER = 'https://montefiore.example/cancer';

test('a canvas target leads the page list and duplicates are removed', () => {
  const entry = {
    targetUrl: ROOT,
    urls: [CANCER, ROOT, { url: 'https://montefiore.example/cancer?utm_source=x' }],
  };
  assert.deepEqual(canvasPageUrls(entry), [ROOT, CANCER]);
  assert.equal(canvasDefaultPageUrl(entry), ROOT);
});

test('a canvas without a target falls back to its first recorded page', () => {
  const entry = { urls: [CANCER, ROOT] };
  assert.equal(canvasDefaultPageUrl(entry), CANCER);
});

test('a represented page stays put; any other page opens the canvas root', () => {
  const entry = { targetUrl: ROOT, urls: [ROOT, CANCER] };
  assert.equal(pageIsInCanvas(entry, CANCER), true);
  assert.equal(pageIsInCanvas(entry, `${CANCER}?utm_source=newsletter`), true);
  assert.equal(pageIsInCanvas(entry, 'https://montefiore.example/about'), false);
  assert.equal(shouldOpenCanvasDefault(entry, CANCER), null);
  assert.equal(shouldOpenCanvasDefault(entry, 'https://montefiore.example/about'), ROOT);
  assert.equal(shouldOpenCanvasDefault(entry, ROOT), null);
});

test('a canvas with no target and no recorded page never navigates', () => {
  assert.equal(canvasDefaultPageUrl({}), null);
  assert.equal(shouldOpenCanvasDefault({}, CANCER), null);
});

test('a target URL is also a represented page', () => {
  const entry = { targetUrl: ROOT };
  assert.equal(pageIsInCanvas(entry, ROOT), true);
  assert.equal(shouldOpenCanvasDefault(entry, 'https://montefiore.example/elsewhere'), ROOT);
});

test('unsafe stored URLs are ignored', () => {
  assert.deepEqual(canvasPageUrls({ targetUrl: 'javascript:alert(1)', urls: ['data:text/html,x'] }), []);
});

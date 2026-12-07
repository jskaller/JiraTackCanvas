import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canAccessCanvas, canAccessProject } from './scope.js';

const guest = (extra = {}) => ({
  scope: 'guest_create',
  permittedCanvasKeys: ['KAN-1'],
  ...extra,
});

test('a non-guest may reach any canvas', () => {
  assert.equal(canAccessCanvas({ scope: 'create', permittedCanvasKeys: [] }, 'KAN-9'), true);
  assert.equal(canAccessCanvas(null, 'KAN-9'), true);
});

test('a guest may reach a canvas on its key list', () => {
  assert.equal(canAccessCanvas(guest(), 'KAN-1'), true);
});

test('a guest may not reach an unlisted key', () => {
  assert.equal(canAccessCanvas(guest(), 'KAN-2'), false);
});

test('a guest with no key list reaches nothing', () => {
  assert.equal(canAccessCanvas(guest({ permittedCanvasKeys: undefined }), 'KAN-1'), false);
  assert.equal(canAccessCanvas(guest({ permittedCanvasKeys: [] }), 'KAN-1'), false);
});

test('a display name is not a key, so it never matches', () => {
  assert.equal(canAccessCanvas(guest(), 'Shopify + Example.com'), false);
  assert.equal(canAccessCanvas(guest({ permittedCanvasKeys: ['KAN-1'] }), 'kan-1'), false);
});

test('project scope is unchanged', () => {
  assert.equal(canAccessProject('*', 'ANY'), true);
  assert.equal(canAccessProject(['TEST'], 'TEST'), true);
  assert.equal(canAccessProject(['TEST'], 'OTHER'), false);
  assert.equal(canAccessProject(undefined, 'TEST'), false);
});

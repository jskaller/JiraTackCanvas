import assert from 'node:assert/strict';
import { isSeedPin } from './seedPin.js';

const canvasKey = 'KAN-42';

assert.equal(isSeedPin({ key: 'KAN-42', summary: 'Canvas created' }, canvasKey), true);
assert.equal(isSeedPin({ key: 'KAN-42', summary: 'Renamed by someone' }, canvasKey), true);
// A real user pin with the old magic summary is a pin (S9-01).
assert.equal(isSeedPin({ key: 'KAN-43', summary: 'Canvas created' }, canvasKey), false);
assert.equal(isSeedPin({ key: 'KAN-43', summary: '[JiraTack] Canvas created' }, canvasKey), false);
assert.equal(isSeedPin({ key: 'KAN-43', summary: 'Hero image misaligned' }, canvasKey), false);
assert.equal(isSeedPin({ summary: 'Canvas created' }, canvasKey), false);
assert.equal(isSeedPin({ key: 'KAN-42' }, ''), false);
assert.equal(isSeedPin({}, canvasKey), false);
assert.equal(isSeedPin(null, canvasKey), false);

console.log('PASS  seed identity is the canvas key, not the summary label');

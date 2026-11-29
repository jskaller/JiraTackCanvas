import assert from 'node:assert/strict';
import { isJiraTackChrome } from './screenshot.js';

/**
 * Chrome is excluded from every raster by id, because hiding it made the
 * reviewer's panel blink for as long as a capture took (5.90 regression).
 * The overlay check covers its whole subtree; the extra ids are belt and
 * braces for nodes a host page may have moved out of tree (D61).
 */
assert.equal(isJiraTackChrome({ id: 'jiratack-overlay' }), true);
assert.equal(isJiraTackChrome({ id: 'jiratack-viewport-bar' }), true);
assert.equal(isJiraTackChrome({ id: 'jiratack-sidebar' }), true);
assert.equal(isJiraTackChrome({ id: 'jiratack-pins' }), true);
assert.equal(isJiraTackChrome({ id: 'jiratack-text-preview-host' }), true);
assert.equal(isJiraTackChrome({ id: 'jiratack-capture-popover-host' }), true);
assert.equal(isJiraTackChrome({ id: 'jiratack-qa-host' }), true);
assert.equal(isJiraTackChrome({ id: 'jiratack-toast-container' }), true);

// The page itself is never chrome.
assert.equal(isJiraTackChrome({ id: 'app-root' }), false);
assert.equal(isJiraTackChrome(null), false);
assert.equal(isJiraTackChrome({}), false);
assert.equal(isJiraTackChrome({ id: 42 }), false);

console.log('PASS  chrome exclusion');

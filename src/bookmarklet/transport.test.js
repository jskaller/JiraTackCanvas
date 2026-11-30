import assert from 'node:assert/strict';
import { bridgeTimeoutFor } from './transport.js';

/**
 * Per-action bridge budgets (D67).
 *
 * A flat 20 s cap covered every call. `createIssue` uploads each attachment to
 * Jira before it can answer, so a video attachment timed out the bridge even
 * though the ticket had landed. These assertions pin the budgets that make a
 * slow create survivable and keep a stuck chunk quick.
 */

// A create that also attaches a video needs room.
assert.equal(bridgeTimeoutFor('createIssue'), 60000);

// Upload legs are independent and retryable; they must not hold a form open.
assert.equal(bridgeTimeoutFor('uploadScreenshotChunk'), 30000);
assert.equal(bridgeTimeoutFor('beginScreenshotUpload'), 30000);

// Every other call keeps the old budget.
assert.equal(bridgeTimeoutFor('getIssueTypes'), 20000);
assert.equal(bridgeTimeoutFor('createCanvas'), 20000);

// A missing action still resolves to a number, never undefined.
assert.equal(typeof bridgeTimeoutFor(''), 'number');
assert.equal(bridgeTimeoutFor(undefined), 20000);

console.log('PASS  bridge timeouts');

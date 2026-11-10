import assert from 'node:assert/strict';
import { normalizeMetadata, metadataFromIssue } from './metadataModel.js';

const BINDING = 'b'.repeat(64);
let passed = 0;
let failed = 0;

function check(label, actual, expected) {
  try {
    assert.equal(actual, expected);
    passed += 1;
    console.log(`PASS  ${label}`);
  } catch (e) {
    failed += 1;
    console.error(`FAIL  ${label}\n  expected: ${expected}\n  actual:   ${actual}`);
  }
}

const base = {
  pin: { canvas: 'Q3 Marketing', url: 'https://example.com/p?page=2', position: '45.2,32.8', selector: '#hero' },
  version: 1,
};

// bindingId survives normalisation on write
const withBinding = normalizeMetadata({ ...base, bindingId: BINDING });
check('bindingId preserved', withBinding.bindingId, BINDING);

// pairingId survives normalisation on write
const PAIRING = 'c'.repeat(64);
const withPairing = normalizeMetadata({ ...base, pairingId: PAIRING });
check('pairingId preserved', withPairing.pairingId, PAIRING);

// Both survive a read through metadataFromIssue (read-side drop is the trap)
const issue = { properties: { 'com.jiratack.metadata': { ...base, bindingId: BINDING, pairingId: PAIRING } } };
check('bindingId readable', metadataFromIssue(issue).bindingId, BINDING);
check('pairingId readable', metadataFromIssue(issue).pairingId, PAIRING);

// Absent ids stay absent — legacy tickets are valid
check('legacy has no bindingId', 'bindingId' in normalizeMetadata(base), false);
check('legacy has no pairingId', 'pairingId' in normalizeMetadata(base), false);

// Malformed ids are dropped rather than persisted
check('short id dropped', 'bindingId' in normalizeMetadata({ ...base, bindingId: 'abc' }), false);
check('short pairing dropped', 'pairingId' in normalizeMetadata({ ...base, pairingId: 'abc' }), false);
check('uppercase hex dropped', 'bindingId' in normalizeMetadata({ ...base, bindingId: BINDING.toUpperCase() }), false);

// Guest + pin shape unchanged
const guestMeta = normalizeMetadata({
  ...base,
  bindingId: BINDING,
  guest: { name: 'Ada', email: 'ada@example.com' },
});
check('guest preserved', guestMeta.guest.email, 'ada@example.com');
check('version defaults', normalizeMetadata({ pin: base.pin }).version, 1);

// Invalid pins are still rejected
check('missing pin', normalizeMetadata({ version: 1 }), null);
check('empty canvas', normalizeMetadata({ pin: { ...base.pin, canvas: '' } }), null);

// screenshotVersion (D33) survives write and read, and stays absent by default
const versioned = normalizeMetadata({ ...base, screenshotVersion: 2 });
check('screenshotVersion preserved', versioned.screenshotVersion, 2);
check(
  'screenshotVersion readable',
  metadataFromIssue({ properties: { 'com.jiratack.metadata': { ...base, screenshotVersion: 2 } } }).screenshotVersion,
  2,
);
check('legacy has no screenshotVersion', 'screenshotVersion' in normalizeMetadata(base), false);
check('bad screenshotVersion dropped', 'screenshotVersion' in normalizeMetadata({ ...base, screenshotVersion: 1.5 }), false);
check('zero screenshotVersion dropped', 'screenshotVersion' in normalizeMetadata({ ...base, screenshotVersion: 0 }), false);

// textChange (D35) is the machine-readable copy for the post-creation preview
const withTextChange = normalizeMetadata({
  ...base,
  textChange: { original: ' Original headline ', suggested: ' Updated headline ' },
});
check('textChange original trimmed', withTextChange.textChange.original, 'Original headline');
check('textChange suggested trimmed', withTextChange.textChange.suggested, 'Updated headline');
check(
  'textChange readable',
  metadataFromIssue({
    properties: { 'com.jiratack.metadata': { ...base, textChange: { original: 'a', suggested: 'b' } } },
  }).textChange.suggested,
  'b',
);
check('legacy has no textChange', 'textChange' in normalizeMetadata(base), false);
check(
  'incomplete textChange dropped',
  'textChange' in normalizeMetadata({ ...base, textChange: { original: 'a', suggested: '  ' } }),
  false,
);
check(
  'oversize textChange clipped',
  normalizeMetadata({ ...base, textChange: { original: 'x'.repeat(2500), suggested: 'y' } }).textChange.original.length,
  2000,
);

// QA group identity (tranche 2c)
const qaMaster = normalizeMetadata({
  ...base,
  qa: { role: 'master', canvasKey: 'TEST-1', pageUrl: 'https://e.test/p', cycleId: 'c1', reviewer: 'acc-1', raised: 7, accepted: 3 },
});
check('qa master role', qaMaster.qa.role, 'master');
check('qa master counts', `${qaMaster.qa.raised}/${qaMaster.qa.accepted}`, '7/3');
check('qa master canvas key', qaMaster.qa.canvasKey, 'TEST-1');
check(
  'qa tool keeps its id',
  normalizeMetadata({ ...base, qa: { role: 'tool', tool: 'copy-diff' } }).qa.tool,
  'copy-diff',
);
check(
  'qa tool drops a bad tool id',
  'tool' in normalizeMetadata({ ...base, qa: { role: 'tool', tool: 'Copy Doc!' } }).qa,
  false,
);
check('qa without a role is dropped', 'qa' in normalizeMetadata({ ...base, qa: { tool: 'spelling' } }), false);
check(
  'qa degraded flag survives',
  normalizeMetadata({ ...base, qa: { role: 'master', degraded: true } }).qa.degraded,
  true,
);
check(
  'qa survives the read path',
  metadataFromIssue({
    properties: { 'com.jiratack.metadata': { ...base, qa: { role: 'tool', tool: 'spelling' } } },
  }).qa.tool,
  'spelling',
);

// The property is dropped when the issue carries none
check('no property', metadataFromIssue({ properties: {} }), null);

console.log(`\n${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

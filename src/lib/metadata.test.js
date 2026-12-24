import assert from 'node:assert/strict';
import { normalizeMetadata, metadataFromIssue } from './metadataModel.js';
import { MAX_URL_CHARS } from '../shared/urlNormalize.js';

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

// D102: the stored pin URL carries the same 2,048-character ceiling the
// description and createIssue enforce. The number is pinned here (CONTRACTS
// §1.1) as well as the exported constant, so a drift in either is visible.
const URL_CEILING = 2048;
check('url ceiling is 2,048 characters', MAX_URL_CHARS, URL_CEILING);
const atCeiling = `https://example.com/${'p'.repeat(URL_CEILING - 'https://example.com/'.length)}`;
const overCeiling = `${atCeiling}p`;
check('at-ceiling url fixture is exactly 2,048', atCeiling.length, URL_CEILING);
check('over-ceiling url fixture is exactly 2,049', overCeiling.length, URL_CEILING + 1);
check(
  'a 2,048-character url normalises whole',
  normalizeMetadata({ pin: { ...base.pin, url: atCeiling } }).pin.url,
  atCeiling,
);
// Refused, never sliced: a shortened pin URL would not match its page.
check('a 2,049-character url is refused', normalizeMetadata({ pin: { ...base.pin, url: overCeiling } }), null);
check(
  'an oversize url is invisible on the read path too',
  metadataFromIssue({ properties: { 'com.jiratack.metadata': { ...base, pin: { ...base.pin, url: overCeiling } } } }),
  null,
);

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

// QA ticket identity (Q1)
const qaMaster = normalizeMetadata({
  ...base,
  qa: { role: 'epic', canvasKey: 'TEST-1', pageUrl: 'https://e.test/p', cycleId: 'c1', reviewer: 'acc-1', raised: 7, accepted: 3 },
});
check('qa epic role', qaMaster.qa.role, 'epic');
check('qa epic counts', `${qaMaster.qa.raised}/${qaMaster.qa.accepted}`, '7/3');
check('qa epic canvas key', qaMaster.qa.canvasKey, 'TEST-1');
check(
  'qa work keeps its tool id',
  normalizeMetadata({ ...base, qa: { role: 'work', tool: 'copy-diff' } }).qa.tool,
  'copy-diff',
);
check(
  'qa work drops a bad tool id',
  'tool' in normalizeMetadata({ ...base, qa: { role: 'work', tool: 'Copy Doc!' } }).qa,
  false,
);
check('qa without a role is dropped', 'qa' in normalizeMetadata({ ...base, qa: { tool: 'spelling' } }), false);
check(
  'qa degraded flag survives',
  normalizeMetadata({ ...base, qa: { role: 'epic', degraded: true } }).qa.degraded,
  true,
);
check(
  'qa survives the read path',
  metadataFromIssue({
    properties: { 'com.jiratack.metadata': { ...base, qa: { role: 'work', tool: 'spelling' } } },
  }).qa.tool,
  'spelling',
);

// The property is dropped when the issue carries none
check('no property', metadataFromIssue({ properties: {} }), null);
check('a non-x,y position is refused on write', normalizeMetadata({ pin: { ...base.pin, position: '{"x":10,"y":20}' } }), null);
check('an overlong position is refused on write', normalizeMetadata({ pin: { ...base.pin, position: `${'1'.repeat(50)},2` } }), null);

console.log(`\n${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

import assert from 'node:assert/strict';
import { ensureTrustedTypesDefaultPolicy } from './trustedTypes.js';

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

// No Trusted Types support: no policy, no crash.
check('returns null without trustedTypes', ensureTrustedTypesDefaultPolicy({}), null);
check(
  'returns null without createPolicy',
  ensureTrustedTypesDefaultPolicy({ trustedTypes: {} }),
  null,
);

// Existing default policy is reused, never redefined.
const existing = { name: 'existing' };
check(
  'reuses an existing default policy',
  ensureTrustedTypesDefaultPolicy({ trustedTypes: { defaultPolicy: existing } }),
  existing,
);

// Fresh scope: the policy allows text, blocks element creation and scripts.
let created = null;
const scope = {
  trustedTypes: {
    createPolicy(name, rules) {
      created = { name, rules };
      return created;
    },
  },
};
const policy = ensureTrustedTypesDefaultPolicy(scope);
check('creates the default policy', policy && policy.name, 'default');
check('allows the html2canvas probe', policy.rules.createHTML('&#128104;'.repeat(10)), '&#128104;'.repeat(10));
check('allows style text', policy.rules.createHTML('* { pointer-events: all }'), '* { pointer-events: all }');
try {
  policy.rules.createHTML('<img src=x onerror=alert(1)>');
  check('blocks element creation', 'no-throw', 'throw');
} catch {
  check('blocks element creation', 'throw', 'throw');
}
try {
  policy.rules.createScript('alert(1)');
  check('blocks scripts', 'no-throw', 'throw');
} catch {
  check('blocks scripts', 'throw', 'throw');
}

// A page that forbids our policy: fall back to null, never crash.
check(
  'returns null when creation throws',
  ensureTrustedTypesDefaultPolicy({
    trustedTypes: {
      createPolicy() {
        throw new Error('Content Security Policy of your site blocks trusted-types policy');
      },
    },
  }),
  null,
);
check('created exactly one policy', created && created.name, 'default');

console.log(`\n${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * STRUCTURAL guards for the extension / dashboard / bookmarklet-form fixes that
 * have no Node import seam (chrome.* scripts, JSX, DOM form). These assert the
 * source carries the intended call shape; they are not behavioural coverage.
 * The extension harness covers the end-to-end Chrome paths that can run there.
 */

const root = process.cwd();
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('RB-1/RB-2 structural: enrollment ignores a page base URL and stores the server base', () => {
  const background = read('src/extension/background.js');

  // pickEnrollConfig's key list must not include jiraBaseUrl.
  const pickStart = background.indexOf('function pickEnrollConfig(candidate)');
  assert.ok(pickStart >= 0, 'pickEnrollConfig exists');
  const pickEnd = background.indexOf('function configWithServerBase', pickStart);
  const pickBody = background.slice(pickStart, pickEnd);
  assert.doesNotMatch(pickBody, /'jiraBaseUrl'|"jiraBaseUrl"/, 'page jiraBaseUrl is not copied');

  // The server's exchange answer is the authority, stored on every enrollment
  // and guest-code update path.
  assert.match(background, /function serverJiraBaseUrl\(data\)/);
  assert.match(background, /function configWithServerBase\(candidate, data\)/);
  assert.match(background, /cb\(true, null, body\.data \|\| \{\}\);/);
  const writes = background.match(/configWithServerBase\(candidate, data\)/g) || [];
  assert.equal(writes.length, 5, `expected the enrollment and guest-code paths to store the server base, got ${writes.length}`);

  // The options Save goes through the background validation, not a bare write.
  const options = read('src/extension/options.js');
  assert.match(options, /chrome\.runtime\.sendMessage\(\{ type: 'jiratack-connect-config', config \}/);
  assert.match(options, /response\.reason/);
  assert.match(background, /if \(message\.type === 'jiratack-connect-config'\)/);
});

test('RB-5 structural: closing the overlay clears the probe token', () => {
  const background = read('src/extension/background.js');
  assert.match(
    background,
    /rememberTabConfig\(sender\.tab\.id, null\);\s*clearProbeToken\(sender\.tab\.id, function \(\) \{\s*setOverlayOpen\(sender\.tab\.id, false/,
    'the overlay-state close path clears the probe capability',
  );
});

test('RD-10 structural: the connect code is posted only to the Jira origin', () => {
  const app = read('src/custom-ui/dashboard/App.jsx');
  assert.match(app, /function jiraOrigin\(baseUrl\)/);
  assert.match(app, /return url\.protocol === 'https:' \? url\.origin : null;/);
  assert.match(app, /if \(event\.source !== window\.parent\) return;/);
  assert.match(app, /if \(targetOrigin !== '\*' && event\.origin !== targetOrigin\) return;/);
  assert.match(app, /window\.parent\.postMessage\(payload, targetOrigin\);/);
  assert.match(app, /const parentTarget = jiraOrigin\(jiraBaseUrl\);/);
  // The early return happens before the one-time login code is minted.
  const connectStart = app.indexOf('async function handleConnectExtension()');
  const mint = app.indexOf('await createExtensionLogin()', connectStart);
  const guard = app.indexOf('if (!parentTarget)', connectStart);
  assert.ok(connectStart >= 0 && guard > connectStart && mint > guard, 'origin is checked before minting');
  assert.match(app, /'jiratack-extension-connect-result',\s*id,\s*8000,\s*parentTarget,/);
});

test('RB-4 structural: bridge.js relaxes origin on document.domain', () => {
  const bridge = read('src/extension/bridge.js');
  assert.match(bridge, /function documentDomainRelaxed\(\)/);
  assert.match(bridge, /if \(documentDomainRelaxed\(\)\) return '\*';/);
  assert.match(bridge, /if \(documentDomainRelaxed\(\)\) return true;/);
});

test('RC-4/RC-6/RC-7 structural: bookmarklet form fixes are present', () => {
  const form = read('src/bookmarklet/form.js');
  assert.match(form, /recordingDataUrl\.indexOf\(','\) \+ 1/, 'RC-4 strips the data URL prefix');
  assert.match(form, /videoRemove\.style\.display = hasRecording\(\) \? 'inline-block' : 'none';/, 'RC-6 restores Remove visibility');
  assert.match(form, /const visibleBottom = Math\.min\(view\.bottom, footerBar\.top\);/, 'RC-7 uses bar edges');
  assert.match(form, /form\.scrollTop \+= \(box\.bottom - visibleBottom\) \+ 8;/, 'RC-7 scrolls by delta');
});

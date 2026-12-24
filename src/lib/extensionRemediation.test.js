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

test('S1-01/S5-01 structural: connect is dashboard-frame verified, external enroll stays confirmed', () => {
  const background = read('src/extension/background.js');

  // A verified connect stores directly (one click), while external enroll still
  // always stages pending for options confirmation.
  assert.match(background, /function applyVerifiedConfig\(config, options, cb\)/);
  assert.match(background, /var direct = same\s*\|\| \(!stored && opts\.allowFreshStore\)\s*\|\| \(stored && opts\.allowReplace\);/);
  assert.match(background, /applyVerifiedConfig\(config, \{\s*allowFreshStore: true,\s*allowReplace: true,\s*\}?/);
  assert.match(background, /applyVerifiedConfig\(enrolled, \{ allowFreshStore: true \}, function \(outcome\)/);

  // Web-origin connect must carry frame verification or in-page user confirmation.
  assert.match(background, /message\.verifiedDashboard === true \|\| message\.userConfirmed === true/);

  const extStart = background.indexOf('chrome.runtime.onMessageExternal.addListener');
  const extEnd = background.indexOf('// Remember each window', extStart);
  const extHandler = background.slice(extStart, extEnd);
  assert.ok(extStart >= 0 && extEnd > extStart, 'external enroll handler found');
  assert.match(extHandler, /senderOrigin !== apiOrigin/);
  assert.match(extHandler, /applyVerifiedConfig\(config, \{ requireConfirmation: true \}, function \(outcome\)/);
  assert.doesNotMatch(extHandler, /storage\.local\.set\(\{ jiratackConfig:/, 'external enroll never stores directly');

  // Connect binds the exchange response's jira site to the sending tab's site.
  assert.match(background, /var siteOrigin = pageSiteOrigin\(sender\);/);
  assert.match(background, /baseOrigin !== siteOrigin/);
  assert.match(background, /function sameJiraSite\(a, b\)/);
  // open-canvas pins the stored jira site to the sender tab.
  const openStart = background.indexOf('function openCanvasTab(');
  const openEnd = background.indexOf('function startOverlay(', openStart);
  const openBody = background.slice(openStart, openEnd);
  assert.match(openBody, /var siteOrigin = pageSiteOrigin\(sender\);/);
  assert.match(openBody, /siteOrigin !== storedOrigin/);

  // connect.js authenticates the Forge dashboard iframe and falls back to an
  // in-page modal rather than opening the options page.
  const connect = read('src/extension/connect.js');
  assert.match(connect, /var JIRATACK_APP_ID = '47873476-1bf1-4291-9178-a65ef01abd46';/);
  assert.match(connect, /function isDashboardFrame\(source, origin\)/);
  assert.match(connect, /function findFrameBySource\(root, source\)/);
  assert.match(connect, /frames\[i\]\.contentWindow === source/);
  assert.match(connect, /nodes\[j\]\.shadowRoot/);
  assert.ok(connect.includes('atlassian-dev\\.net$/i.test(url.hostname)'));
  assert.match(connect, /url\.pathname[^]*JIRATACK_APP_ID/);
  assert.match(connect, /verifiedDashboard: verified === true/);
  assert.match(connect, /userConfirmed: userConfirmed === true/);
  assert.match(connect, /Only continue if you clicked Connect this browser in JiraTack/);
  assert.match(connect, /if \(isDashboardFrame\(event\.source, event\.origin\)\)/);
  assert.match(connect, /confirmInPage\(/);

  // Options-only messages require an extension page sender and Replace returns
  // a result the UI waits for.
  assert.match(background, /if \(message\.type === 'jiratack-connect-config'\) \{\s*if \(!isExtensionPage\(sender\)\)/);
  assert.match(background, /if \(message\.type === 'jiratack-replace-config'\) \{\s*if \(!isExtensionPage\(sender\)\)/);
  const replaceStart = background.indexOf("if (message.type === 'jiratack-replace-config')");
  const replaceEnd = background.indexOf("if (message.type === 'jiratack-api'", replaceStart);
  const replaceBody = background.slice(replaceStart, replaceEnd);
  assert.match(replaceBody, /sendResponse\(\{ ok: true \}\);/);
  assert.match(replaceBody, /sendResponse\(\{ ok: false, reason:/);

  const options = read('src/extension/options.js');
  assert.match(options, /function configStatus\(config\)/);
  assert.match(options, /Connected to JiraTack on/);
  assert.match(options, /qa\.checked = !\(result && result\[QA_KEY\] === false\)/);
  assert.match(background, /qaTools: !\(pref && pref\.jiratackQaTools === false\)/);
  assert.match(options, /Confirm the JiraTack connection\./);
  assert.match(options, /Connect this browser/);
  assert.match(options, /response\.ok !== true/);
  assert.match(options, /chrome\.storage\.onChanged\.addListener/);
});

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

test('S5-02 structural: bridge carry/resize require the probe token and closing clears carry', () => {
  const bridge = read('src/extension/bridge.js');
  const carryStart = bridge.indexOf("if (data.type === 'carry-overlay')");
  const carryEnd = bridge.indexOf("if (data.type === 'guest-config')", carryStart);
  const carryBody = bridge.slice(carryStart, carryEnd);
  assert.match(carryBody, /probeToken: window\.__jiratackProbeToken \|\| ''/);
  const resizeStart = bridge.indexOf("if (data.type !== 'resize') return;");
  const resizeBody = bridge.slice(resizeStart);
  assert.match(resizeBody, /probeToken: window\.__jiratackProbeToken \|\| ''/);

  const background = read('src/extension/background.js');
  const carryHandler = background.indexOf("if (message.type === 'jiratack-carry-overlay'");
  const carryUntil = background.indexOf("if (message.type === 'jiratack-guest-config'", carryHandler);
  const carryBackground = background.slice(carryHandler, carryUntil);
  assert.match(carryBackground, /withProbeGate\(sender, message, sendResponse/);
  assert.match(carryBackground, /carryOverlay\[sender\.tab\.id\] =/);

  const overlayClose = background.indexOf("if (message.type === 'jiratack-overlay-state'");
  const overlayCloseBlock = background.slice(overlayClose, overlayClose + 1400);
  assert.match(overlayCloseBlock, /delete carryOverlay\[sender\.tab\.id\];/);
  const resizeBgStart = background.indexOf("if (message.type !== 'jiratack-resize'");
  assert.match(background.slice(resizeBgStart, resizeBgStart + 400), /withProbeGate\(sender, message, sendResponse/);
});

test('S8-01 structural: epic panel uses the shared bookmarklet builder', () => {
  const epicPanel = read('src/ui-kit/epic-panel/index.jsx');
  assert.match(epicPanel, /import \{ buildBookmarklet \} from '\.\.\/\.\.\/shared\/bookmarklet\.js';/);
  assert.doesNotMatch(epicPanel, /function buildBookmarklet\(data\)/);
  assert.doesNotMatch(epicPanel, /window\.__jiratackInit\(c\)/);
});

test('S5-03 structural: the probe token uses the platform CSPRNG', () => {
  const background = read('src/extension/background.js');
  const start = background.indexOf('function makeProbeToken()');
  const end = background.indexOf('function setProbeToken(', start);
  const body = background.slice(start, end);
  assert.match(body, /crypto\.getRandomValues\(bytes\)/);
  assert.doesNotMatch(body, /Math\.random|Date\.now/);
});

test('S6-02 structural: uploads are isolated per file and recording, ceiling-checked, and reported', () => {
  const form = read('src/bookmarklet/form.js');
  assert.match(form, /MAX_UPLOAD_BASE64_CHARS/);
  assert.match(form, /MAX_UPLOAD_BYTES/);
  assert.match(form, /failedAttachmentUploads \+= 1/);
  assert.match(form, /attachmentFailures: failedAttachmentUploads/);
  const recordStart = form.indexOf('async function uploadRecordingIfAny');
  const recordBody = form.slice(recordStart, recordStart + 900);
  assert.match(recordBody, /catch \(e\)/);
  const fileStart = form.indexOf('async function uploadFileIfAny');
  const fileBody = form.slice(fileStart, fileStart + 900);
  assert.match(fileBody, /catch \(e\)/);
});

test('S7 structural: phase listener is released and dead wizard fields are gone', () => {
  const qa = read('src/bookmarklet/qa.js');
  assert.match(qa, /function onQaPhase\(event\)/);
  assert.match(qa, /window\.addEventListener\('jiratack:qa-phase', onQaPhase\)/);
  assert.match(qa, /window\.removeEventListener\('jiratack:qa-phase', onQaPhase\)/);
  assert.doesNotMatch(qa, /\.scanning\s*=/);
  assert.doesNotMatch(qa, /justSubmitted/);
});

test('S8-02 structural: the dashboard ping effect stops when connected and shows truncation', () => {
  const app = read('src/custom-ui/dashboard/App.jsx');
  assert.match(app, /if \(extension\.status === 'connected'\) return undefined;/);
  assert.match(app, /\}, \[extension\.status\]\);/);
  assert.match(app, /setTruncated\(data\.truncated === true\)/);
});

test('RC-4/RC-6/RC-7 structural: bookmarklet form fixes are present', () => {
  const form = read('src/bookmarklet/form.js');
  assert.match(form, /recordingDataUrl\.indexOf\(','\) \+ 1/, 'RC-4 strips the data URL prefix');
  assert.match(form, /videoRemove\.style\.display = hasRecording\(\) \? 'inline-block' : 'none';/, 'RC-6 restores Remove visibility');
  assert.match(form, /const visibleBottom = Math\.min\(view\.bottom, footerBar\.top\);/, 'RC-7 uses bar edges');
  assert.match(form, /form\.scrollTop \+= \(box\.bottom - visibleBottom\) \+ 8;/, 'RC-7 scrolls by delta');
});

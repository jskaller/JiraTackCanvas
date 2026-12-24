import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { connect, version, newTarget, targets, waitFor } from './cdp.mjs';
import { startServers } from './server.mjs';
import { clampFilesForRecording } from '../../src/shared/evidenceSlots.js';

/**
 * Extension harness (plan phase 0).
 *
 * Loads the real unpacked extension into a real Chrome, serves fixture pages
 * with hostile CSP, and asserts the SDK runs *in the page's world* — the
 * property the whole channel depends on. No packages, no token, no Jira.
 *
 * A headless browser cannot click a toolbar icon to earn `activeTab`, so the
 * harness builds a temp copy with `<all_urls>` and drives the same injection the
 * background worker performs. The click itself is a manual check.
 */

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const args = new Set(process.argv.slice(2));
const headed = args.has('--headed');
const keep = args.has('--keep');
// A single fixture can be exercised while iterating on one failure; the full
// run remains the default.
const onlyFixture = Array.from(args)
  .find((arg) => arg.startsWith('--fixture='))
  ?.slice('--fixture='.length) || null;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readSdkVersion() {
  const source = fs.readFileSync('src/lib/version.js', 'utf8');
  const match = source.match(/SDK_VERSION\s*=\s*'([^']+)'/);
  if (!match) throw new Error('cannot read SDK_VERSION from src/lib/version.js');
  return match[1];
}

function newestMtime(dir) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const stat = entry.isDirectory() ? newestMtime(full) : fs.statSync(full).mtimeMs;
    if (stat > newest) newest = stat;
  }
  return newest;
}

function prepareBuild() {
  if (!fs.existsSync('dist/extension-chrome/sdk.js')) {
    throw new Error('dist/extension-chrome missing — run `npm run build:extension` first');
  }
  // A stale bundle makes the harness pass on code nobody changed, or fail on
  // code nobody wrote. Refuse rather than measure the wrong build. `src/shared`
  // is bundled into the SDK too (urlNormalize, pinMove), so it is part of the
  // fingerprint.
  const sourceTime = Math.max(
    newestMtime('src/bookmarklet'),
    newestMtime('src/extension'),
    newestMtime('src/shared'),
  );
  const bundleTime = fs.statSync('dist/extension-chrome/sdk.js').mtimeMs;
  if (sourceTime > bundleTime) {
    throw new Error('extension/sdk.js is older than src/bookmarklet — run `npm run build && npm run build:extension`');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiratack-ext-'));
  fs.cpSync('dist/extension-chrome', dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = ['<all_urls>'];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return dir;
}

async function launchChrome(profileDir) {
  const child = spawn(CHROME, [
    headed ? '--window-position=-3000,-3000' : '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const ready = await waitFor(() => (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').trim() : null), { timeout: 20000 });
  if (!ready) throw new Error(`Chrome did not expose a debugging port\n${stderr.slice(-500)}`);

  const [port, wsPath] = ready.split('\n');
  return { child, port: Number(port), wsPath };
}

async function main() {
  const sdkVersion = readSdkVersion();
  const buildDir = prepareBuild();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiratack-profile-'));
  let chrome;

  const servers = await startServers({ sdkVersion });
  try {
    chrome = await launchChrome(profileDir);
    const info = await version(chrome.port);
    const browser = await connect(info.webSocketDebuggerUrl);

    const loaded = await browser.send('Extensions.loadUnpacked', { path: buildDir });
    record('extension loads as unpacked', Boolean(loaded && loaded.id), loaded && loaded.id);

    const optionsTarget = await newTarget(chrome.port, `chrome-extension://${loaded.id}/options.html`);
    const ext = await connect(optionsTarget.webSocketDebuggerUrl);
    await ext.evaluate('1');

    const manifest = JSON.parse(await ext.evaluate('JSON.stringify(chrome.runtime.getManifest())'));
    record('extension context responds', manifest.name === 'JiraTack', manifest.name);

    const config = {
      token: 'fixture-token',
      apiUrl: servers.apiUrl,
      sdkUrl: 'unused-in-extension',
      canvasId: 'universal',
      canvasName: 'Fixture canvas',
      sdkVersion,
      jiraBaseUrl: 'https://example.atlassian.net',
      // background.js sets this; the harness calls init directly, so mirror it
      channel: 'extension',
      qaTools: true,
      // Production extension captures the tab (no DOM raster, so Trusted
      // Types pages work). Most fixtures answer the capture request in-page
      // with a synthetic bitmap; /plain uses the real bridge/background and
      // /fallback returns null to exercise the in-page retry.
      tabScreenshot: true,
    };
    await ext.evaluate(`chrome.storage.local.set({ jiratackConfig: ${JSON.stringify(config)} })`);
    // The QA-pack switch is a browser preference the background reads when it
    // (re)injects the overlay itself, e.g. after the carry-over below.
    await ext.evaluate('chrome.storage.local.set({ jiratackQaTools: true })');

    const stored = await ext.evaluate('chrome.storage.local.get(["jiratackConfig"]).then((r) => Boolean(r.jiratackConfig))');
    record('config persists', stored === true, String(stored));

    // Flow 1 (D46): the dashboard's relay message — not a pasted link — is what
    // signs this browser in. Start from no config, as a fresh install would.
    // The harness context is an extension page, the same internal trust class
    // as the verified dashboard frame, so this is the one-click path.
    await ext.evaluate('chrome.storage.local.remove(["jiratackConfig", "jiratackPendingConfig"])');
    const connectReply = JSON.parse(await ext.evaluate(`new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: 'jiratack-connect',
        apiUrl: ${JSON.stringify(servers.apiUrl)},
        code: ${JSON.stringify(servers.state.loginCode)},
      }, (response) => resolve(JSON.stringify(response)));
    })`) || 'null');
    record(
      'connect: a first connection succeeds in one click',
      Boolean(connectReply && connectReply.ok === true),
      JSON.stringify(connectReply),
    );
    const connectedConfig = JSON.parse(await ext.evaluate(
      'chrome.storage.local.get(["jiratackConfig", "jiratackPendingConfig"]).then((r) => JSON.stringify(r.jiratackConfig || null))',
    ) || 'null');
    const pendingCleared = await ext.evaluate(
      'chrome.storage.local.get(["jiratackPendingConfig"]).then((r) => !r.jiratackPendingConfig)',
    );
    record('connect: no pending config or options detour remains', pendingCleared === true, String(pendingCleared));
    record(
      'connect: a credential is stored',
      Boolean(connectedConfig && typeof connectedConfig.token === 'string' && connectedConfig.token.length > 0),
      JSON.stringify(connectedConfig && {
        token: Boolean(connectedConfig.token),
        accountId: connectedConfig.accountId,
        connectedVia: connectedConfig.connectedVia,
      }),
    );
    record(
      'connect: the stored config is the launcher',
      Boolean(connectedConfig && connectedConfig.canvasId === 'universal' && connectedConfig.apiUrl === servers.apiUrl),
      JSON.stringify(connectedConfig && { canvasId: connectedConfig.canvasId, apiUrl: connectedConfig.apiUrl }),
    );
    const optionsStatus = await waitFor(async () => {
      const text = await ext.evaluate('document.getElementById("status") ? document.getElementById("status").textContent : ""');
      return text && text.startsWith('Connected to JiraTack on https://example.atlassian.net') ? text : null;
    }, { timeout: 3000 });
    record(
      'options: the status reads as a connected sentence, not raw token and API',
      Boolean(optionsStatus && !/token/i.test(optionsStatus)),
      String(optionsStatus),
    );

    // Single use: replaying the same code must not mint a second credential.
    const replay = JSON.parse(await ext.evaluate(`new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: 'jiratack-connect',
        apiUrl: ${JSON.stringify(servers.apiUrl)},
        code: ${JSON.stringify(servers.state.loginCode)},
      }, (response) => resolve(JSON.stringify(response)));
    })`) || 'null');
    record('connect: a used code is refused', Boolean(replay && replay.ok === false), JSON.stringify(replay));

    // Restore the fixture config the rest of the harness runs against.
    await ext.evaluate(`chrome.storage.local.set({ jiratackConfig: ${JSON.stringify(config)} })`);

    // 'universal' is launcher mode (lists canvases); a canvas id fetches pins.
    const fixtures = [
      { path: '/strict', canvasId: 'universal' },
      { path: '/plain', canvasId: 'fixture-canvas' },
      { path: '/form', canvasId: 'fixture-canvas' },
      { path: '/text', canvasId: 'fixture-canvas' },
      { path: '/grammar', canvasId: 'fixture-canvas' },
      { path: '/diff', canvasId: 'fixture-canvas' },
      { path: '/large-assets', canvasId: 'fixture-canvas' },
      { path: '/all-qa', canvasId: 'fixture-canvas' },
      { path: '/repeat', canvasId: 'fixture-canvas' },
      { path: '/fallback', canvasId: 'fixture-canvas' },
    ].filter((fixture) => !onlyFixture || fixture.path === onlyFixture);

    for (const fixture of fixtures) {
      const pageUrl = `${servers.pagesUrl}${fixture.path}`;
      const pageConfig = { ...config, canvasId: fixture.canvasId };
      const pageTarget = await newTarget(chrome.port, pageUrl);
      const page = await connect(pageTarget.webSocketDebuggerUrl);
      await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });

      // Synthetic tab capture (see config.tabScreenshot): headless cannot
      // grant activeTab, so answer the SDK's capture request in-page with a
      // real canvas bitmap. Installed for future documents too, because the
      // cross-URL test navigates and the overlay re-inits there.
      const captureStub = `(() => {
        if (window.__jiratackCaptureStub) return;
        window.__jiratackCaptureStub = true;
        window.__jtCaptureStubCalls = 0;
        window.__jtCaptureStubNulls = 0;
        window.addEventListener('message', (event) => {
          if (event.source !== window) return;
          const data = event.data;
          if (!data || data.source !== 'jiratack' || data.type !== 'capture-tab') return;
          if (typeof data.requestId !== 'string') return;
          const path = window.location.pathname;
          // /plain exercises the real isolated-world bridge and background.
          if (path === '/plain') return;
          // /fallback proves a failed tab capture retries with html2canvas.
          if (path === '/fallback') {
            window.__jtCaptureStubCalls += 1;
            window.__jtCaptureStubNulls += 1;
            window.postMessage({
              source: 'jiratack', type: 'jiratack-capture-tab-result', requestId: data.requestId, dataUrl: null,
            }, '*');
            return;
          }
          let url = null;
          try {
            const w = Math.max(800, window.innerWidth || 800);
            const h = Math.max(600, window.innerHeight || 600);
            const cv = document.createElement('canvas');
            cv.width = w;
            cv.height = h;
            const ctx = cv.getContext('2d');
            if (ctx) {
              ctx.fillStyle = '#f4f5f7';
              ctx.fillRect(0, 0, w, h);
              ctx.fillStyle = '#0052cc';
              ctx.fillRect(0, 0, w, 24);
              ctx.fillStyle = '#172b4d';
              ctx.font = '16px sans-serif';
              ctx.fillText('JiraTack fixture capture', 16, 60);
              url = cv.toDataURL('image/png');
            }
          } catch (e) { url = null; }
          const finish = () => window.postMessage({
            source: 'jiratack',
            type: 'jiratack-capture-tab-result',
            requestId: data.requestId,
            dataUrl: url,
          }, '*');
          // An optional delay lets a test observe the wait itself, not just
          // the form that eventually replaces it.
          const delay = Number(window.__jtCaptureDelayMs) || 0;
          if (delay > 0) window.setTimeout(finish, delay);
          else finish();
        });
      })()`;
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: captureStub });
      await page.evaluate(`(${captureStub})`);

      await waitFor(async () => (await page.evaluate('document.readyState')) === 'complete');

      if (fixture.path === '/plain') {
        const ttProbe = JSON.parse(await page.evaluate(`(() => {
          let rawHtml = 'allowed';
          try {
            const probe = document.createElement('div');
            probe.innerHTML = '';
          } catch (e) { rawHtml = 'blocked'; }
          let policy = 'allowed';
          try {
            trustedTypes.createPolicy('default', {
              createHTML: (value) => String(value),
              createScript: () => { throw new Error('blocked'); },
              createScriptURL: () => { throw new Error('blocked'); },
            });
          } catch (e) { policy = 'blocked'; }
          return JSON.stringify({ rawHtml, policy });
        })()`));
        record('Trusted Types rejects raw innerHTML before JiraTack starts', ttProbe.rawHtml === 'blocked', ttProbe.rawHtml);
        record('Trusted Types fixture forbids a default policy', ttProbe.policy === 'blocked', ttProbe.policy);
      }

      if (fixture.path === '/form') {
        await page.evaluate(`(() => {
          window.__jtPolicyCalls = 0;
          const original = trustedTypes.createPolicy.bind(trustedTypes);
          trustedTypes.createPolicy = function (...args) {
            window.__jtPolicyCalls += 1;
            return original(...args);
          };
        })()`);
      }

      const tabId = await ext.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const hit = tabs.find((t) => (t.url || '').startsWith(${JSON.stringify(pageUrl)}));
        return hit ? hit.id : null;
      })()`);

      if (tabId === null) {
        record(`${fixture}: tab located`, false, 'chrome.tabs.query returned nothing');
        page.close();
        continue;
      }

      // one pin that belongs on this page, so rendering and filters have data
      servers.state.pins = fixture.path === '/repeat' ? [{
        key: 'TEST-N',
        summary: '[JiraTack] Text change: News',
        url: pageUrl,
        selector: '#news-heading',
        pinPosition: '40.0,50.0',
        status: { name: 'To Do', category: 'new' },
        projectKey: 'TEST',
        issueTypeId: '10001',
        // A stored anchor whose path lands on the heading element (not the text
        // node): before the fix this resolved to a box-only preview.
        textChange: {
          original: 'News',
          suggested: 'Snooze',
          anchor: {
            start: { path: [1, 1, 0], offset: 0 },
            end: { path: [1, 1, 0], offset: 1 },
            ancestorSelector: '#news-heading',
          },
        },
      }] : [{
        key: 'TEST-1',
        summary: 'Fixture pin',
        url: pageUrl,
        selector: '#target',
        pinPosition: '40.0,50.0',
        status: { name: 'To Do', category: 'new' },
        projectKey: 'TEST',
        issueTypeId: '10001',
        parentKey: 'TEST-100',
        assignee: { accountId: 'fixture-account-9', displayName: 'Previous Assignee' },
        // Older than the ticket the harness creates, so ordering is provable.
        createdAt: '2026-11-01T10:00:00.000+0000',
      }];

      // The real extension injects the isolated-world bridge before the SDK;
      // mirror that so the preset bar (and recording) exercise the real path.
      await ext.evaluate(`chrome.scripting.executeScript({
        target: { tabId: ${tabId} },
        files: ['bridge.js'],
      })`);

      // The worker authorises probes with a per-overlay token held only in the
      // isolated world. Mirror that setup: the harness injects the bridge and
      // SDK directly instead of going through startOverlay().
      const probeToken = `harness-probe-${tabId}`;
      await ext.evaluate(`new Promise((resolve) => {
        chrome.storage.session.set({ 'probeToken:${tabId}': ${JSON.stringify(probeToken)} }, function () {
          chrome.scripting.executeScript({
            target: { tabId: ${tabId} },
            func: function (token) { window.__jiratackProbeToken = token; },
            args: [${JSON.stringify(probeToken)}],
          }, function () { void chrome.runtime.lastError; resolve('done'); });
        });
      })`);

      await ext.evaluate(`chrome.scripting.executeScript({
        target: { tabId: ${tabId} },
        world: 'MAIN',
        files: ['sdk.js'],
      })`);

      await ext.evaluate(`chrome.scripting.executeScript({
        target: { tabId: ${tabId} },
        world: 'MAIN',
        func: function (cfg) {
          if (typeof window.__jiratackInit !== 'function') return 'no-sdk';
          window.__jiratackInit(cfg);
          return 'called';
        },
        args: [${JSON.stringify(pageConfig)}],
      })`);

      const visible = await waitFor(async () => {
        const state = await page.evaluate(`JSON.stringify({
          init: typeof window.__jiratackInit,
          overlay: !!document.getElementById('jiratack-overlay'),
          sidebar: !!document.getElementById('jiratack-sidebar'),
          canvas: window.__jiratackActiveCanvas || null
        })`);
        const parsed = JSON.parse(state);
        return parsed.overlay && parsed.sidebar ? parsed : null;
      });

      const state = visible || JSON.parse(await page.evaluate(`JSON.stringify({
        init: typeof window.__jiratackInit,
        overlay: !!document.getElementById('jiratack-overlay'),
        sidebar: !!document.getElementById('jiratack-sidebar'),
        canvas: window.__jiratackActiveCanvas || null
      })`));

      record(`${fixture.path}: SDK defined in page world`, state.init === 'function', state.init);
      record(`${fixture.path}: overlay rendered`, state.overlay === true, String(state.overlay));
      record(`${fixture.path}: sidebar rendered`, state.sidebar === true, String(state.sidebar));
      record(`${fixture.path}: init ran with canvas`, Boolean(state.canvas), String(state.canvas));
      if (fixture.path === '/form') {
        const policyCalls = await page.evaluate('window.__jtPolicyCalls');
        record('JiraTack installs no Trusted Types policy', policyCalls === 0, String(policyCalls));
      }

      if (fixture.path === '/strict') {
        // D51: the QA launcher needs both gates - the session claim and the
        // per-browser preference - and it must show tools, not results.
        const qa = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          // The gate turns on when the session exchange lands, which is after
          // the first paint; wait for the switch rather than for a clock.
          let button = null;
          for (let attempt = 0; attempt < 150 && !button; attempt += 1) {
            button = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
            if (!button) await wait(100);
          }
          if (!button) return JSON.stringify({ present: false });
          const label = button.textContent;
          button.click();
          await wait(150);
          const panel = document.getElementById('jiratack-qa-panel');
          return JSON.stringify({
            present: true,
            label,
            open: panel ? getComputedStyle(panel).display !== 'none' : false,
            rows: panel ? panel.querySelectorAll('div').length : 0,
            firstRow: panel ? (panel.textContent || '').slice(0, 40) : '',
          });
        })()`));
        record(
          'qa: the dock switch renders when the pack and the preference are on',
          qa.present === true && qa.open === true && qa.rows >= 13 && qa.label === 'QA tools',
          JSON.stringify(qa),
        );

        const qaNoCanvas = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const notice = document.querySelector('[data-qa-canvas-notice="true"]');
          const create = document.querySelector('[data-qa-create-ticket="grammar"]');
          const row = document.querySelector('[data-qa-row="grammar"]');
          const before = {
            noticeVisible: Boolean(notice && !notice.hidden && getComputedStyle(notice).display !== 'none'),
            noticeText: notice ? notice.textContent : '',
            createDisabled: Boolean(create && create.disabled),
            createTitle: create ? create.title : '',
          };
          if (row) row.click();
          await wait(200);
          const bar = document.querySelector('[data-qa-workspace="true"]');
          return JSON.stringify({
            ...before,
            workspaceOpened: Boolean(bar && !bar.hidden),
          });
        })()`));
        record(
          'qa: without a canvas the panel explains why and disables Scan',
          qaNoCanvas.noticeVisible === true
            && /Open a canvas first/.test(String(qaNoCanvas.noticeText))
            && /choose a canvas/i.test(String(qaNoCanvas.noticeText))
            && qaNoCanvas.createDisabled === true
            && qaNoCanvas.createTitle === 'Open a canvas first'
            && qaNoCanvas.workspaceOpened === false,
          JSON.stringify(qaNoCanvas),
        );

        const launcherFolders = JSON.parse(await page.evaluate(`(() => {
          const headers = Array.from(document.querySelectorAll('.jiratack-canvas-folder'));
          const expanded = headers.filter((header) => header.getAttribute('aria-expanded') === 'true');
          const openBodies = Array.from(document.querySelectorAll('.jiratack-canvas-folder-items'))
            .filter((body) => !body.hidden);
          return JSON.stringify({
            headers: headers.length,
            expanded: expanded.length,
            openBodies: openBodies.length,
            firstName: headers[0] ? headers[0].textContent : '',
            rows: document.querySelectorAll('.jiratack-canvas-row').length,
          });
        })()`));
        record(
          'launcher: folders group the canvas list, one open at a time',
          launcherFolders.headers === 2
            && launcherFolders.expanded === 1
            && launcherFolders.openBodies === 1
            && /Production -Nero/.test(String(launcherFolders.firstName))
            && launcherFolders.rows === 2,
          JSON.stringify(launcherFolders),
        );
        const launcherAccordion = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const headers = Array.from(document.querySelectorAll('.jiratack-canvas-folder'));
          headers[1].click();
          await wait(80);
          const open = Array.from(document.querySelectorAll('.jiratack-canvas-folder-items'))
            .filter((body) => !body.hidden);
          const expanded = headers.map((header) => header.getAttribute('aria-expanded'));
          headers[0].click();
          await wait(80);
          return JSON.stringify({ openBodies: open.length, expanded });
        })()`));
        record(
          'launcher: opening a folder closes the previous one',
          launcherAccordion.openBodies === 1
            && launcherAccordion.expanded.join(',') === 'false,true',
          JSON.stringify(launcherAccordion),
        );

        // The chooser remembers the canvas it came from, so Cancel returns to
        // it. Run before QA loads its packs: cancelling restores the canvas and
        // the later QA assertions then start from a clean state.
        const cancelSwitch = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          let row = document.querySelector('.jiratack-canvas-row');
          if (!row) return JSON.stringify({ ok: false, reason: 'no-row' });
          row.click();
          await wait(1400);
          const switchButton = document.querySelector('.jiratack-switch-canvas');
          if (!switchButton) return JSON.stringify({ ok: false, reason: 'no-switch' });
          switchButton.click();
          await wait(400);
          const cancel = document.querySelector('.jiratack-cancel-switch');
          if (!cancel) return JSON.stringify({ ok: false, reason: 'no-cancel' });
          cancel.click();
          await wait(1500);
          return JSON.stringify({
            ok: true,
            active: window.__jiratackActiveCanvas,
            switchBack: Boolean(document.querySelector('.jiratack-switch-canvas')),
            cancelGone: !document.querySelector('.jiratack-cancel-switch'),
          });
        })()`));
        record(
          'launcher: switching canvases can be cancelled',
          cancelSwitch.ok === true
            && cancelSwitch.active === 'TEST-1'
            && cancelSwitch.switchBack === true
            && cancelSwitch.cancelGone === true,
          JSON.stringify(cancelSwitch),
        );

        // Q7: decisions are keyed by canvas+page, so triage needs an open
        // canvas. The cancel check above already selected one; otherwise pick
        // the first in the launcher.
        const qaCanvas = await page.evaluate(`(async () => {
          const started = Date.now();
          if (window.__jiratackActiveCanvas === 'TEST-1') return 'selected';
          let button = null;
          while (Date.now() - started < 20000) {
            button = document.querySelector('.jiratack-canvas-button');
            if (button) break;
            await new Promise((r) => window.setTimeout(r, 100));
          }
          if (!button) {
            const sidebar = document.getElementById('jiratack-sidebar');
            return 'no-canvas-button:' + (sidebar ? sidebar.textContent.slice(0, 160) : 'no-sidebar');
          }
          button.click();
          while (Date.now() - started < 25000) {
            if (window.__jiratackActiveCanvas === 'TEST-1') return 'selected';
            await new Promise((r) => window.setTimeout(r, 100));
          }
          return 'timeout:' + String(window.__jiratackActiveCanvas);
        })()`);
        record(
          'qa: a canvas can be selected before triage',
          qaCanvas === 'selected',
          String(qaCanvas),
        );
        const qaCanvasGate = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const notice = document.querySelector('[data-qa-canvas-notice="true"]');
          const create = document.querySelector('[data-qa-create-ticket="grammar"]');
          for (let attempt = 0; attempt < 50; attempt += 1) {
            if (notice && notice.hidden && create && !create.disabled) break;
            await wait(100);
          }
          return JSON.stringify({
            noticeHidden: Boolean(notice && notice.hidden),
            createDisabled: Boolean(create && create.disabled),
            createTitle: create ? create.title : '',
          });
        })()`));
        record(
          'qa: opening a canvas clears the notice and enables Scan',
          qaCanvasGate.noticeHidden === true && qaCanvasGate.createDisabled === false,
          JSON.stringify(qaCanvasGate),
        );

        const sidebarChrome = JSON.parse(await page.evaluate(`(() => {
          const header = document.querySelector('#jiratack-sidebar .jiratack-sidebar-header');
          const button = header ? header.querySelector('.jiratack-switch-canvas') : null;
          return JSON.stringify({
            text: header ? header.textContent : '',
            version: header ? header.dataset.jtVersion : '',
            switchLabel: button ? button.textContent : '',
            switchBg: button ? getComputedStyle(button).backgroundColor : '',
          });
        })()`));
        record(
          'sidebar: build stamps are gone and Switch Canvas is primary',
          !/SDK|enrolled/.test(String(sidebarChrome.text))
            && Boolean(sidebarChrome.version)
            && sidebarChrome.switchLabel === 'Switch Canvas'
            && sidebarChrome.switchBg === 'rgb(12, 102, 228)',
          JSON.stringify(sidebarChrome),
        );

        // Regression pin (tranche 1): adding identity and decisions must not
        // change what an untouched tool shows before it has run. Since D84 an
        // untouched tool shows no badge at all rather than the words "Not run".
        const qaRows = JSON.parse(await page.evaluate(`(() => {
          const badges = Array.from(document.querySelectorAll('[data-qa-badge]'));
          return JSON.stringify({
            count: badges.length,
            quiet: badges.filter((node) => node.hidden === true && !node.textContent).length,
          });
        })()`));
        record(
          'qa: every tool row starts quiet, with no status to report',
          qaRows.count >= 11 && qaRows.quiet === qaRows.count,
          JSON.stringify(qaRows),
        );

        // Panel shell (tranche 2a): width, order and the resize grip.
        const qaShell = JSON.parse(await page.evaluate(`(() => {
          const panel = document.getElementById('jiratack-qa-panel');
          const grip = document.querySelector('[data-qa-grip]');
          const names = Array.from(document.querySelectorAll('[data-qa-name]'))
            .map((node) => node.textContent);
          return JSON.stringify({
            width: panel ? Number(panel.dataset.qaWidth) : 0,
            grip: Boolean(grip),
            names,
          });
        })()`));
        const sortedNames = qaShell.names.slice().sort((a, b) => a.localeCompare(b));
        record(
          'qa: the panel opens at 480 px with a resize grip',
          qaShell.width === 480 && qaShell.grip === true,
          JSON.stringify({ width: qaShell.width, grip: qaShell.grip }),
        );
        record(
          'qa: tools are listed alphabetically',
          qaShell.names.length >= 11 && JSON.stringify(qaShell.names) === JSON.stringify(sortedNames),
          qaShell.names.slice(0, 3).join(', '),
        );

        // Header: the pixel readout was internal debug residue; the switch and
        // the window controls share one compact row.
        const qaHeadGap = JSON.parse(await page.evaluate(`(() => {
          const panel = document.getElementById('jiratack-qa-panel');
          const label = panel ? panel.querySelector('[data-qa-width-label]') : null;
          const wide = panel ? panel.querySelector('[data-qa-wide]') : null;
          const close = panel ? panel.querySelector('button[aria-label="Close QA tools"]') : null;
          const switcher = panel ? panel.querySelector('[data-qa-switch]') : null;
          if (!wide || !close) return JSON.stringify({ ok: false });
          const a = wide.getBoundingClientRect();
          const b = close.getBoundingClientRect();
          const s = switcher ? switcher.getBoundingClientRect() : null;
          return JSON.stringify({
            ok: true,
            widthLabel: Boolean(label),
            gap: Math.round(b.left - a.right),
            gapLeft: s ? Math.round(a.left - s.right) : null,
          });
        })()`));
        record(
          'qa: the header drops the pixel readout and keeps its controls together',
          qaHeadGap.ok === true
            && qaHeadGap.widthLabel === false
            && qaHeadGap.gap >= 0
            && qaHeadGap.gap <= 24
            && qaHeadGap.gapLeft > 0,
          JSON.stringify(qaHeadGap),
        );

        // Index → workspace → back (D82). One tool takes the panel; the list is
        // out of the way, and the back bar restores it.
        const workspace = JSON.parse(await page.evaluate(`(async () => {
          const rows = Array.from(document.querySelectorAll('#jiratack-qa-panel [data-qa-row]'));
          if (rows.length < 3) return JSON.stringify({ ok: false, reason: 'few rows' });
          const target = rows[1];
          target.click();
          await new Promise((r) => window.setTimeout(r, 120));
          const back = document.querySelector('[data-qa-back]');
          const visibleRows = rows.filter((row) => !row.hidden).length;
          const details = target.querySelector('[data-qa-details]');
          const opened = {
            title: (document.querySelector('[data-qa-workspace-title]') || {}).textContent || '',
            name: (target.querySelector('[data-qa-name]') || {}).textContent || '',
            visibleRows,
            backVisible: Boolean(back) && !back.hidden,
            detailsOpen: details ? details.hidden === false : null,
            barVisible: (() => {
              const bar = document.querySelector('[data-qa-workspace]');
              return bar ? getComputedStyle(bar).display !== 'none' : false;
            })(),
            rowHeadHidden: (() => {
              const line = target.querySelector('[data-qa-row-head]');
              return line ? (line.hidden === true && getComputedStyle(line).display === 'none') : null;
            })(),
            scanVisible: (() => {
              const button = target.querySelector('[data-qa-create-ticket]');
              return button ? Boolean(button.offsetParent) : null;
            })(),
          };
          if (back) back.click();
          await new Promise((r) => window.setTimeout(r, 120));
          const barEl = document.querySelector('[data-qa-workspace]');
          const lineAfter = target.querySelector('[data-qa-row-head]');
          return JSON.stringify({
            ok: true,
            opened,
            after: {
              visibleRows: rows.filter((row) => !row.hidden).length,
              barHidden: barEl ? (barEl.hidden === true && getComputedStyle(barEl).display === 'none') : null,
              detailsClosed: details ? details.hidden === true : null,
              rowHeadVisible: lineAfter ? (!lineAfter.hidden && getComputedStyle(lineAfter).display !== 'none') : null,
            },
          });
        })()`));
        record(
          'qa: a tool opens as a workspace with its own title',
          workspace.ok === true
            && workspace.opened.visibleRows === 1
            && workspace.opened.backVisible === true
            && workspace.opened.barVisible === true
            && workspace.opened.detailsOpen === true
            && workspace.opened.rowHeadHidden === true
            && workspace.opened.scanVisible === false
            && workspace.after.rowHeadVisible === true
            && workspace.opened.title === workspace.opened.name,
          JSON.stringify(workspace.opened || workspace),
        );

        // A class that sets `display` outranks [hidden]; Cancel used to sit
        // next to Rerun because of it (D85).
        const hiddenControls = JSON.parse(await page.evaluate(`(() => {
          const cancel = document.querySelector('[data-qa-cancel]');
          const back = document.querySelector('[data-qa-back]');
          return JSON.stringify({
            cancelHidden: cancel ? cancel.hidden : null,
            cancelDisplay: cancel ? getComputedStyle(cancel).display : null,
            backDisplay: back ? getComputedStyle(back).display : null,
          });
        })()`));
        record(
          'qa: a hidden button is actually hidden',
          hiddenControls.cancelHidden === true && hiddenControls.cancelDisplay === 'none',
          JSON.stringify(hiddenControls),
        );
        record(
          'qa: back returns to the full tool list',
          workspace.ok === true
            && workspace.after.visibleRows >= 11
            && workspace.after.barHidden === true
            && workspace.after.detailsClosed === true,
          JSON.stringify(workspace.after || workspace),
        );

        // Tool names are readable and the per-tool Scan button is a real target (D125/D141).
        const scale = JSON.parse(await page.evaluate(`(() => {
          const name = document.querySelector('[data-qa-name]');
          const create = document.querySelector('[data-qa-create-ticket]');
          const row = document.querySelector('[data-qa-row]');
          return JSON.stringify({
            nameSize: name ? getComputedStyle(name).fontSize : null,
            nameWeight: name ? getComputedStyle(name).fontWeight : null,
            createLabel: create ? create.textContent : null,
            createHeight: create ? Math.round(create.getBoundingClientRect().height) : null,
            rowHeight: row ? Math.round(row.getBoundingClientRect().height) : null,
            runButtonsInRows: Array.from(document.querySelectorAll('[data-qa-row] > div:first-child [data-qa-run]')).length,
          });
        })()`));
        record(
          'qa: tool names are 13px and Scan is a full-size target',
          scale.nameSize === '13px' && String(scale.nameWeight) === '600'
            && scale.createLabel === 'Scan' && scale.createHeight >= 28
            && scale.runButtonsInRows === 0,
          JSON.stringify(scale),
        );

        // Nothing may scroll sideways, at any dock width (D82/D83). A long
        // unbreakable token used to push the whole workspace off-panel, which
        // reads as the tool "not fitting" rather than as overflow.
        const widths = JSON.parse(await page.evaluate(`(async () => {
          const panel = document.getElementById('jiratack-qa-panel');
          const list = panel.querySelector('[data-qa-rows]') ? panel : panel;
          const rows = Array.from(panel.querySelectorAll('[data-qa-row]'));
          const out = [];
          for (const width of [320, 480]) {
            panel.dataset.qaWidth = String(width);
            panel.style.width = width + 'px';
            // Open the widest content: the workspace of the first tool.
            if (rows[0]) rows[0].click();
            await new Promise((r) => window.setTimeout(r, 80));
            const scroller = panel.querySelector('div[style*="overflow-y"]') || list;
            const details = panel.querySelector('[data-qa-row] [data-qa-details]');
            out.push({
              width,
              panelOverflow: panel.scrollWidth - panel.clientWidth,
              scrollerLeft: scroller ? scroller.scrollLeft : null,
              contentOverflow: scroller ? scroller.scrollWidth - scroller.clientWidth : null,
              detailsOverflow: details ? details.scrollWidth - details.clientWidth : null,
            });
            const back = panel.querySelector('[data-qa-back]');
            if (back) back.click();
            await new Promise((r) => window.setTimeout(r, 60));
          }
          return JSON.stringify(out);
        })()`));
        const overflowBad = widths.filter((entry) => entry.panelOverflow > 0
          || (entry.scrollerLeft || 0) !== 0
          || (entry.contentOverflow || 0) > 0
          || (entry.detailsOverflow || 0) > 0);
        record(
          'qa: nothing scrolls sideways, even at the narrowest width',
          widths.length === 2 && overflowBad.length === 0,
          JSON.stringify(widths),
        );

        const qaResize = JSON.parse(await page.evaluate(`(async () => {
          const panel = document.getElementById('jiratack-qa-panel');
          const grip = document.querySelector('[data-qa-grip]');
          if (!grip) return JSON.stringify({ ok: false });
          const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const press = (key) => grip.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
          grip.focus();
          // The dock is on the right, so widening is ArrowLeft.
          press('ArrowLeft');
          press('ArrowLeft');
          await frame();
          await new Promise((r) => setTimeout(r, 350)); // let the 0.2s margin transition settle
          const grown = Number(panel.dataset.qaWidth);
          const stored = window.localStorage.getItem('jiratack:qaWidth');
          // The page must reserve exactly the dock's width (D78); a stale
          // reservation is the gap/overlap this assertion exists for.
          const reservedGrown = getComputedStyle(document.documentElement).marginRight;
          press('ArrowRight');
          press('ArrowRight');
          await frame();
          await new Promise((r) => setTimeout(r, 350));
          const reservedReset = getComputedStyle(document.documentElement).marginRight;
          return JSON.stringify({
            ok: true,
            grown,
            stored,
            reset: Number(panel.dataset.qaWidth),
            reservedGrown,
            reservedReset,
          });
        })()`));
        record(
          'qa: the panel width is adjustable and remembered',
          qaResize.ok === true && qaResize.grown === 520 && qaResize.stored === '520' && qaResize.reset === 480,
          JSON.stringify(qaResize),
        );
        record(
          'qa: resizing the dock re-reserves the page width',
          qaResize.reservedGrown === '520px' && qaResize.reservedReset === '480px',
          JSON.stringify(qaResize),
        );

        const sidebarResize = JSON.parse(await page.evaluate(`(() => {
          const sidebar = document.getElementById('jiratack-sidebar');
          const grip = document.querySelector('[data-sidebar-grip]');
          if (!grip) return JSON.stringify({ ok: false, reason: 'no-grip' });
          const before = Number.parseFloat(sidebar.style.width) || 0;
          const press = (key) => grip.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
          grip.focus();
          press('ArrowLeft');
          const grown = Number.parseFloat(sidebar.style.width);
          const stored = window.localStorage.getItem('jiratack:sidebarWidth');
          press('ArrowRight');
          return JSON.stringify({
            ok: true,
            before,
            grown,
            stored,
            reset: Number.parseFloat(sidebar.style.width),
          });
        })()`));
        record(
          'qa: the ticket sidebar is resizable and remembered',
          sidebarResize.ok === true
            && sidebarResize.grown === sidebarResize.before + 20
            && sidebarResize.stored === String(sidebarResize.grown)
            && sidebarResize.reset === sidebarResize.before,
          JSON.stringify(sidebarResize),
        );

        // The first real tool: running it must move the row out of "Not run".
        const qaRun = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="network"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 3000) {
            const state = document.querySelector('[data-qa-state="network"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) return text;
            await new Promise((r) => window.setTimeout(r, 50));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the network scan runs and reports a result',
          qaRun !== 'no-button' && qaRun !== 'timeout',
          String(qaRun),
        );

        const qaAssets = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="missing-assets"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 3000) {
            const state = document.querySelector('[data-qa-state="missing-assets"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) return text;
            await new Promise((r) => window.setTimeout(r, 50));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the missing-assets scan runs and reports a result',
          qaAssets !== 'no-button' && qaAssets !== 'timeout',
          String(qaAssets),
        );

        // The link checker must actually probe: the fixture page links one good
        // URL and one that 404s, and the service worker is the only thing that
        // can read the status of either.
        const qaLinks = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="links"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 8000) {
            const state = document.querySelector('[data-qa-state="links"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) {
              // The headline says "2 broken"; how many pages were crawled is
              // coverage, so it sits behind Details (D86).
              const detail = document.querySelector('[data-qa-detail-body="links"]');
              return text + ' \u00b7 ' + (detail ? detail.textContent : '');
            }
            await new Promise((r) => window.setTimeout(r, 100));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the link check probes through the service worker',
          /broken/.test(String(qaLinks)),
          String(qaLinks),
        );
        record(
          'qa: the link check crawls same-site pages and parses their links',
          /2 broken/.test(String(qaLinks)) && /[2-9] pages/.test(String(qaLinks)),
          String(qaLinks),
        );

        // --- C-3 regression (Step 2): the service worker must never act as a
        // cookie-bearing fetch/probing oracle for an arbitrary web page. -----
        // Drive the real page -> bridge -> worker chain from the page world and
        // spy on self.fetch inside the worker. The test captures and restores
        // the tab's overlay/token state so it is non-invasive, and it works
        // both before and after the overlay-gate fix is applied.
        {
          const swTargets = await targets(chrome.port);
          const swTarget = (swTargets || []).find(
            (t) => t.type === 'service_worker' && String(t.url || '').indexOf('background.js') >= 0,
          );
          const sw = swTarget ? await connect(swTarget.webSocketDebuggerUrl) : null;

          if (!sw) {
            record('C-3: a service worker target is available to spy on', false, 'no service worker target');
          } else {
            // Capture original state so teardown restores it exactly (the harness
            // or a future gate fix may already have the overlay flag set).
            const before = JSON.parse(await ext.evaluate(`(async () => {
              const flag = await chrome.storage.session.get('overlay:${tabId}');
              const token = await new Promise((resolve) => {
                chrome.scripting.executeScript({
                  target: { tabId: ${tabId} },
                  func: function () { return window.__jiratackProbeToken || ''; },
                }, function (r) { void chrome.runtime.lastError; resolve((r && r[0] && r[0].result) || ''); });
              });
              return JSON.stringify({ overlayFlag: Boolean(flag['overlay:${tabId}']), token: token });
            })()`));

            // Record every fetch with its credentials; a passive observer also
            // captures the relayed probe messages. Test-only URLs are answered
            // with a synthetic Response so the (timeout-less) pinned project
            // fetch never touches the real network. Everything else delegates.
            await sw.evaluate(`(() => {
              self.__jtC3FetchCalls = [];
              self.__jtC3ProbeMsgs = [];
              if (!self.__jtC3SpyInstalled) {
                self.__jtC3SpyInstalled = true;
                self.__jtC3OriginalFetch = self.fetch;
                self.fetch = function (input, init) {
                  try {
                    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
                    self.__jtC3FetchCalls.push({ url: String(url), credentials: (init && init.credentials) || '' });
                    if (/attacker\\.invalid|example\\.atlassian\\.net|example\\.com\\/c3/.test(String(url))) {
                      return Promise.resolve(new Response('{"values":[]}', {
                        status: 200, headers: { 'content-type': 'application/json' },
                      }));
                    }
                  } catch (e) {}
                  return self.__jtC3OriginalFetch.apply(self, arguments);
                };
                self.__jtC3MsgListener = function (message) {
                  try {
                    if (message && (message.type === 'jiratack-link-check'
                      || message.type === 'jiratack-projects' || message.type === 'jiratack-asset-check')) {
                      self.__jtC3ProbeMsgs.push({
                        type: message.type,
                        probeToken: typeof message.probeToken === 'string' ? message.probeToken : '(absent)',
                        jiraBaseUrl: typeof message.jiraBaseUrl === 'string' ? message.jiraBaseUrl : '(absent)',
                      });
                    }
                  } catch (e) {}
                };
                chrome.runtime.onMessage.addListener(self.__jtC3MsgListener);
              }
            })()`);

            const postRequest = async (type, extra, resultType) => page.evaluate(`new Promise((resolve) => {
              const requestId = 'c3req-' + Date.now() + '-' + Math.random().toString(36).slice(2);
              let settled = false;
              const finish = (value) => {
                if (settled) return;
                settled = true;
                window.removeEventListener('message', handler);
                resolve(JSON.stringify(value));
              };
              const handler = (event) => {
                if (event.source !== window) return;
                const d = event.data;
                if (!d || d.source !== 'jiratack' || d.type !== ${JSON.stringify(resultType)} || d.requestId !== requestId) return;
                finish(d.result);
              };
              window.addEventListener('message', handler);
              window.postMessage(Object.assign({ source: 'jiratack', type: ${JSON.stringify(type)}, requestId: requestId }, ${JSON.stringify(extra)}), '*');
              setTimeout(() => finish({ ok: null, reason: 'timeout' }), 4000);
            })`);
            const fetchCalls = async () => JSON.parse(await sw.evaluate('JSON.stringify(self.__jtC3FetchCalls || [])'));
            const probeMsgs = async () => JSON.parse(await sw.evaluate('JSON.stringify(self.__jtC3ProbeMsgs || [])'));
            const resetSpies = async () => { await sw.evaluate('self.__jtC3FetchCalls = []; self.__jtC3ProbeMsgs = [];'); };
            const setIsolatedToken = async (value) => ext.evaluate(`new Promise((resolve) => {
              chrome.scripting.executeScript({
                target: { tabId: ${tabId} },
                func: function (v) { if (v === null) delete window.__jiratackProbeToken; else window.__jiratackProbeToken = v; },
                args: [${JSON.stringify(value)}],
              }, function () { void chrome.runtime.lastError; resolve('done'); });
            })`);
            const setOverlayFlag = async (present) => ext.evaluate(`new Promise((resolve) => {
              const key = 'overlay:${tabId}';
              if (${JSON.stringify(present)}) {
                const p = {}; p[key] = true;
                chrome.storage.session.set(p, function () { void chrome.runtime.lastError; resolve('done'); });
              } else {
                chrome.storage.session.remove([key], function () { void chrome.runtime.lastError; resolve('done'); });
              }
            })`);

            // (a) Unauthorised page probe: clear the isolated-world token and
            // ask the worker to probe an attacker URL from the page world.
            await resetSpies();
            await setIsolatedToken(null);
            const unauthResult = JSON.parse(await postRequest('link-check-request', {
              links: ['https://attacker.invalid/c3-probe'], baseHost: '', depth: 0,
            }, 'link-check-result'));
            const unauthCalls = await fetchCalls();
            const unauthMsgs = await probeMsgs();
            record(
              'C-3 (a): the bridge relays an empty probeToken for an unauthorised probe',
              unauthMsgs.some((m) => m.type === 'jiratack-link-check' && m.probeToken === ''),
              JSON.stringify(unauthMsgs),
            );
            record(
              'C-3 (a): the worker refuses the unauthorised probe',
              Boolean(unauthResult) && unauthResult.ok === false,
              JSON.stringify(unauthResult),
            );
            record(
              'C-3 (a): no fetch is made to the attacker URL',
              !unauthCalls.some((c) => /attacker\.invalid/.test(c.url)),
              JSON.stringify(unauthCalls.filter((c) => /attacker\.invalid/.test(c.url))),
            );

            // Restore the valid token and make the overlay gate satisfiable for
            // the legitimate-path checks below (captured state restored at end).
            await setIsolatedToken(before.token);
            await setOverlayFlag(true);

            // (b) A page-supplied jiraBaseUrl must not steer the project fetch
            // to the attacker host: loadProjects pins the stored base URL.
            await resetSpies();
            const projectsResult = JSON.parse(await postRequest('projects-request', {
              jiraBaseUrl: 'https://attacker.invalid',
            }, 'projects-result'));
            const projectsCalls = await fetchCalls();
            const projectsMsgs = await probeMsgs();
            record(
              'C-3 (b): the bridge does not forward a page-supplied jiraBaseUrl',
              projectsMsgs.filter((m) => m.type === 'jiratack-projects').every((m) => m.jiraBaseUrl === '(absent)'),
              JSON.stringify(projectsMsgs),
            );
            record(
              'C-3 (b): no project fetch goes to the attacker host',
              !projectsCalls.some((c) => /attacker\.invalid/.test(c.url)),
              JSON.stringify(projectsCalls.filter((c) => /attacker\.invalid/.test(c.url))),
            );
            record(
              'C-3 (b): the project fetch uses the stored Jira base URL',
              projectsCalls.some((c) => /example\.atlassian\.net\/rest\/api\/3\/project\/search/.test(c.url)),
              JSON.stringify(projectsCalls.map((c) => c.url)) + ' result:' + JSON.stringify(projectsResult && projectsResult.ok),
            );

            // (c) A legitimate link probe must not carry the browser's cookies.
            await resetSpies();
            await postRequest('link-check-request', {
              links: ['https://example.com/c3-legit'], baseHost: '', depth: 0,
            }, 'link-check-result');
            const probeCalls = (await fetchCalls()).filter((c) => /example\.com\/c3/.test(c.url));
            record(
              'C-3 (c): the legitimate probe actually ran in the worker',
              probeCalls.length > 0,
              JSON.stringify(probeCalls),
            );
            record(
              'C-3 (c): every probe fetch uses credentials omit (not include)',
              probeCalls.length > 0 && probeCalls.every((c) => c.credentials === 'omit'),
              JSON.stringify(probeCalls),
            );

            // Teardown: restore captured tab state and the SW spy.
            await setOverlayFlag(before.overlayFlag);
            await setIsolatedToken(before.token);
            await sw.evaluate(`(() => {
              try { if (self.__jtC3OriginalFetch) self.fetch = self.__jtC3OriginalFetch; } catch (e) {}
              try { if (self.__jtC3MsgListener) chrome.runtime.onMessage.removeListener(self.__jtC3MsgListener); } catch (e) {}
            })()`);
            sw.close();
          }
        }

        // One severity is one list, so the chips would only repeat the count
        // ("All (4)  Warnings (4)"): they stay hidden (D86).
        const qaFilter = JSON.parse(await page.evaluate(`(() => {
          const filters = document.querySelector('[data-qa-filters="links"]');
          const rows = Array.from(document.querySelectorAll('[data-qa-rows="links"] [data-qa-status]'));
          return JSON.stringify({
            hidden: filters ? filters.hidden : null,
            statuses: Array.from(new Set(rows.map((row) => row.dataset.qaStatus))),
            rows: rows.length,
          });
        })()`));
        record(
          'qa: a single-severity result shows no filter chips',
          qaFilter.hidden === true && qaFilter.statuses.length === 1 && qaFilter.rows > 0,
          JSON.stringify(qaFilter),
        );

        // A batch finding has a full version too (D86): the row keeps one line,
        // the detail bar carries the sentence and both decisions.
        const qaBatchBar = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const all = document.querySelector('[data-qa-filter="links:all"]');
          if (all) {
            all.click();
            await wait(150);
          }
          const row = document.querySelector('[data-qa-rows="links"] [data-qa-key]');
          if (!row) return JSON.stringify({ ok: false, reason: 'no-row' });
          row.click();
          await wait(200);
          const bar = document.querySelector('[data-qa-review-bar]');
          const title = bar ? (bar.querySelector('[data-qa-review-count]') || {}).textContent : '';
          const currentRow = document.querySelector('[data-qa-rows="links"] [data-qa-current="true"]');
          const selectedRow = document.querySelector('[data-qa-rows="links"] [data-qa-current="true"]');
          return JSON.stringify({
            ok: true,
            visible: Boolean(bar) && bar.hidden === false,
            current: Boolean(currentRow),
            // The bar shows; it does not act. One action set, on the row.
            barActions: bar ? bar.querySelectorAll('button[data-qa-review-add], button[data-qa-review-keep], button[data-qa-review-stet]').length : -1,
            rowKeep: Boolean(selectedRow && selectedRow.querySelector('[data-qa-toggle]')),
            rowStet: Boolean(selectedRow && selectedRow.querySelector('[data-qa-stet]')),
            count: title,
          });
        })()`));
        record(
          'qa: a batch finding opens in the detail bar and marks its row',
          qaBatchBar.ok === true
            && qaBatchBar.visible === true
            && qaBatchBar.current === true
            && qaBatchBar.barActions === 0
            && qaBatchBar.rowKeep === true
            && qaBatchBar.rowStet === true,
          JSON.stringify(qaBatchBar),
        );

        // Rule suppression (2b): a noisy rule is muted for this reviewer, and
        // the rows disappear without losing the finding's decision.
        const qaMute = JSON.parse(await page.evaluate(`(async () => {
          const review = document.querySelector('[data-qa-review="links"]');
          if (!review) return JSON.stringify({ ok: false, reason: 'no-review-button' });
          review.click();
          await new Promise((r) => window.setTimeout(r, 60));
          const panel = document.getElementById('jiratack-qa-panel');
          let error = '';
          window.addEventListener('error', (event) => { error = event.message; }, { once: true });
          panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
          await new Promise((r) => window.setTimeout(r, 150));
          const rows = document.querySelectorAll('[data-qa-rows="links"] [data-qa-status]');
          const line = document.querySelector('[data-qa-decisions="links"]');
          const unmute = document.querySelector('[data-qa-unmute]');
          return JSON.stringify({
            ok: true,
            rows: rows.length,
            line: line ? line.textContent : '',
            unmute: Boolean(unmute),
            error,
          });
        })()`));
        record(
          'qa: muting a rule hides its rows and offers an unmute',
          qaMute.ok === true
            && qaMute.rows === 0
            && /hidden by rule/.test(String(qaMute.line))
            && qaMute.unmute === true,
          JSON.stringify(qaMute),
        );

        await page.evaluate(`(() => {
          const unmute = document.querySelector('[data-qa-unmute]');
          if (unmute) unmute.click();
        })()`);

        const qaHygiene = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="hygiene"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 3000) {
            const state = document.querySelector('[data-qa-state="hygiene"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) return text;
            await new Promise((r) => window.setTimeout(r, 50));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the hygiene scan runs and reports a result',
          qaHygiene !== 'no-button' && qaHygiene !== 'timeout',
          String(qaHygiene),
        );

        const qaStyle = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="style-guide"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 3000) {
            const state = document.querySelector('[data-qa-state="style-guide"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) return text;
            await new Promise((r) => window.setTimeout(r, 50));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the style-guide scan runs and reports a result',
          qaStyle !== 'no-button' && qaStyle !== 'timeout',
          String(qaStyle),
        );

        const qaRead = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="readability"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 3000) {
            const state = document.querySelector('[data-qa-state="readability"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) return text;
            await new Promise((r) => window.setTimeout(r, 50));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the readability scan runs and reports a result',
          qaRead !== 'no-button' && qaRead !== 'timeout',
          String(qaRead),
        );

        const qaAxe = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          // Two deterministic WCAG failures exercise the real axe payload, the
          // grouped box/issue-card UI and locate-on-click.
          const fixture = document.createElement('div');
          fixture.id = 'a11y-fixture';
          const low = document.createElement('p');
          low.id = 'a11y-low';
          low.textContent = 'Low contrast sample';
          low.style.cssText = 'color:#aaaaaa;background:#ffffff;font-size:12px;padding:4px;';
          const low2 = document.createElement('span');
          low2.id = 'a11y-low-2';
          low2.textContent = 'Second low contrast sample';
          low2.style.cssText = 'display:inline-block;color:#aaaaaa;background:#ffffff;font-size:12px;padding:4px;';
          const link = document.createElement('a');
          link.id = 'a11y-link';
          link.href = '#a11y-link';
          link.setAttribute('aria-label', 'Go');
          link.textContent = 'Explore Education';
          const under = document.createElement('span');
          under.id = 'a11y-under';
          under.textContent = 'Under the dock';
          under.style.cssText = 'position:fixed;left:600px;top:120px;width:120px;height:30px;color:#aaaaaa;background:#ffffff;font-size:12px;';
          // Simulate a page/container where scrolling cannot bring the element
          // out from under the dock (overflow hidden, fixed chrome, etc.).
          under.scrollIntoView = function () {};
          fixture.appendChild(low);
          fixture.appendChild(low2);
          fixture.appendChild(link);
          fixture.appendChild(under);
          document.body.appendChild(fixture);

          const button = document.querySelector('[data-qa-run="accessibility"]');
          if (!button) return JSON.stringify({ ok: false, reason: 'no-button' });
          button.click();
          const started = Date.now();
          let timedOut = true;
          while (Date.now() - started < 20000) {
            const state = document.querySelector('[data-qa-state="accessibility"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) {
              timedOut = false;
              break;
            }
            await wait(100);
          }
          if (timedOut) return JSON.stringify({ ok: false, reason: 'timeout' });

          const panel = document.getElementById('jiratack-qa-panel');
          const state = document.querySelector('[data-qa-state="accessibility"]');
          const rows = Array.from(document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-status]'));
          const groups = Array.from(document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-group]'));
          const selectorOfRow = (row) => {
            const node = row ? row.querySelector('[data-qa-selector]') : null;
            return node ? node.textContent : '';
          };
          const linkRow = rows.find((row) => /a11y-link/.test(selectorOfRow(row))) || null;
          const contrastRow = rows.find((row) => /a11y-low/.test(selectorOfRow(row))) || null;
          const keep = contrastRow ? contrastRow.querySelector('[data-qa-toggle]') : null;
          const locate = contrastRow ? contrastRow.querySelector('[data-qa-locate]') : null;
          const detailToggle = document.querySelector('[data-qa-detail-toggle="accessibility"]');
          const detailBody = document.querySelector('[data-qa-detail-body="accessibility"]');
          if (detailToggle && detailBody && detailBody.hidden) detailToggle.click();
          await wait(60);

          const freshRows = Array.from(document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-status]'));
          const freshContrastRow = freshRows.find((row) => /a11y-low/.test(selectorOfRow(row))) || null;
          const freshKeep = freshContrastRow ? freshContrastRow.querySelector('[data-qa-toggle]') : null;
          const keepHeight = freshKeep ? Math.round(freshKeep.getBoundingClientRect().height) : 0;
          if (freshContrastRow) {
            freshContrastRow.click();
            await wait(150);
          }
          const detailSelectorNode = document.querySelector('[data-qa-detail-selector]');
          const detailSelector = detailSelectorNode ? detailSelectorNode.textContent : '';
          const layer = document.querySelector('.jiratack-qa-element-layer');
          const boxes = document.querySelectorAll('.jiratack-qa-element-box');
          const panelDisplay = panel ? getComputedStyle(panel).display : null;
          const peekRestore = document.querySelector('[data-qa-peek-restore]');
          if (peekRestore) {
            peekRestore.click();
            await wait(80);
          }
          const panelAfterRestore = panel ? getComputedStyle(panel).display : null;

          // Locate is a pressed toggle: second click on the same row clears the
          // outline without hiding the sidebar.
          const locateButtonFor = (selector) => {
            const row = Array.from(document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-status]'))
              .find((candidate) => selectorOfRow(candidate) === selector);
            return row ? row.querySelector('[data-qa-locate]') : null;
          };
          const pressedAfterLocate = (() => {
            const button = locateButtonFor('#a11y-low');
            return button ? button.getAttribute('aria-pressed') : null;
          })();
          let layerAfterToggleOff = null;
          let pressedAfterToggleOff = null;
          const toggleOffButton = locateButtonFor('#a11y-low');
          if (toggleOffButton) {
            toggleOffButton.click();
            await wait(100);
            layerAfterToggleOff = Boolean(document.querySelector('.jiratack-qa-element-layer'));
            const afterButton = locateButtonFor('#a11y-low');
            pressedAfterToggleOff = afterButton ? afterButton.getAttribute('aria-pressed') : null;
          }

          const liveRows = Array.from(document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-status]'));

          // Root-cause regression (D143): a below-the-fold element used to be
          // judged "covered" from its pre-scroll rect, hiding the sidebar on a
          // normal locate. It must stay open; first Esc clears the outline,
          // second Esc closes the detail bar.
          const belowEl = document.getElementById('a11y-low-2');
          if (belowEl) {
            belowEl.style.cssText = 'display:block;margin-top:1800px;color:#aaaaaa;background:#ffffff;font-size:12px;padding:4px;';
          }
          const belowRow = liveRows.find((row) => /#a11y-low-2/.test(selectorOfRow(row))) || null;
          let belowPanelDisplay = null;
          let belowLayer = false;
          let belowPeekToast = false;
          let esc1LayerHidden = false;
          let esc1BarVisible = false;
          let esc2BarHidden = false;
          if (belowRow) {
            belowRow.click();
            await wait(400);
            belowPanelDisplay = panel ? getComputedStyle(panel).display : null;
            belowLayer = Boolean(document.querySelector('.jiratack-qa-element-layer'));
            belowPeekToast = Boolean(document.querySelector('[data-qa-peek-toast]'));
            const bar = document.querySelector('[data-qa-review-bar]');
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await wait(80);
            esc1LayerHidden = !document.querySelector('.jiratack-qa-element-layer');
            esc1BarVisible = Boolean(bar && !bar.hidden);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await wait(80);
            esc2BarHidden = Boolean(bar && bar.hidden);
          }

          // The genuine covered case (a too-wide element that cannot sit
          // beside the dock) still auto-hides, with a toast and a guaranteed
          // visible Show Sidebar restore control.
          const wideEl = document.getElementById('a11y-low');
          if (wideEl) {
            wideEl.style.cssText = 'display:block;width:2200px;height:40px;margin:0;color:#aaaaaa;background:#ffffff;font-size:12px;padding:4px;';
          }
          const wideRow = liveRows.find((row) => selectorOfRow(row) === '#a11y-low') || null;
          let coveredPanelDisplay = null;
          let coveredToastText = '';
          let coveredToastRole = '';
          let coveredRestore = false;
          let coveredRestoredDisplay = null;
          let toastAfterRestore = true;
          if (wideRow) {
            wideRow.click();
            await wait(400);
            coveredPanelDisplay = panel ? getComputedStyle(panel).display : null;
            const toast = document.querySelector('[data-qa-peek-toast]');
            coveredToastText = toast ? toast.textContent : '';
            coveredToastRole = toast ? toast.getAttribute('role') : '';
            const restore = document.querySelector('[data-qa-peek-restore]');
            if (restore) {
              const rr = restore.getBoundingClientRect();
              coveredRestore = rr.width > 0 && rr.height > 0
                && rr.left >= 0 && rr.top >= 0
                && rr.right <= window.innerWidth + 1
                && rr.bottom <= window.innerHeight + 1;
              restore.click();
              await wait(300);
              coveredRestoredDisplay = panel ? getComputedStyle(panel).display : null;
              toastAfterRestore = Boolean(document.querySelector('[data-qa-peek-toast]'));
            }
            // Leave the detail bar open on a non-contrast row so the card-style
            // checks below read the neutral issue-card background.
            const linkRowLive = Array.from(document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-status]'))
              .find((row) => selectorOfRow(row) === '#a11y-link') || null;
            if (linkRowLive) {
              linkRowLive.click();
              await wait(200);
            }
          }

          const peekButton = document.querySelector('[data-qa-peek]');
          let peekHidden = false;
          let peekRestoreButton = false;
          let peekBackDisplay = null;
          let peekLabel = '';
          let peekRestoreLabel = '';
          let peekMarginBefore = null;
          let peekMarginWhileHidden = null;
          let peekMarginRestored = null;
          if (peekButton) {
            peekLabel = peekButton.textContent;
            peekMarginBefore = Number.parseFloat(getComputedStyle(document.documentElement).marginRight) || 0;
            peekButton.click();
            await wait(300);
            peekHidden = panel ? getComputedStyle(panel).display === 'none' : false;
            peekMarginWhileHidden = Number.parseFloat(getComputedStyle(document.documentElement).marginRight) || 0;
            const restore = document.querySelector('[data-qa-peek-restore]');
            peekRestoreButton = Boolean(restore);
            if (restore) {
              peekRestoreLabel = restore.textContent;
              restore.click();
              await wait(300);
              peekBackDisplay = panel ? getComputedStyle(panel).display : null;
              peekMarginRestored = Number.parseFloat(getComputedStyle(document.documentElement).marginRight) || 0;
            }
          }

          const ruleGroups = Array.from(document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-rule-group]'));
          const contrastGroup = ruleGroups.find((box) => box.querySelector('[data-qa-rule="color-contrast"]')) || null;
          const contrastHead = contrastGroup ? contrastGroup.querySelector('[data-qa-group]') : null;
          const contrastIssues = contrastGroup ? contrastGroup.querySelector('[data-qa-rule-issues]') : null;
          const contrastCards = contrastIssues
            ? Array.from(contrastIssues.querySelectorAll('[data-qa-status]'))
            : [];
          const headStyle = contrastHead ? getComputedStyle(contrastHead) : null;
          const issuesStyle = contrastIssues ? getComputedStyle(contrastIssues) : null;
          const groupStyle = contrastGroup ? getComputedStyle(contrastGroup) : null;
          const cardStyle = contrastCards[0] ? getComputedStyle(contrastCards[0]) : null;
          const contrastFactNode = contrastHead ? contrastHead.querySelector('[data-qa-rule-fact]') : null;
          const contrastTitleNode = contrastHead ? contrastHead.querySelector('.jt-rule-title') : null;
          const rgbSum = (value) => {
            const parts = String(value || '').match(/\\d+/g);
            return parts ? parts.slice(0, 3).reduce((total, part) => total + Number(part), 0) : 0;
          };
          const warningProbe = document.createElement('div');
          warningProbe.className = 'jt-rule-group jt-rule-group--warning';
          warningProbe.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;';
          const warningHead = document.createElement('div');
          warningHead.className = 'jt-rule-head';
          warningProbe.appendChild(warningHead);
          panel.appendChild(warningProbe);
          const warningProbeStyle = getComputedStyle(warningProbe);
          const warningHeadStyle = getComputedStyle(warningHead);
          const warningTint = warningProbeStyle.backgroundColor;
          const warningWash = warningHeadStyle.backgroundColor;
          const warningBorder = warningProbeStyle.borderTopColor;
          warningProbe.remove();
          const out = {
            ok: true,
            headline: state ? state.textContent : '',
            rowCount: rows.length,
            groupCount: groups.length,
            groupTexts: groups.map((node) => node.textContent),
            groupTitleAttrs: groups.filter((node) => node.getAttribute('title')).length,
            linkLabel: linkRow ? linkRow.textContent : '',
            linkSelector: selectorOfRow(linkRow),
            contrastText: contrastRow ? contrastRow.textContent : '',
            rowContextTitles: rows.filter((row) => {
              const sub = row.querySelector('[data-qa-subtext]');
              return sub && sub.getAttribute('title');
            }).length,
            keepLabel: keep ? keep.getAttribute('aria-label') : '',
            keepText: keep ? keep.textContent : '',
            keepHeight,
            locateText: locate ? locate.textContent : '',
            locateLabel: locate ? locate.getAttribute('aria-label') : '',
            groupKeepButtons: document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-group-keep]').length,
            groupContainment: Boolean(
              contrastGroup
              && contrastHead
              && contrastIssues
              && contrastGroup.contains(contrastHead)
              && contrastGroup.contains(contrastIssues)
              && contrastGroup.firstElementChild === contrastHead
            ),
            cardsInside: contrastCards.length,
            cardBorders: contrastCards.length > 0 && contrastCards.every((card) => {
              const cs = getComputedStyle(card);
              return parseFloat(cs.borderTopWidth) >= 1
                && parseFloat(cs.borderBottomWidth) >= 1
                && parseFloat(cs.borderLeftWidth) >= 1
                && parseFloat(cs.borderRightWidth) >= 1;
            }),
            cardRadius: cardStyle ? parseFloat(cardStyle.borderTopLeftRadius) || 0 : 0,
            issueGap: issuesStyle ? parseFloat(issuesStyle.rowGap || issuesStyle.gap) || 0 : 0,
            groupBorder: groupStyle ? parseFloat(groupStyle.borderTopWidth) || 0 : 0,
            headerSticky: headStyle ? headStyle.position : '',
            headerBottomBorder: headStyle ? parseFloat(headStyle.borderBottomWidth) || 0 : 0,
            groupTitle: contrastTitleNode ? contrastTitleNode.textContent : '',
            factText: contrastFactNode ? contrastFactNode.textContent : '',
            swatchCount: contrastCards.reduce(
              (total, card) => total + card.querySelectorAll('.jt-colour-swatch').length,
              0,
            ),
            selectorTruncated: contrastCards.length > 0 && contrastCards.every((card) => {
              const selector = card.querySelector('[data-qa-selector]');
              if (!selector) return true;
              const cs = getComputedStyle(selector);
              return cs.whiteSpace === 'nowrap' && cs.overflow === 'hidden' && cs.textOverflow === 'ellipsis';
            }),
            detailSelector,
            errorModifier: contrastGroup ? contrastGroup.className.includes('jt-rule-group--error') : false,
            headerBg: headStyle ? headStyle.backgroundColor : '',
            interiorBg: groupStyle ? groupStyle.backgroundColor : '',
            cardBg: cardStyle ? cardStyle.backgroundColor : '',
            outerBorderColor: groupStyle ? groupStyle.borderTopColor : '',
            cardBorderColor: cardStyle ? cardStyle.borderTopColor : '',
            outerDarkerThanCard: Boolean(
              groupStyle
              && cardStyle
              && rgbSum(groupStyle.borderTopColor) < rgbSum(cardStyle.borderTopColor)
            ),
            warningTint,
            warningWash,
            warningBorder,
            detailText: detailBody ? detailBody.textContent : '',
            locateLayer: Boolean(layer),
            locateBoxes: boxes.length,
            panelDisplay,
            peekRestored: Boolean(peekRestore),
            panelAfterRestore,
            pressedAfterLocate,
            layerAfterToggleOff,
            pressedAfterToggleOff,
            belowPanelDisplay,
            belowLayer,
            belowPeekToast,
            esc1LayerHidden,
            esc1BarVisible,
            esc2BarHidden,
            coveredPanelDisplay,
            coveredToastText,
            coveredToastRole,
            coveredRestore,
            coveredRestoredDisplay,
            toastAfterRestore,
            peekHidden,
            peekRestoreButton,
            peekBackDisplay,
            peekLabel,
            peekRestoreLabel,
            peekMarginBefore,
            peekMarginWhileHidden,
            peekMarginRestored,
            dockTargets: rows
              .map((row) => selectorOfRow(row))
              .filter((selector) => /jiratack-qa-panel|jiratack-overlay/.test(selector)),
            headingLabels: Array.from(document.querySelectorAll('[data-qa-rows="accessibility"] [data-qa-toggle]'))
              .map((node) => node.getAttribute('aria-label')),
          };
          fixture.remove();
          return JSON.stringify(out);
        })()`));
        record(
          'qa: the accessibility scan runs through the isolated world',
          qaAxe.ok === true
            && /^\d+ elements? across \d+ rules?$/.test(String(qaAxe.headline)),
          JSON.stringify({ headline: qaAxe.headline, rowCount: qaAxe.rowCount, reason: qaAxe.reason }),
        );
        record(
          'qa: accessibility groups each rule in one box with informational header and outlined issue cards',
          qaAxe.ok === true
            && qaAxe.rowCount >= 3
            && qaAxe.groupCount >= 2
            && /Text contrast too low/.test(String(qaAxe.groupTexts.join(' ')))
            && /Explore Education/.test(String(qaAxe.linkLabel))
            && /a11y-link/.test(String(qaAxe.linkSelector))
            && /Low contrast/.test(String(qaAxe.contrastText))
            && /a11y-low/.test(String(qaAxe.contrastText))
            && /axe-core/.test(String(qaAxe.detailText))
            && /rules run/.test(String(qaAxe.detailText))
            && qaAxe.groupKeepButtons === 0
            && qaAxe.groupContainment === true
            && qaAxe.cardsInside === 3
            && qaAxe.cardBorders === true
            && qaAxe.cardRadius >= 2
            && qaAxe.issueGap >= 4
            && qaAxe.groupBorder >= 1
            && qaAxe.headerSticky === 'sticky'
            && qaAxe.headerBottomBorder >= 1
            && /Text contrast too low \u00b7 3 elements/.test(String(qaAxe.groupTitle))
            && /^Contrast /.test(String(qaAxe.factText))
            && /needs 4\.5:1/.test(String(qaAxe.factText))
            && qaAxe.swatchCount >= 6
            && qaAxe.selectorTruncated === true
            && /a11y-low/.test(String(qaAxe.detailSelector))
            && qaAxe.errorModifier === true
            && qaAxe.headerBg && qaAxe.interiorBg && qaAxe.cardBg
            && qaAxe.headerBg !== qaAxe.interiorBg
            && qaAxe.interiorBg !== qaAxe.cardBg
            && qaAxe.headerBg !== qaAxe.cardBg
            && /^rgb\(255, 255, 255\)$/.test(String(qaAxe.cardBg))
            && qaAxe.outerBorderColor !== qaAxe.cardBorderColor
            && qaAxe.outerDarkerThanCard === true
            && qaAxe.warningTint && qaAxe.warningWash
            && qaAxe.warningTint !== qaAxe.warningWash
            && qaAxe.warningWash !== qaAxe.headerBg
            && qaAxe.warningBorder !== qaAxe.outerBorderColor
            && qaAxe.groupTitleAttrs === 0
            && qaAxe.rowContextTitles === 0
            && qaAxe.keepText === 'Add to ticket'
            && /Add to ticket/.test(String(qaAxe.keepLabel))
            && /Low contrast/.test(String(qaAxe.keepLabel))
            && /a11y-low/.test(String(qaAxe.keepLabel))
            && /Text contrast too low/.test(String(qaAxe.keepLabel))
            && qaAxe.keepHeight >= 24
            && qaAxe.locateText === 'Locate on Page'
            && /^Locate on Page: /.test(String(qaAxe.locateLabel))
            && new Set(qaAxe.headingLabels).size === qaAxe.headingLabels.length,
          JSON.stringify({
            groupTexts: qaAxe.groupTexts,
            linkLabel: qaAxe.linkLabel,
            contrastText: qaAxe.contrastText,
            keepLabel: qaAxe.keepLabel,
            locateLabel: qaAxe.locateLabel,
            keepHeight: qaAxe.keepHeight,
            detailText: qaAxe.detailText,
            groupKeepButtons: qaAxe.groupKeepButtons,
            groupContainment: qaAxe.groupContainment,
            cardsInside: qaAxe.cardsInside,
            cardBorders: qaAxe.cardBorders,
            cardRadius: qaAxe.cardRadius,
            issueGap: qaAxe.issueGap,
            groupBorder: qaAxe.groupBorder,
            headerSticky: qaAxe.headerSticky,
            headerBottomBorder: qaAxe.headerBottomBorder,
            groupTitle: qaAxe.groupTitle,
            factText: qaAxe.factText,
            swatchCount: qaAxe.swatchCount,
            selectorTruncated: qaAxe.selectorTruncated,
            detailSelector: qaAxe.detailSelector,
            errorModifier: qaAxe.errorModifier,
            headerBg: qaAxe.headerBg,
            interiorBg: qaAxe.interiorBg,
            cardBg: qaAxe.cardBg,
            outerBorderColor: qaAxe.outerBorderColor,
            cardBorderColor: qaAxe.cardBorderColor,
            outerDarkerThanCard: qaAxe.outerDarkerThanCard,
            warningTint: qaAxe.warningTint,
            warningWash: qaAxe.warningWash,
            warningBorder: qaAxe.warningBorder,
          }),
        );
        record(
          'qa: clicking an accessibility row locates its element and Locate toggles off without hiding the sidebar',
          qaAxe.ok === true
            && qaAxe.locateLayer === true
            && qaAxe.locateBoxes > 0
            && qaAxe.panelDisplay === 'flex'
            && qaAxe.panelAfterRestore === 'flex'
            && qaAxe.pressedAfterLocate === 'true'
            && qaAxe.layerAfterToggleOff === false
            && qaAxe.pressedAfterToggleOff === 'false',
          JSON.stringify({
            locateLayer: qaAxe.locateLayer,
            locateBoxes: qaAxe.locateBoxes,
            panelDisplay: qaAxe.panelDisplay,
            panelAfterRestore: qaAxe.panelAfterRestore,
            pressedAfterLocate: qaAxe.pressedAfterLocate,
            layerAfterToggleOff: qaAxe.layerAfterToggleOff,
            pressedAfterToggleOff: qaAxe.pressedAfterToggleOff,
          }),
        );
        record(
          'qa: locating a below-fold element keeps the sidebar open and Esc clears the highlight before the bar',
          qaAxe.ok === true
            && qaAxe.belowPanelDisplay === 'flex'
            && qaAxe.belowLayer === true
            && qaAxe.belowPeekToast === false
            && qaAxe.esc1LayerHidden === true
            && qaAxe.esc1BarVisible === true
            && qaAxe.esc2BarHidden === true,
          JSON.stringify({
            panelDisplay: qaAxe.belowPanelDisplay,
            layer: qaAxe.belowLayer,
            toast: qaAxe.belowPeekToast,
            esc1LayerHidden: qaAxe.esc1LayerHidden,
            esc1BarVisible: qaAxe.esc1BarVisible,
            esc2BarHidden: qaAxe.esc2BarHidden,
          }),
        );
        record(
          'qa: Hide Sidebar releases the page width and Show Sidebar restores the workspace',
          qaAxe.ok === true
            && qaAxe.peekHidden === true
            && qaAxe.peekRestoreButton === true
            && qaAxe.peekBackDisplay === 'flex'
            && qaAxe.peekLabel === 'Hide Sidebar'
            && qaAxe.peekRestoreLabel === 'Show Sidebar'
            && qaAxe.peekMarginBefore > 0
            && qaAxe.peekMarginWhileHidden < qaAxe.peekMarginBefore
            && qaAxe.peekMarginRestored === qaAxe.peekMarginBefore,
          JSON.stringify({
            peekHidden: qaAxe.peekHidden,
            peekRestoreButton: qaAxe.peekRestoreButton,
            peekBackDisplay: qaAxe.peekBackDisplay,
            peekLabel: qaAxe.peekLabel,
            peekRestoreLabel: qaAxe.peekRestoreLabel,
            peekMarginBefore: qaAxe.peekMarginBefore,
            peekMarginWhileHidden: qaAxe.peekMarginWhileHidden,
            peekMarginRestored: qaAxe.peekMarginRestored,
          }),
        );
        record(
          'qa: a genuinely covered element auto-hides with a toast and visible Show Sidebar restore',
          qaAxe.ok === true
            && qaAxe.coveredPanelDisplay === 'none'
            && /Sidebar hidden/.test(String(qaAxe.coveredToastText))
            && /Show Sidebar/.test(String(qaAxe.coveredToastText))
            && qaAxe.coveredToastRole === 'status'
            && qaAxe.coveredRestore === true
            && qaAxe.coveredRestoredDisplay === 'flex'
            && qaAxe.toastAfterRestore === false,
          JSON.stringify({
            panelDisplay: qaAxe.coveredPanelDisplay,
            toastText: qaAxe.coveredToastText,
            toastRole: qaAxe.coveredToastRole,
            restore: qaAxe.coveredRestore,
            restored: qaAxe.coveredRestoredDisplay,
            toastAfterRestore: qaAxe.toastAfterRestore,
          }),
        );
        record(
          'qa: the accessibility scan does not report the QA dock itself',
          qaAxe.ok === true && Array.isArray(qaAxe.dockTargets) && qaAxe.dockTargets.length === 0,
          JSON.stringify(qaAxe.dockTargets),
        );

        // Workspace scrolling: the headline scrolls away as the one column
        // scrolls, each rule header sticks to the top until its group ends,
        // and the detail bar can shrink so the bottom chrome never clips.
        const qaWorkspaceLayout = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const panel = document.getElementById('jiratack-qa-panel');
          const row = document.querySelector('[data-qa-row="accessibility"]');
          if (!panel || !row || !row.classList.contains('jt-row--workspace')) {
            return JSON.stringify({ ok: false, reason: 'not-workspace' });
          }
          const scroller = row;
          const head = row.querySelector('.jt-workspace-head');
          const groups = Array.from(row.querySelectorAll('[data-qa-rule-group]'));
          const first = groups[0] || null;
          const firstHead = first ? first.querySelector('[data-qa-group]') : null;
          if (!head || !first || !firstHead) return JSON.stringify({ ok: false, reason: 'no-groups' });
          scroller.scrollTop = 0;
          await wait(60);
          const scrollerRect = scroller.getBoundingClientRect();
          const headOffset = firstHead.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop;
          const groupHeight = first.getBoundingClientRect().height;
          const scrollMax = scroller.scrollHeight - scroller.clientHeight;
          const stickTarget = Math.min(scrollMax, headOffset + Math.min(80, Math.max(20, groupHeight * 0.4)));
          scroller.scrollTop = stickTarget;
          await wait(120);
          const stickRect = scroller.getBoundingClientRect();
          const sticky = {
            headScrolledOut: head.getBoundingClientRect().bottom <= stickRect.top + 1,
            firstHeadTop: Math.round(firstHead.getBoundingClientRect().top - stickRect.top),
            position: getComputedStyle(firstHead).position,
            scrollTop: Math.round(scroller.scrollTop),
          };
          scroller.scrollTop = Math.min(scrollMax, headOffset + groupHeight + 30);
          await wait(120);
          const pastRect = scroller.getBoundingClientRect();
          const past = {
            firstHeadTop: Math.round(firstHead.getBoundingClientRect().top - pastRect.top),
            scrollTop: Math.round(scroller.scrollTop),
            scrollMax,
          };
          const reviewBar = document.querySelector('[data-qa-review-bar]');
          const containerBar = document.querySelector('[data-qa-container]');
          const foot = document.querySelector('[data-qa-foot]');
          const rectOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
          };
          const reviewRect = rectOf(reviewBar && !reviewBar.hidden ? reviewBar : null);
          const containerRect = rectOf(containerBar);
          const footRect = rectOf(foot);
          const panelRect = rectOf(panel);
          return JSON.stringify({
            ok: true,
            overflowY: getComputedStyle(scroller).overflowY,
            scrollMax,
            sticky,
            past,
            detailVisible: Boolean(reviewBar && !reviewBar.hidden),
            detailFlex: reviewBar ? getComputedStyle(reviewBar).flexGrow + '/' + getComputedStyle(reviewBar).flexShrink : '',
            reviewRect,
            containerRect,
            footRect,
            panelRect,
            viewportHeight: window.innerHeight,
            noOverlap: Boolean(reviewRect && footRect && panelRect
              && reviewRect.bottom <= footRect.top + 1
              && footRect.bottom <= panelRect.bottom + 1
              && footRect.bottom <= window.innerHeight + 1),
          });
        })()`));
        record(
          'qa: the workspace scrolls as one column with sticky rule headers and unclipped bottom chrome',
          qaWorkspaceLayout.ok === true
            && qaWorkspaceLayout.overflowY === 'auto'
            && qaWorkspaceLayout.scrollMax > 0
            && qaWorkspaceLayout.sticky.position === 'sticky'
            && qaWorkspaceLayout.sticky.headScrolledOut === true
            && qaWorkspaceLayout.sticky.firstHeadTop >= -1
            && qaWorkspaceLayout.sticky.firstHeadTop <= 12
            && qaWorkspaceLayout.past.firstHeadTop < -1
            && qaWorkspaceLayout.detailVisible === true
            && qaWorkspaceLayout.noOverlap === true,
          JSON.stringify(qaWorkspaceLayout),
        );

        const qaGrammar = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="grammar"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 3000) {
            const state = document.querySelector('[data-qa-state="grammar"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) return text;
            await new Promise((r) => window.setTimeout(r, 50));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the grammar scan runs and reports a result',
          qaGrammar !== 'no-button' && qaGrammar !== 'timeout',
          String(qaGrammar),
        );

        const qaAssetsRun = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="assets"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 15000) {
            const state = document.querySelector('[data-qa-state="assets"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) return text;
            await new Promise((r) => window.setTimeout(r, 100));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the large-asset scan runs and reports a result',
          qaAssetsRun !== 'no-button' && qaAssetsRun !== 'timeout',
          String(qaAssetsRun),
        );

        const qaSpelling = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="spelling"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 20000) {
            const state = document.querySelector('[data-qa-state="spelling"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) {
              const detail = document.querySelector('[data-qa-detail-body="spelling"]');
              return text + ' \u00b7 ' + (detail ? detail.textContent : '');
            }
            await new Promise((r) => window.setTimeout(r, 100));
          }
          return 'timeout';
        })()`);
        record(
          'qa: the spelling scan runs from its own bundle',
          qaSpelling !== 'no-button' && qaSpelling !== 'timeout',
          String(qaSpelling),
        );
        const qaSpellingWhere = JSON.parse(await page.evaluate(`JSON.stringify({
          pageEngine: typeof window.__jiratackSpelling,
        })`));
        record(
          'qa: spelling runs off the page thread',
          // A large dictionary parsed in the page freezes the tab; the engine
          // lives in the offscreen document instead.
          qaSpellingWhere.pageEngine === 'undefined',
          JSON.stringify(qaSpellingWhere),
        );
        // Hidden text is not content to review, and the count says so rather
        // than silently scanning less of the page.
        record(
          'qa: text nobody can see is skipped and counted',
          /hidden skipped/.test(String(qaSpelling)),
          String(qaSpelling),
        );

        // D125: the ticket form defines the ticket before any scan or Jira
        // write. The project selects types + required fields, assignee is a
        // Jira picker, parent epic offers open epics, and an unsupported
        // required field blocks Send with an explanation.
        const qaTicketSetup = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const root = document.querySelector('[data-qa-row="copy-diff"]');
          const create = root ? root.querySelector('[data-qa-create-ticket="copy-diff"]') : null;
          if (!create) return JSON.stringify({ ok: false, reason: 'no-copy-diff-create' });
          create.click();
          let form = null;
          for (let attempt = 0; attempt < 90; attempt += 1) {
            form = root.querySelector('[data-qa-ticket-form="copy-diff"]');
            if (form
              && form.querySelector('[data-qa-wizard-type="copy-diff"]')
              && form.querySelector('[data-qa-wizard-type="copy-diff"]').value
              && form.querySelector('[data-qa-field="priority"]')) break;
            await wait(100);
          }
          if (!form) return JSON.stringify({ ok: false, reason: 'no-ticket-form' });
          const project = form.querySelector('[data-qa-wizard-project="copy-diff"]');
          const type = form.querySelector('[data-qa-wizard-type="copy-diff"]');
          const projectValue = project ? project.value : '';
          const typeValue = type ? type.value : '';
          const labels = Array.from(form.querySelectorAll('.jt-field-label'))
            .map((node) => node.textContent.replace(/\\s+/g, ' ').trim());
          const scanBody = root.querySelector('[data-qa-accordion-body="scan"]');
          const ticketBody = root.querySelector('[data-qa-accordion-body="ticket"]');
          const scanClosedInitially = Boolean(scanBody && scanBody.hidden);
          const ticketOpenInitially = Boolean(ticketBody && !ticketBody.hidden);

          const priority = form.querySelector('[data-qa-field="priority"]');
          priority.value = '3';
          priority.dispatchEvent(new Event('change', { bubbles: true }));
          const summary = form.querySelector('[data-qa-wizard-summary="copy-diff"]');
          summary.value = '[fixture] Copy diff ticket';
          summary.dispatchEvent(new Event('input', { bubbles: true }));

          const assignee = form.querySelector('[data-qa-assignee-input]');
          assignee.value = 'josh';
          assignee.dispatchEvent(new Event('input', { bubbles: true }));
          let option = null;
          for (let attempt = 0; attempt < 60 && !option; attempt += 1) {
            await wait(100);
            option = form.querySelector('[data-qa-assignee-option]');
          }
          const assigneeText = option ? option.textContent : '';
          if (option) option.click();
          await wait(100);

          const parentMode = form.querySelector('[data-qa-wizard-parent-mode="copy-diff"]');
          parentMode.value = 'existing';
          parentMode.dispatchEvent(new Event('change', { bubbles: true }));
          let epics = [];
          for (let attempt = 0; attempt < 60; attempt += 1) {
            await wait(100);
            const epic = root.querySelector('[data-qa-wizard-epic="copy-diff"]');
            if (epic && epic.options.length > 1) {
              epics = Array.from(epic.options).map((node) => node.value).filter(Boolean);
              break;
            }
          }
          const epicSelect = root.querySelector('[data-qa-wizard-epic="copy-diff"]');
          if (epicSelect && epics.includes('TEST-EPIC')) {
            epicSelect.value = 'TEST-EPIC';
            epicSelect.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const summaryHeader = root.querySelector('[data-qa-accordion-summary="ticket"]');

          // A type whose required field JiraTack cannot set must name it and
          // block Send, while Continue to scan still hands off to Scan.
          form = root.querySelector('[data-qa-ticket-form="copy-diff"]');
          const type2 = form.querySelector('[data-qa-wizard-type="copy-diff"]');
          type2.value = '10002';
          type2.dispatchEvent(new Event('change', { bubbles: true }));
          let bugForm = null;
          let unsupportedText = '';
          for (let attempt = 0; attempt < 90; attempt += 1) {
            await wait(100);
            bugForm = root.querySelector('[data-qa-ticket-form="copy-diff"]');
            const wrap = bugForm ? bugForm.querySelector('[data-qa-field-wrap="customfield_10011"]') : null;
            if (wrap) {
              unsupportedText = wrap.textContent;
              break;
            }
          }
          const areaField = bugForm ? bugForm.querySelector('[data-qa-field="customfield_10010"]') : null;
          const hasAreaField = Boolean(areaField);
          if (areaField) {
            areaField.value = 'area-a';
            areaField.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const bugTypeValue = bugForm && bugForm.querySelector('[data-qa-wizard-type="copy-diff"]')
            ? bugForm.querySelector('[data-qa-wizard-type="copy-diff"]').value : '';
          const cont = root.querySelector('[data-qa-ticket-continue="copy-diff"]');
          if (cont) cont.click();
          await wait(200);
          const scanBodyAfter = root.querySelector('[data-qa-accordion-body="scan"]');
          const ticketBodyAfter = root.querySelector('[data-qa-accordion-body="ticket"]');
          const scanOpenedOnContinue = Boolean(scanBodyAfter && !scanBodyAfter.hidden);
          const ticketClosedOnContinue = Boolean(ticketBodyAfter && ticketBodyAfter.hidden);
          const ticketHead = root.querySelector('[data-qa-accordion-head="ticket"]');
          if (ticketHead) ticketHead.click();
          await wait(300);
          const reviewForm = root.querySelector('[data-qa-ticket-form="copy-diff"]');
          const reviewAssignee = reviewForm ? reviewForm.querySelector('[data-qa-assignee-input]') : null;
          if (reviewAssignee) {
            reviewAssignee.value = 'josh';
            reviewAssignee.dispatchEvent(new Event('input', { bubbles: true }));
            let reviewOption = null;
            for (let attempt = 0; attempt < 60 && !reviewOption; attempt += 1) {
              await wait(100);
              reviewOption = reviewForm.querySelector('[data-qa-assignee-option]');
            }
            if (reviewOption) reviewOption.click();
            await wait(120);
          }
          const submitBtn = root.querySelector('[data-qa-submit-ticket="copy-diff"]');
          const submitBlock = root.querySelector('[data-qa-submit-blocked="copy-diff"]');
          const reviewBlocked = submitBtn ? submitBtn.disabled : null;
          const blockText = submitBlock ? submitBlock.textContent : '';
          await wait(900);
          const back = document.querySelector('[data-qa-back]');
          if (back) back.click();
          await wait(150);
          return JSON.stringify({
            ok: true,
            projectValue,
            typeValue,
            labels,
            assigneeText,
            assigneeSummary: summaryHeader ? summaryHeader.textContent : '',
            epics,
            scanClosedInitially,
            ticketOpenInitially,
            bugTypeValue,
            hasAreaField,
            unsupportedText,
            scanOpenedOnContinue,
            ticketClosedOnContinue,
            reviewBlocked,
            blockText,
          });
        })()`));
        record(
          'qa: Scan opens the ticket form with the project ticket types and required fields',
          qaTicketSetup.ok === true
            && qaTicketSetup.projectValue === 'TEST'
            && qaTicketSetup.typeValue === '10001'
            && qaTicketSetup.labels.includes('Project *')
            && qaTicketSetup.labels.includes('Ticket type *')
            && qaTicketSetup.labels.includes('Summary *')
            && qaTicketSetup.labels.some((label) => /^Priority/.test(label))
            && qaTicketSetup.labels.includes('Assign to')
            && qaTicketSetup.labels.some((label) => /Labels/.test(label))
            && qaTicketSetup.labels.some((label) => /Due date/.test(label))
            && qaTicketSetup.scanClosedInitially === true
            && qaTicketSetup.ticketOpenInitially === true,
          JSON.stringify(qaTicketSetup),
        );
        record(
          'qa: the assignee picker reads Jira users and the parent epic lists only open epics',
          qaTicketSetup.ok === true
            && /Josh Reviewer/.test(String(qaTicketSetup.assigneeText))
            && /Josh Reviewer/.test(String(qaTicketSetup.assigneeSummary))
            && qaTicketSetup.epics.includes('TEST-EPIC')
            && !qaTicketSetup.epics.includes('TEST-OLD'),
          JSON.stringify({
            assigneeText: qaTicketSetup.assigneeText,
            summary: qaTicketSetup.assigneeSummary,
            epics: qaTicketSetup.epics,
          }),
        );
        record(
          'qa: an unsupported required field is named and blocks Send, not the scan hand-off',
          qaTicketSetup.ok === true
            && qaTicketSetup.bugTypeValue === '10002'
            && qaTicketSetup.hasAreaField === true
            && /Release train/.test(String(qaTicketSetup.unsupportedText))
            && qaTicketSetup.scanOpenedOnContinue === true
            && qaTicketSetup.ticketClosedOnContinue === true
            && qaTicketSetup.reviewBlocked === true
            && /Release train/.test(String(qaTicketSetup.blockText)),
          JSON.stringify({
            bugTypeValue: qaTicketSetup.bugTypeValue,
            hasAreaField: qaTicketSetup.hasAreaField,
            unsupportedText: qaTicketSetup.unsupportedText,
            scanOpened: qaTicketSetup.scanOpenedOnContinue,
            ticketClosed: qaTicketSetup.ticketClosedOnContinue,
            reviewBlocked: qaTicketSetup.reviewBlocked,
            blockText: qaTicketSetup.blockText,
          }),
        );
        const setupDraft = servers.state.qaDrafts && servers.state.qaDrafts['copy-diff'];
        record(
          'qa: the ticket definition is saved as a server draft without creating a Jira ticket',
          Boolean(setupDraft)
            && setupDraft.ticket
            && setupDraft.ticket.projectKey === 'TEST'
            && setupDraft.ticket.issueTypeId === '10002'
            && setupDraft.ticket.values
            && setupDraft.ticket.values.assignee
            && setupDraft.ticket.values.assignee.accountId === 'acc-josh'
            && setupDraft.ticket.summary === '[fixture] Copy diff ticket'
            && setupDraft.ticket.parent
            && setupDraft.ticket.parent.mode === 'existing'
            && setupDraft.ticket.parent.epicKey === 'TEST-EPIC'
            && (servers.state.qaSubmitCalls || 0) === 0
            && Object.keys(servers.state.qaSubmitted || {}).length === 0,
          JSON.stringify({
            draft: setupDraft && {
              projectKey: setupDraft.ticket && setupDraft.ticket.projectKey,
              issueTypeId: setupDraft.ticket && setupDraft.ticket.issueTypeId,
              values: setupDraft.ticket && setupDraft.ticket.values,
            },
            submits: servers.state.qaSubmitCalls || 0,
            submitted: Object.keys(servers.state.qaSubmitted || {}).length,
          }),
        );
        const metaCallsAfterSetup = servers.state.qaMetaCalls.length;

        // Triage stages findings locally: Add/Remove never writes to Jira.
        const qaStage = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const root = document.querySelector('[data-qa-row="spelling"]');
          const create = root ? root.querySelector('[data-qa-create-ticket="spelling"]') : null;
          if (!create) return JSON.stringify({ ok: false, reason: 'no-spelling-create' });
          create.click();
          await wait(250);
          const body = root.querySelector('[data-qa-accordion-body="scan"]');
          const line = () => document.querySelector('[data-qa-decisions="spelling"]');
          const toggle = document.querySelector('[data-qa-rows="spelling"] [data-qa-toggle]');
          if (!toggle) return JSON.stringify({ ok: false, reason: 'no-toggle' });
          toggle.click();
          await wait(120);
          const afterAdd = line() ? line().textContent : '';
          const toggleNow = document.querySelector('[data-qa-rows="spelling"] [data-qa-toggle]');
          const labelAfter = toggleNow ? toggleNow.textContent : '';
          if (toggleNow) toggleNow.click();
          await wait(120);
          const afterRemove = line() ? line().textContent : '';
          return JSON.stringify({
            ok: true,
            scanOpen: Boolean(body && !body.hidden),
            afterAdd,
            labelAfter,
            afterRemove,
          });
        })()`));
        record(
          'qa: staging adds and removes a finding without writing to Jira',
          qaStage.ok === true
            && qaStage.scanOpen === true
            && /1 finding staged for this ticket/.test(String(qaStage.afterAdd))
            && qaStage.labelAfter === 'Remove from ticket'
            && /No findings staged/.test(String(qaStage.afterRemove))
            && (servers.state.qaSubmitCalls || 0) === 0
            && !(servers.state.lastQaToggle),
          JSON.stringify({
            stage: qaStage,
            submits: servers.state.qaSubmitCalls || 0,
            legacyToggle: Boolean(servers.state.lastQaToggle),
          }),
        );

        // Every finding is marked on the page and numbered to match the row.
        const qaMarks = JSON.parse(await page.evaluate(`(() => {
          const rows = document.querySelector('[data-qa-rows="spelling"]');
          const text = rows ? rows.textContent : '';
          return JSON.stringify({
            boxes: document.querySelectorAll('.jiratack-qa-mark').length,
            badges: Array.from(document.querySelectorAll('.jiratack-qa-mark-badge'))
              .map((badge) => badge.textContent).slice(0, 6),
            classLabels: /(^|\\s)(div|p|li|span|td)[.#][a-z]/i.test(text),
          });
        })()`));
        record(
          'qa: every spelling finding is marked and numbered on the page',
          qaMarks.boxes > 0 && qaMarks.badges.includes('1'),
          JSON.stringify(qaMarks),
        );
        record(
          'qa: rows carry page context, not CSS selectors',
          qaMarks.classLabels === false,
          JSON.stringify(qaMarks),
        );

        // A pack word is in the page but not in the rows: checked before the
        // dictionary, and the panel says which pack is on.
        const qaPack = JSON.parse(await page.evaluate(`(() => {
          const rows = document.querySelector('[data-qa-rows="spelling"]');
          const text = rows ? rows.textContent : '';
          const label = document.querySelector('[data-qa-packs]');
          return JSON.stringify({
            label: label ? label.textContent : '',
            flagged: /Paclitaxel/i.test(text),

          });
        })()`));
        record(
          'qa: an enabled sector pack stops its words being flagged',
          /Glossaries: Medical/.test(String(qaPack.label)) && qaPack.flagged === false,
          JSON.stringify(qaPack),
        );

        // The reviewer can override the language and glossaries for this page
        // without changing the canvas default.
        const qaDicts = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const open = () => document.querySelector('[data-qa-dicts]');
          if (!open()) return JSON.stringify({ ok: false, reason: 'no-button' });
          open().click();
          await wait(120);
          const menu = document.querySelector('[data-qa-dict-menu]');
          const select = document.querySelector('[data-qa-dict-language]');
          const boxes = Array.from(document.querySelectorAll('[data-qa-dict-pack]'))
            .map((box) => box.dataset.qaDictPack);
          if (!menu || !select) return JSON.stringify({ ok: false, reason: 'no-menu' });
          select.value = 'es';
          document.querySelector('[data-qa-dict-apply]').click();
          await wait(350);
          const manual = (document.querySelector('[data-qa-language]') || {}).textContent || '';
          open().click();
          await wait(120);
          document.querySelector('[data-qa-dict-reset]').click();
          await wait(350);
          const reset = (document.querySelector('[data-qa-language]') || {}).textContent || '';
          return JSON.stringify({ ok: true, boxes, manual, reset });
        })()`));
        record(
          'qa: language and glossaries can be overridden for one page',
          qaDicts.ok === true
            && qaDicts.boxes.includes('medical')
            && /Spanish \(manual\)/.test(String(qaDicts.manual))
            && !/manual/.test(String(qaDicts.reset)),
          JSON.stringify(qaDicts),
        );

        // A re-render invalidates the stored node path. The mark must still be
        // found from its sentence rather than silently disappearing.
        const qaFallback = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const marked = () => document.querySelectorAll('.jiratack-qa-mark').length;
          const before = marked();
          const para = document.getElementById('copy-typos');
          if (!para) return JSON.stringify({ ok: false, reason: 'no-para' });
          const span = document.createElement('span');
          while (para.firstChild) span.appendChild(para.firstChild);
          para.appendChild(span);
          window.dispatchEvent(new Event('scroll'));
          await wait(300);
          return JSON.stringify({ ok: true, before, after: marked() });
        })()`));
        record(
          'qa: a stale anchor still finds its sentence on the page',
          qaFallback.ok === true && qaFallback.before > 0 && qaFallback.after >= qaFallback.before,
          JSON.stringify(qaFallback),
        );

        const qaChrome = JSON.parse(await page.evaluate(`(() => {
          const filters = document.querySelector('[data-qa-filters="spelling"]');
          const chips = Array.from(document.querySelectorAll('[data-qa-filters="spelling"] .jt-chip'));
          const section = document.querySelector('[data-qa-findings-head="spelling"]');
          const row = document.querySelector('[data-qa-row="spelling"]');
          const rows = Array.from(document.querySelectorAll('[data-qa-rows="spelling"] [data-qa-status]'));
          const statuses = new Set(rows.map((node) => node.dataset.qaStatus));
          const decided = rows.some((node) => node.dataset.qaDecision === 'kept'
            || node.dataset.qaDecision === 'stet');
          return JSON.stringify({
            chips: chips.length,
            active: chips.filter((chip) => chip.classList.contains('jt-chip--active')).length,
            hidden: filters ? filters.hidden : null,
            // The chips earn their place only when they narrow something.
            expected: statuses.size > 1 || decided,
            // A bordered, padded box read as a field to type into (D86).
            border: filters ? getComputedStyle(filters).borderTopWidth : '',
            section: section ? section.textContent : '',
            tinted: row ? getComputedStyle(row).backgroundColor : '',
          });
        })()`));
        record(
          'qa: filter chips appear only when they narrow something',
          qaChrome.hidden === !qaChrome.expected
            && (qaChrome.hidden || (qaChrome.chips >= 2 && qaChrome.active === 1))
            && qaChrome.border === '0px'
            && /Findings \u00b7 \d+/.test(String(qaChrome.section))
            && qaChrome.tinted !== 'rgba(0, 0, 0, 0)',
          JSON.stringify(qaChrome),
        );

        // The row and the page carry the same number, and filtering keeps them.
        const qaNumbers = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const rowNumbers = () => Array.from(document.querySelectorAll('[data-qa-number]'))
            .map((node) => Number(node.textContent));
          const badgeNumbers = () => Array.from(document.querySelectorAll('.jiratack-qa-mark-badge'))
            .map((node) => Number(node.textContent));
          const before = { rows: rowNumbers(), badges: badgeNumbers() };
          const chip = document.querySelector('[data-qa-filter="spelling:warning"]');
          if (chip) {
            chip.click();
            await wait(200);
          }
          return JSON.stringify({
            before,
            after: { rows: rowNumbers(), badges: badgeNumbers() },
            filtered: Boolean(chip),
          });
        })()`));
        record(
          'qa: rows and marks carry the same number, and a filter keeps them',
          qaNumbers.before.rows.length > 0
            && qaNumbers.before.rows.join(',') === qaNumbers.before.badges.join(',')
            && (!qaNumbers.filtered
              || qaNumbers.after.rows.every((number) => qaNumbers.before.rows.includes(number))),
          JSON.stringify(qaNumbers),
        );

        // A proper noun goes into the site dictionary from the row menu; the row
        // disappears and a re-run does not flag it again.
        const qaDictAdd = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const rows = () => document.querySelectorAll('[data-qa-rows="spelling"] [data-qa-toggle]').length;
          const before = rows();
          const more = document.querySelector('[data-qa-rows="spelling"] [data-qa-more]');
          if (!more) return JSON.stringify({ ok: false, reason: 'no-menu' });
          const trigger = more.textContent;
          more.click();
          await wait(80);
          const items = Array.from(document.querySelectorAll('[data-qa-row-menu-action]'))
            .map((node) => node.textContent);
          const action = document.querySelector('[data-qa-row-menu-action="dictionary"]');
          if (!action) return JSON.stringify({ ok: false, reason: 'no-dictionary-item' });
          action.click();
          for (let attempt = 0; attempt < 60; attempt += 1) {
            if (rows() === before - 1) return JSON.stringify({ ok: true, before, after: rows(), trigger, items });
            await wait(100);
          }
          return JSON.stringify({ ok: false, before, after: rows() });
        })()`));
        record(
          'qa: a word can be added to the site dictionary from a finding',
          qaDictAdd.ok === true
            && /Not a problem/.test(String(qaDictAdd.trigger))
            && qaDictAdd.items.length === 2
            && qaDictAdd.items.some((item) => /Ignore on this canvas/.test(item))
            && qaDictAdd.items.some((item) => /Add to Custom Terms/.test(item))
            && Array.isArray(servers.state.qaDictionary)
            && servers.state.qaDictionary.length === 1,
          JSON.stringify({ ...qaDictAdd, dictionary: servers.state.qaDictionary }),
        );

        // The dock can also take a word the page never flagged: a product name
        // known before a run. Adding is a reviewing act; removing is not (D88).
        const qaTermTyped = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const open = document.querySelector('[data-qa-dicts]');
          if (!open) return JSON.stringify({ ok: false, reason: 'no-menu-button' });
          open.click();
          await wait(80);
          const input = document.querySelector('[data-qa-term-input]');
          const add = document.querySelector('[data-qa-term-add]');
          if (!input || !add) return JSON.stringify({ ok: false, reason: 'no-term-control' });
          input.value = 'Montefiore';
          add.click();
          for (let attempt = 0; attempt < 60; attempt += 1) {
            const note = document.querySelector('[data-qa-term-note]');
            if (note && !note.hidden && /Montefiore/.test(note.textContent)) {
              const count = (document.querySelector('[data-qa-term-count]') || {}).textContent || '';
              document.body.click();
              return JSON.stringify({ ok: true, note: note.textContent, count });
            }
            await wait(100);
          }
          return JSON.stringify({ ok: false, reason: 'timeout' });
        })()`));
        record(
          'qa: a word can be typed into Custom Terms from the dock',
          qaTermTyped.ok === true
            && /Custom Terms \(\d+\)/.test(String(qaTermTyped.count))
            && Array.isArray(servers.state.qaDictionary)
            && servers.state.qaDictionary.some((entry) => entry.word === 'montefiore'),
          JSON.stringify({ ...qaTermTyped, dictionary: servers.state.qaDictionary }),
        );

        const qaDictRerun = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const run = document.querySelector('[data-qa-run="spelling"]');
          if (!run) return JSON.stringify({ ok: false, reason: 'no-run' });
          run.click();
          for (let attempt = 0; attempt < 200; attempt += 1) {
            const state = document.querySelector('[data-qa-state="spelling"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) {
              const note = document.querySelector('[data-qa-note="spelling"]');
              return JSON.stringify({
                ok: true,
                state: text,
                note: note ? note.textContent : '',
                rows: document.querySelectorAll('[data-qa-rows="spelling"] [data-qa-toggle]').length,
              });
            }
            await wait(100);
          }
          return JSON.stringify({ ok: false, reason: 'timeout' });
        })()`));
        const qaSuppressed = JSON.parse(await page.evaluate(`(() => {
          const line = document.querySelector('[data-qa-skipped-line]');
          return JSON.stringify({ text: line ? line.textContent : '' });
        })()`));
        record(
          'qa: a dictionary word is not flagged again and the run says what it hid',
          qaDictRerun.ok === true
            && /1 skipped by Custom Terms/.test(String(qaSuppressed.text)),
          JSON.stringify({ state: qaDictRerun.state, skipped: qaSuppressed.text }),
        );

        // What the dictionary hid is visible on demand, in grey, and can be
        // undone at the moment the mistake is noticed.
        const qaAudit = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const line = () => document.querySelector('[data-qa-skipped-line]');
          const show = () => document.querySelector('[data-qa-skipped-show]');
          if (!line() || !show()) return JSON.stringify({ ok: false, reason: 'no-skip-line' });
          const text = line().textContent;
          const greyBefore = document.querySelectorAll('.jiratack-qa-mark-muted').length;
          show().click();
          await wait(220);
          const removeControl = document.querySelector('[data-qa-skipped-remove]');
          const greyAfter = document.querySelectorAll('.jiratack-qa-mark-muted').length;
          if (!removeControl) return JSON.stringify({ ok: false, reason: 'no-remove', text, greyAfter });
          const word = removeControl.dataset.qaSkippedRemove;
          // Raising something while auditing records the exclusion on the ticket.
          const toggle = document.querySelector('[data-qa-rows="spelling"] [data-qa-toggle]');
          if (toggle) {
            toggle.click();
            await wait(900);
          }
          removeControl.click();
          await wait(500);
          return JSON.stringify({
            ok: true,
            text,
            word,
            greyBefore,
            greyAfter,
            greyFinal: document.querySelectorAll('.jiratack-qa-mark-muted').length,
            rowsAfter: document.querySelectorAll('[data-qa-rows="spelling"] [data-qa-toggle]').length,
          });
        })()`));
        // The dock reads Custom Terms; managing them belongs to the canvas page.
        const qaTermsLabel = JSON.parse(await page.evaluate(`(() => {
          const label = document.querySelector('[data-qa-detail-body="spelling"]');
          const rowFact = document.querySelector('[data-qa-decisions="spelling"] [data-qa-dictionary-count]');
          const toggle = document.querySelector('[data-qa-dictionary-enabled]');
          return JSON.stringify({
            text: label ? label.textContent : '',
            isButton: label ? label.tagName === 'BUTTON' : null,
            inRow: Boolean(rowFact),
            toggleInDock: Boolean(toggle),
          });
        })()`));
        record(
          'qa: Custom Terms is read-only in the dock',
          /Custom Terms \(\d+\)/.test(String(qaTermsLabel.text))
            && qaTermsLabel.isButton === false
            // On is the normal state, so it is a fact in Details, not chrome.
            && qaTermsLabel.inRow === false
            && qaTermsLabel.toggleInDock === false,
          JSON.stringify(qaTermsLabel),
        );

        const auditDraft = servers.state.qaDrafts && servers.state.qaDrafts.spelling;
        const auditSkipped = auditDraft ? auditDraft.skippedWords : null;
        record(
          'qa: the audit lists what the dictionary hid, and removing it brings the finding back',
          qaAudit.ok === true
            && /skipped by Custom Terms/.test(String(qaAudit.text))
            && qaAudit.greyBefore === 0
            && qaAudit.greyAfter > 0
            && qaAudit.greyFinal === 0
            && Array.isArray(auditSkipped)
            && auditSkipped.includes(qaAudit.word)
            && Array.isArray(servers.state.qaDictionary)
            // Undo removes that word, and only that word: another term added
            // earlier stays (D88 makes removal admin-only, but a removal is
            // still targeted).
            && !servers.state.qaDictionary.some((entry) => entry.word === qaAudit.word)
            && servers.state.qaDictionary.some((entry) => entry.word === 'montefiore')
            && qaAudit.rowsAfter > 0,
          JSON.stringify({ audit: qaAudit, skippedOnTicket: auditSkipped, dictionary: servers.state.qaDictionary }),
        );

        // D53: the workspace docks to the right and owns that side while open.
        const qaDock = JSON.parse(await page.evaluate(`(() => {
          const panel = document.getElementById('jiratack-qa-panel');
          const sidebar = document.getElementById('jiratack-sidebar');
          const rect = panel.getBoundingClientRect();
          return JSON.stringify({
            open: panel.style.display !== 'none',
            width: Math.round(rect.width),
            right: Math.round(window.innerWidth - rect.right),
            sidebar: sidebar ? getComputedStyle(sidebar).display : 'missing',
            docked: document.body.classList.contains('jiratack-qa-docked'),
          });
        })()`));
        record(
          'qa: the workspace docks right and replaces the ticket sidebar',
          qaDock.open === true && qaDock.width > 320 && qaDock.right === 0
            && qaDock.sidebar === 'none' && qaDock.docked === true,
          JSON.stringify(qaDock),
        );

        const qaTicketsView = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const qaSwitch = document.querySelector('#jiratack-qa-panel [data-qa-switch]');
          const qaRect = qaSwitch ? qaSwitch.getBoundingClientRect() : null;
          const button = document.querySelector('#jiratack-qa-panel [data-qa-switch-view="tickets"]');
          if (!button) return JSON.stringify({ ok: false, reason: 'no-tickets-button' });
          button.click();
          await wait(150);
          const sidebar = document.getElementById('jiratack-sidebar');
          const sidebarSwitch = document.querySelector('#jiratack-sidebar [data-qa-switch]');
          const sidebarRect = sidebarSwitch ? sidebarSwitch.getBoundingClientRect() : null;
          const closed = {
            panel: document.getElementById('jiratack-qa-panel').style.display,
            sidebar: sidebar ? getComputedStyle(sidebar).display : 'missing',
            docked: document.body.classList.contains('jiratack-qa-docked'),
            top: sidebarRect ? Math.round(sidebarRect.top) : null,
            left: sidebarRect ? Math.round(sidebarRect.left) : null,
          };
          // Put the workspace back for the assertions that follow.
          const opener = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
          if (!opener) return JSON.stringify({ ok: false, reason: 'no-qa-switch-in-sidebar', closed });
          opener.click();
          await wait(150);
          return JSON.stringify({
            closed,
            qaTop: qaRect ? Math.round(qaRect.top) : null,
            qaLeft: qaRect ? Math.round(qaRect.left) : null,
            viewport: window.innerWidth,
            reopened: document.getElementById('jiratack-qa-panel').style.display !== 'none',
          });
        })()`));
        record(
          'qa: Tickets returns the sidebar and the launcher reopens the workspace',
          qaTicketsView.closed
            && qaTicketsView.closed.panel === 'none'
            && qaTicketsView.closed.sidebar !== 'none'
            && qaTicketsView.closed.docked === false
            && qaTicketsView.reopened === true,
          JSON.stringify(qaTicketsView),
        );
        // The docks are different widths, so "same place" means the same row at
        // the top of whichever view is showing - never a floating corner button.
        record(
          'qa: the switch is at the top of both views',
          qaTicketsView.qaTop !== null
            && Math.abs(qaTicketsView.qaTop - (qaTicketsView.closed || {}).top) <= 2,
          JSON.stringify({ qaTop: qaTicketsView.qaTop, qaLeft: qaTicketsView.qaLeft, tickets: qaTicketsView.closed }),
        );

        // One at a time: the row opens the review bar, the arrows move, A adds
        // to the ticket, Escape leaves.
        const qaReview = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const panel = document.getElementById('jiratack-qa-panel');
          const rowEl = document.querySelector('[data-qa-rows="spelling"] [data-qa-key]');
          const target = rowEl ? rowEl.querySelector('[data-qa-subtext]') : null;
          if (!target) return JSON.stringify({ ok: false, reason: 'no-row-target' });
          target.click();
          await wait(150);
          const bar = () => document.querySelector('[data-qa-review-bar]');
          if (!bar() || bar().hidden) {
            return JSON.stringify({
              ok: false,
              reason: 'no-bar',
              rows: document.querySelectorAll('[data-qa-rows="spelling"] [data-qa-key]').length,
              toggles: document.querySelectorAll('[data-qa-rows="spelling"] [data-qa-toggle]').length,
              barHidden: bar() ? bar().hidden : 'missing',
            });
          }
          const first = (bar().querySelector('[data-qa-review-count]') || {}).textContent;
          const currentRow = () => document.querySelector('[data-qa-rows="spelling"] [data-qa-current="true"]');
          const selectedEl = currentRow();
          const selectedStyle = selectedEl ? getComputedStyle(selectedEl) : null;
          const selected = {
            count: document.querySelectorAll('[data-qa-rows="spelling"] [data-qa-current="true"]').length,
            background: selectedStyle ? selectedStyle.backgroundColor : '',
            outline: selectedStyle ? selectedStyle.outlineWidth : '',
            text: selectedEl ? selectedEl.textContent.slice(0, 24) : '',
          };
          panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
          await wait(150);
          const second = (document.querySelector('[data-qa-review-count]') || {}).textContent;
          const movedEl = currentRow();
          const moved = {
            count: document.querySelectorAll('[data-qa-rows="spelling"] [data-qa-current="true"]').length,
            text: movedEl ? movedEl.textContent.slice(0, 24) : '',
          };
          panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
          await wait(600);
          const barActionCount = bar().querySelectorAll('[data-qa-review-add], [data-qa-review-ignore], [data-qa-review-keep], [data-qa-review-stet]').length;
          const currentRowEl = document.querySelector('[data-qa-rows="spelling"] [data-qa-current="true"]');
          const addLabel = currentRowEl
            ? ((currentRowEl.querySelector('[data-qa-toggle]') || {}).textContent || '')
            : '';
          const current = document.querySelectorAll('.jiratack-qa-mark-current').length;
          const barContext = document.querySelector('[data-qa-review-bar] [data-qa-detail-context]');
          const liveContext = document.querySelector('[data-qa-rows="spelling"] [data-qa-subtext]');
          const rowStyle = getComputedStyle(liveContext || target);
          panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await wait(100);
          return JSON.stringify({
            ok: true,
            first,
            second,
            addLabel,
            closed: bar().hidden,
            current,
            reviewButtons: document.querySelectorAll('[data-qa-spell-review]').length,
            barContext: barContext ? barContext.textContent : '',
            rowWhiteSpace: rowStyle.whiteSpace,
            rowOverflow: rowStyle.overflow,
            selected,
            moved,
            barActionCount,
          });
        })()`));
        record(
          'qa: review walks the filter one finding at a time and A adds it',
          qaReview.ok === true
            && qaReview.first !== qaReview.second
            && qaReview.addLabel === 'Remove from ticket'
            && qaReview.closed === true
            && qaReview.current === 1
            // Selection is review: no third entry point into triage (D86).
            && qaReview.reviewButtons === 0
            // Wrapped cards show context in full (D140); the detail bar
            // still carries the same full sentence and review controls.
            && qaReview.rowWhiteSpace === 'normal'
            && qaReview.rowOverflow === 'visible'
            && qaReview.barContext.length > 0
            && !/\u2026/.test(String(qaReview.barContext))
            // The finding under examination is marked in the list as well as
            // on the page, and the mark follows the cursor.
            && qaReview.selected.count === 1
            && qaReview.selected.background !== 'rgba(0, 0, 0, 0)'
            && parseFloat(qaReview.selected.outline) >= 2
            && qaReview.moved.count === 1
            && qaReview.moved.text !== qaReview.selected.text
            // One action set, in the row: the bar shows the finding.
            && qaReview.barActionCount === 0,
          JSON.stringify(qaReview),
        );

        // A page badge is also a control: it brings the dock back and selects
        // that finding, the reverse of clicking a row.
        const qaBadge = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const tickets = document.querySelector('#jiratack-qa-panel [data-qa-switch-view="tickets"]');
          if (!tickets) return JSON.stringify({ ok: false, reason: 'no-tickets-switch' });
          tickets.click();
          await wait(200);
          const badge = document.querySelector('[data-qa-mark-number="2"]');
          if (!badge) return JSON.stringify({ ok: false, reason: 'no-badge' });
          badge.click();
          await wait(300);
          const panel = document.getElementById('jiratack-qa-panel');
          const bar = document.querySelector('[data-qa-review-bar]');
          const workspaceBar = document.querySelector('[data-qa-workspace]');
          const details = document.querySelector('[data-qa-details="spelling"]');
          return JSON.stringify({
            ok: true,
            open: panel ? getComputedStyle(panel).display !== 'none' : false,
            barHidden: bar ? bar.hidden : true,
            count: (document.querySelector('[data-qa-review-count]') || {}).textContent || '',
            // The finding is in the tool's workspace, not expanded inline in
            // the tool list (D82): the back bar is visible and the rows render.
            workspaceTitle: (document.querySelector('[data-qa-workspace-title]') || {}).textContent || '',
            listMode: workspaceBar ? (workspaceBar.hidden === true) : null,
            detailsOpen: details ? details.hidden === false : null,
          });
        })()`));
        record(
          'qa: clicking a page number selects that finding in the dock',
          qaBadge.ok === true
            && qaBadge.open === true
            && qaBadge.barHidden === false
            && /^2 of /.test(String(qaBadge.count)),
          JSON.stringify(qaBadge),
        );
        record(
          'qa: a page number opens the finding inside its workspace',
          qaBadge.ok === true
            && qaBadge.listMode === false
            && qaBadge.workspaceTitle === 'Spelling'
            && qaBadge.detailsOpen === true,
          JSON.stringify({ listMode: qaBadge.listMode, title: qaBadge.workspaceTitle, detailsOpen: qaBadge.detailsOpen }),
        );

        // D125: the full scan wizard — stage findings, review a generated
        // editable description, add attachments, then Send creates the ticket
        // once. Nothing reaches Jira before Submit.
        const submitsBeforeWizard = servers.state.qaSubmitCalls || 0;
        const metaCallsBeforeReadability = servers.state.qaMetaCalls.length;
        const qaWizardDraft = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const root = document.querySelector('[data-qa-row="readability"]');
          if (!root) return JSON.stringify({ ok: false, reason: 'no-readability-row' });
          const create = root.querySelector('[data-qa-create-ticket="readability"]');
          if (!create) return JSON.stringify({ ok: false, reason: 'no-readability-create' });
          create.click();
          await wait(300);
          const helperEl = root.querySelector('[data-qa-wizard-help="true"]');
          const helperText = helperEl ? helperEl.textContent : '';
          const helperVisible = Boolean(helperEl && helperEl.offsetParent !== null);
          const helperAboveTicket = Boolean(
            helperEl
            && helperEl.nextElementSibling
            && helperEl.nextElementSibling.dataset
            && helperEl.nextElementSibling.dataset.qaAccordion === 'ticket',
          );
          const line = () => root.querySelector('[data-qa-decisions="readability"]');
          let toggle = null;
          for (let attempt = 0; attempt < 60 && !toggle; attempt += 1) {
            toggle = root.querySelector('[data-qa-rows="readability"] [data-qa-toggle]');
            if (!toggle) await wait(100);
          }
          if (!toggle) return JSON.stringify({ ok: false, reason: 'no-readability-toggle' });
          toggle.click();
          await wait(150);
          const stagedLine = line() ? line().textContent : '';
          const reviewBtn = root.querySelector('[data-qa-review-ticket="readability"]');
          if (!reviewBtn) return JSON.stringify({ ok: false, reason: 'no-review-button', stagedLine });
          reviewBtn.click();
          let form = null;
          for (let attempt = 0; attempt < 100; attempt += 1) {
            await wait(100);
            form = root.querySelector('[data-qa-ticket-form="readability"]');
            if (form
              && form.querySelector('[data-qa-wizard-description="readability"]')
              && form.querySelector('[data-qa-wizard-summary="readability"]')
              && form.querySelector('[data-qa-field="priority"]')) break;
          }
          if (!form) return JSON.stringify({ ok: false, reason: 'no-review-form' });
          const desc0 = form.querySelector('[data-qa-wizard-description="readability"]');
          const summary0 = form.querySelector('[data-qa-wizard-summary="readability"]');
          const description0 = desc0 ? desc0.value : '';
          await wait(80);
          const focusedSummary = document.activeElement === summary0;
          const focusDebug = {
            activeDataset: document.activeElement && document.activeElement.dataset
              ? document.activeElement.dataset.qaWizardSummary || document.activeElement.dataset.qaField || ''
              : '',
            summaryIsActive: document.activeElement === summary0,
          };
          const scanClosedOnReview = root.querySelector('[data-qa-accordion-body="scan"]').hidden;
          const ticketOpenOnReview = !root.querySelector('[data-qa-accordion-body="ticket"]').hidden;
          const edited = form.querySelector('[data-qa-desc-edited]');

          desc0.value = 'Manual reviewed description for readability ticket.';
          desc0.dispatchEvent(new Event('input', { bubbles: true }));
          await wait(150);
          const editedVisible = Boolean(edited && !edited.hidden);

          const fileInput = root.querySelector('[data-qa-attachment-input="readability"]');
          if (fileInput) {
            try {
              const file = new File(['evidence'], 'evidence.txt', { type: 'text/plain' });
              const dt = new DataTransfer();
              dt.items.add(file);
              fileInput.files = dt.files;
              fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            } catch (e) { /* File API may be restricted */ }
          }
          let statuses = [];
          for (let attempt = 0; attempt < 180; attempt += 1) {
            statuses = Array.from(root.querySelectorAll('[data-qa-attachment-status]'))
              .map((node) => node.dataset.qaAttachmentStatus);
            if (statuses.length >= 2 && statuses.every((s) => s === 'ready' || s === 'failed')) break;
            await wait(100);
          }

          const back = root.querySelector('[data-qa-wizard-back]');
          if (back) back.click();
          await wait(220);
          const ticketHiddenOnBack = root.querySelector('[data-qa-accordion-body="ticket"]').hidden;
          const scanVisibleOnBack = !root.querySelector('[data-qa-accordion-body="scan"]').hidden;
          const removeToggle = Array.from(root.querySelectorAll('[data-qa-rows="readability"] [data-qa-toggle]'))
            .find((node) => /Remove from ticket/.test(node.textContent));
          if (removeToggle) removeToggle.click();
          await wait(150);
          const afterRemoveLine = line() ? line().textContent : '';
          const addAgain = Array.from(root.querySelectorAll('[data-qa-rows="readability"] [data-qa-toggle]'))
            .find((node) => /Add to ticket/.test(node.textContent));
          if (addAgain) addAgain.click();
          await wait(150);
          const stagedLine2 = line() ? line().textContent : '';
          const reviewBtn2 = root.querySelector('[data-qa-review-ticket="readability"]');
          if (reviewBtn2) reviewBtn2.click();
          await wait(350);
          const desc2 = root.querySelector('[data-qa-wizard-description="readability"]');
          const stale = root.querySelector('[data-qa-desc-stale="true"]');
          const staleVisible = Boolean(stale && !stale.hidden);
          const staleText = stale ? stale.textContent : '';
          const keptEdit = desc2 ? desc2.value : '';
          const regen = root.querySelector('[data-qa-regenerate="readability"]');
          if (regen) regen.click();
          await wait(220);
          const descAfterRegen = root.querySelector('[data-qa-wizard-description="readability"]');
          const afterRegenVal = descAfterRegen ? descAfterRegen.value : '';
          const editedAfterRegen = root.querySelector('[data-qa-desc-edited]');
          const editedAfterRegenHidden = editedAfterRegen ? editedAfterRegen.hidden : null;

          descAfterRegen.value = 'Manual reviewed description for readability ticket.';
          descAfterRegen.dispatchEvent(new Event('input', { bubbles: true }));
          await wait(150);
          const editedFinal = root.querySelector('[data-qa-desc-edited]');
          const editedFinalVisible = Boolean(editedFinal && !editedFinal.hidden);

          const reviewForm = root.querySelector('[data-qa-ticket-form="readability"]');
          const priority = reviewForm.querySelector('[data-qa-field="priority"]');
          priority.value = '3';
          priority.dispatchEvent(new Event('change', { bubbles: true }));
          const summary = reviewForm.querySelector('[data-qa-wizard-summary="readability"]');
          summary.value = '[JiraTack] Readability reviewed';
          summary.dispatchEvent(new Event('input', { bubbles: true }));
          const assignee = reviewForm.querySelector('[data-qa-assignee-input]');
          assignee.value = 'josh';
          assignee.dispatchEvent(new Event('input', { bubbles: true }));
          let option = null;
          for (let attempt = 0; attempt < 60 && !option; attempt += 1) {
            await wait(100);
            option = reviewForm.querySelector('[data-qa-assignee-option]');
          }
          if (option) option.click();
          await wait(200);
          const submitBtn = root.querySelector('[data-qa-submit-ticket="readability"]');
          const submitText = submitBtn ? submitBtn.textContent : '';
          const submitDisabled = submitBtn ? submitBtn.disabled : null;
          const blocked = root.querySelector('[data-qa-submit-blocked="readability"]');
          const blockVisible = Boolean(blocked && !blocked.hidden);
          await wait(900);
          return JSON.stringify({
            ok: true,
            helperText,
            helperVisible,
            helperAboveTicket,
            stagedLine,
            stagedLine2,
            afterRemoveLine,
            description0,
            focusedSummary,
            focusDebug,
            scanClosedOnReview,
            ticketOpenOnReview,
            editedVisible,
            attachmentStatuses: statuses,
            attachmentCount: root.querySelectorAll('[data-qa-attachment]').length,
            ticketHiddenOnBack,
            scanVisibleOnBack,
            staleVisible,
            staleText,
            keptEdit,
            afterRegenVal,
            editedAfterRegenHidden,
            editedFinalVisible,
            submitText,
            submitDisabled,
            blockVisible,
          });
        })()`));
        const readabilityDraft = servers.state.qaDrafts && servers.state.qaDrafts.readability;
        record(
          'qa: the wizard opens with a three-step helper paragraph above the accordions',
          qaWizardDraft.ok === true
            && qaWizardDraft.helperVisible === true
            && qaWizardDraft.helperAboveTicket === true
            && /^Create a QA ticket in three steps:/.test(String(qaWizardDraft.helperText))
            && /Continue to scan/.test(String(qaWizardDraft.helperText))
            && /Add to ticket/.test(String(qaWizardDraft.helperText))
            && /Leave as is/.test(String(qaWizardDraft.helperText))
            && /Review ticket/.test(String(qaWizardDraft.helperText))
            && /Send to Jira/.test(String(qaWizardDraft.helperText)),
          JSON.stringify({ text: qaWizardDraft.helperText, visible: qaWizardDraft.helperVisible, above: qaWizardDraft.helperAboveTicket }),
        );
        record(
          'qa: the wizard stages findings, opens review with focus and a generated editable description',
          qaWizardDraft.ok === true
            && /1 finding staged for this ticket/.test(String(qaWizardDraft.stagedLine))
            && qaWizardDraft.stagedLine2.includes('1 finding staged for this ticket')
            && /No findings staged/.test(String(qaWizardDraft.afterRemoveLine))
            && qaWizardDraft.scanClosedOnReview === true
            && qaWizardDraft.ticketOpenOnReview === true
            && qaWizardDraft.focusedSummary === true
            && /Readability|Fixture user/i.test(String(qaWizardDraft.description0))
            && qaWizardDraft.editedVisible === true
            && qaWizardDraft.attachmentStatuses.length >= 2
            && qaWizardDraft.attachmentStatuses.every((status) => status === 'ready')
            && qaWizardDraft.ticketHiddenOnBack === true
            && qaWizardDraft.scanVisibleOnBack === true
            && qaWizardDraft.staleVisible === true
            && /Regenerate/.test(String(qaWizardDraft.staleText))
            && qaWizardDraft.keptEdit === 'Manual reviewed description for readability ticket.'
            && qaWizardDraft.afterRegenVal !== qaWizardDraft.keptEdit
            && qaWizardDraft.editedAfterRegenHidden === true
            && qaWizardDraft.editedFinalVisible === true
            && qaWizardDraft.submitText === 'Send to Jira'
            && qaWizardDraft.submitDisabled === false
            && qaWizardDraft.blockVisible === false,
          JSON.stringify(qaWizardDraft),
        );
        record(
          'qa: editing the description is marked, preserved across Back, and only regenerated on request',
          qaWizardDraft.ok === true
            && qaWizardDraft.editedVisible === true
            && qaWizardDraft.keptEdit === 'Manual reviewed description for readability ticket.'
            && qaWizardDraft.staleVisible === true
            && qaWizardDraft.afterRegenVal !== qaWizardDraft.keptEdit
            && qaWizardDraft.editedAfterRegenHidden === true
            && qaWizardDraft.editedFinalVisible === true,
          JSON.stringify({
            editedVisible: qaWizardDraft.editedVisible,
            keptEdit: qaWizardDraft.keptEdit,
            staleVisible: qaWizardDraft.staleVisible,
            afterRegen: qaWizardDraft.afterRegenVal,
            editedAfterRegenHidden: qaWizardDraft.editedAfterRegenHidden,
          }),
        );
        record(
          'qa: draft persistence keeps the ticket definition, staged set and edited description without submitting',
          Boolean(readabilityDraft)
            && readabilityDraft.ticket
            && readabilityDraft.ticket.projectKey === 'TEST'
            && readabilityDraft.ticket.values
            && readabilityDraft.ticket.values.priority === '3'
            && readabilityDraft.ticket.values.assignee
            && readabilityDraft.ticket.values.assignee.accountId === 'acc-josh'
            && readabilityDraft.staged.length === 1
            && readabilityDraft.descriptionEdited === true
            && readabilityDraft.descriptionText === 'Manual reviewed description for readability ticket.'
            && (servers.state.qaSubmitCalls || 0) === submitsBeforeWizard
            && Object.keys(servers.state.qaSubmitted || {}).every((key) => !key.startsWith('readability')),
          JSON.stringify({
            draft: readabilityDraft && {
              projectKey: readabilityDraft.ticket && readabilityDraft.ticket.projectKey,
              values: readabilityDraft.ticket && readabilityDraft.ticket.values,
              staged: (readabilityDraft.staged || []).length,
              edited: readabilityDraft.descriptionEdited,
              text: readabilityDraft.descriptionText,
            },
            submits: servers.state.qaSubmitCalls || 0,
          }),
        );
        record(
          'qa: project/type schema is cached once per session, not re-requested per tool',
          servers.state.qaMetaCalls.length === metaCallsBeforeReadability
            && servers.state.qaMetaCalls.some((call) => call.projectKey === 'TEST' && !call.issueTypeId)
            && servers.state.qaMetaCalls.some((call) => call.projectKey === 'TEST' && call.issueTypeId === '10001')
            && servers.state.qaMetaCalls.some((call) => call.projectKey === 'TEST' && call.issueTypeId === '10002'),
          JSON.stringify({
            before: metaCallsBeforeReadability,
            after: servers.state.qaMetaCalls.length,
            calls: servers.state.qaMetaCalls,
          }),
        );

        // Submit creates the ticket once, with the reviewed fields and edited
        // description; attachments upload after the ticket exists and a failed
        // upload warns with Retry rather than blocking submission.
        servers.state.qaAttachFailuresLeft = 1;
        const qaWizardSubmit = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const root = document.querySelector('[data-qa-row="readability"]');
          const submit = root.querySelector('[data-qa-submit-ticket="readability"]');
          if (!submit) return JSON.stringify({ ok: false, reason: 'no-submit' });
          submit.click();
          let submitted = false;
          for (let attempt = 0; attempt < 160; attempt += 1) {
            await wait(100);
            const lineEl = root.querySelector('[data-qa-submitted-line]');
            const link = document.querySelector('[data-qa-ticket="readability"]');
            if (lineEl && !lineEl.hidden && link && link.textContent) { submitted = true; break; }
          }
          const rowStyle = getComputedStyle(root);
          const wizardBadge = root.querySelector('[data-qa-wizard-badge="readability"]');
          const create = root.querySelector('[data-qa-create-ticket="readability"]');
          const link = document.querySelector('[data-qa-ticket="readability"]');
          const submitNow = root.querySelector('[data-qa-submit-ticket="readability"]');
          const submittedLine = root.querySelector('[data-qa-submitted-line]');

          let failedBeforeRetry = false;
          let retrySeen = 0;
          for (let attempt = 0; attempt < 160; attempt += 1) {
            await wait(100);
            const failed = root.querySelectorAll('[data-qa-attachment-status="failed"]');
            retrySeen = root.querySelectorAll('[data-qa-attachment-retry]').length;
            if (failed.length > 0 && retrySeen > 0) { failedBeforeRetry = true; break; }
            const statuses = Array.from(root.querySelectorAll('[data-qa-attachment-status]'))
              .map((node) => node.dataset.qaAttachmentStatus);
            if (statuses.length > 0 && statuses.every((s) => s === 'attached')) break;
          }
          for (let tries = 0; tries < 20; tries += 1) {
            const retries = Array.from(root.querySelectorAll('[data-qa-attachment-retry]'));
            if (retries.length === 0) break;
            retries[0].click();
            await wait(600);
          }
          let finalStatuses = [];
          for (let attempt = 0; attempt < 120; attempt += 1) {
            await wait(100);
            finalStatuses = Array.from(root.querySelectorAll('[data-qa-attachment-status]'))
              .map((node) => node.dataset.qaAttachmentStatus);
            if (finalStatuses.length > 0 && finalStatuses.every((s) => s === 'attached')) break;
          }

          const view = document.querySelector('[data-qa-view-ticket]');
          if (view) view.click();
          await wait(250);
          const overlay = document.querySelector('[data-qa-ticket-overlay]');
          let detailPresent = false;
          for (let attempt = 0; attempt < 80; attempt += 1) {
            await wait(50);
            if (overlay && overlay.querySelector('[data-qa-ticket-detail]')) { detailPresent = true; break; }
            if (overlay && overlay.querySelector('[data-qa-ticket-error]')) break;
          }
          const fact = (name) => {
            const el = overlay ? overlay.querySelector('[data-qa-ticket-fact="' + name + '"]') : null;
            return el ? el.textContent : '';
          };
          const backControl = overlay ? overlay.querySelector('[data-qa-ticket-close]') : null;
          const bodyEl = overlay ? overlay.querySelector('.jt-ticket-body') : null;
          const headEl = overlay ? overlay.querySelector('.jt-ticket-head') : null;
          const detail = {
            present: detailPresent,
            summary: overlay && overlay.querySelector('[data-qa-ticket-summary]') ? overlay.querySelector('[data-qa-ticket-summary]').textContent : '',
            assignee: fact('assignee'),
            priority: fact('priority'),
            description: overlay && overlay.querySelector('[data-qa-ticket-description]') ? overlay.querySelector('[data-qa-ticket-description]').textContent : '',
            backText: backControl ? backControl.textContent : '',
            backInHead: Boolean(headEl && backControl && headEl.contains(backControl) && bodyEl && (backControl.compareDocumentPosition(bodyEl) & Node.DOCUMENT_POSITION_FOLLOWING)),
            doneButtons: overlay ? overlay.querySelectorAll('[data-qa-ticket-done], .jt-ticket-done').length : 0,
            factorList: overlay ? Array.from(overlay.querySelectorAll('[data-qa-ticket-fact]')).map((node) => node.dataset.qaTicketFact) : [],
          };
          if (backControl) backControl.click();
          await wait(100);
          return JSON.stringify({
            ok: true,
            submitted,
            rowBackground: rowStyle.backgroundColor,
            badgeText: wizardBadge ? wizardBadge.textContent : '',
            badgeState: wizardBadge ? wizardBadge.dataset.qaWizardState : '',
            createLabel: create ? create.textContent : '',
            linkText: link ? link.textContent : '',
            linkHref: link ? link.getAttribute('href') : '',
            submitText: submitNow ? submitNow.textContent : '',
            submittedLine: submittedLine ? submittedLine.textContent : '',
            failedBeforeRetry,
            retrySeen,
            finalStatuses,
            attachmentCount: root.querySelectorAll('[data-qa-attachment]').length,
            detail,
            overlayClosed: overlay ? overlay.hidden : null,
          });
        })()`));
        const submittedReadability = servers.state.qaSubmitted && servers.state.qaSubmitted['readability|'];
        record(
          'qa: Send creates the ticket once with reviewed fields and clears the draft',
          qaWizardSubmit.ok === true
            && qaWizardSubmit.submitted === true
            && (servers.state.qaSubmitCalls || 0) === submitsBeforeWizard + 1
            && Boolean(submittedReadability)
            && submittedReadability.key === 'TEST-QA-READABILITY'
            && submittedReadability.ticket.summary === '[JiraTack] Readability reviewed'
            && submittedReadability.ticket.values.priority === '3'
            && submittedReadability.ticket.values.assignee.accountId === 'acc-josh'
            && submittedReadability.descriptionEdited === true
            && submittedReadability.descriptionText === 'Manual reviewed description for readability ticket.'
            && submittedReadability.staged.length === 1
            && !(servers.state.qaDrafts && servers.state.qaDrafts.readability)
            && servers.state.lastQaSubmit
            && servers.state.lastQaSubmit.ticket.values.priority === '3'
            && servers.state.lastQaSubmit.description.edited === true,
          JSON.stringify({
            submit: qaWizardSubmit.ok ? { submitted: qaWizardSubmit.submitted, submitText: qaWizardSubmit.submitText } : qaWizardSubmit,
            submitted: submittedReadability && {
              key: submittedReadability.key,
              summary: submittedReadability.ticket.summary,
              values: submittedReadability.ticket.values,
              staged: submittedReadability.staged.length,
              edited: submittedReadability.descriptionEdited,
              text: submittedReadability.descriptionText,
            },
            submitCalls: servers.state.qaSubmitCalls || 0,
            draftLeft: Boolean(servers.state.qaDrafts && servers.state.qaDrafts.readability),
          }),
        );
        record(
          'qa: submitting tints the tool row and shows its ticket key and Submitted badge',
          qaWizardSubmit.ok === true
            && qaWizardSubmit.rowBackground === 'rgb(227, 252, 239)'
            && qaWizardSubmit.badgeText === 'Submitted'
            && qaWizardSubmit.badgeState === 'submitted'
            && qaWizardSubmit.createLabel === 'Open ticket'
            && qaWizardSubmit.linkText === 'TEST-QA-READABILITY'
            && /\/browse\/TEST-QA-READABILITY$/.test(String(qaWizardSubmit.linkHref))
            && qaWizardSubmit.submitText === 'Update ticket',
          JSON.stringify({
            background: qaWizardSubmit.rowBackground,
            badge: qaWizardSubmit.badgeText,
            createLabel: qaWizardSubmit.createLabel,
            link: qaWizardSubmit.linkText,
            submitText: qaWizardSubmit.submitText,
          }),
        );
        record(
          'qa: attachments never block submission; a failed upload warns with Retry and attaches',
          qaWizardSubmit.ok === true
            && qaWizardSubmit.submitted === true
            && qaWizardSubmit.failedBeforeRetry === true
            && qaWizardSubmit.retrySeen > 0
            && qaWizardSubmit.finalStatuses.length >= 2
            && qaWizardSubmit.finalStatuses.every((status) => status === 'attached')
            && Array.isArray(servers.state.qaAttachCalls)
            && servers.state.qaAttachCalls.length >= 2
            && servers.state.qaAttachCalls.every((call) => call.ticketKey === 'TEST-QA-READABILITY'),
          JSON.stringify({
            failedBeforeRetry: qaWizardSubmit.failedBeforeRetry,
            retrySeen: qaWizardSubmit.retrySeen,
            finalStatuses: qaWizardSubmit.finalStatuses,
            calls: servers.state.qaAttachCalls,
          }),
        );
        record(
          'qa: View Ticket shows the submitted Jira ticket with Back at the top and no bottom Done',
          qaWizardSubmit.ok === true
            && qaWizardSubmit.detail.present === true
            && qaWizardSubmit.detail.summary === '[JiraTack] Readability reviewed'
            && qaWizardSubmit.detail.assignee === 'Josh Reviewer'
            && qaWizardSubmit.detail.priority === 'Medium'
            && /Manual reviewed description for readability ticket/.test(String(qaWizardSubmit.detail.description))
            && /Back/.test(String(qaWizardSubmit.detail.backText))
            && qaWizardSubmit.detail.backInHead === true
            && qaWizardSubmit.detail.doneButtons === 0
            && qaWizardSubmit.overlayClosed === true,
          JSON.stringify(qaWizardSubmit.detail),
        );

        // Reopening/editing a submitted ticket updates the same key instead of
        // filing a second ticket; the row badge stays visible in the list.
        const qaWizardUpdate = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const root = document.querySelector('[data-qa-row="readability"]');
          const summary = root.querySelector('[data-qa-wizard-summary="readability"]');
          const loadedSummary = summary ? summary.value : '';
          if (summary) {
            summary.value = '[JiraTack] Readability reviewed update';
            summary.dispatchEvent(new Event('input', { bubbles: true }));
          }
          await wait(150);
          const updateBtn = root.querySelector('[data-qa-submit-ticket="readability"]');
          const updateLabel = updateBtn ? updateBtn.textContent : '';
          if (updateBtn) updateBtn.click();
          let updated = false;
          for (let attempt = 0; attempt < 120; attempt += 1) {
            await wait(100);
            const lineEl = root.querySelector('[data-qa-submitted-line]');
            if (lineEl && /Updated/.test(lineEl.textContent)) { updated = true; break; }
          }
          const lineText = root.querySelector('[data-qa-submitted-line]')
            ? root.querySelector('[data-qa-submitted-line]').textContent : '';
          const allTools = document.querySelector('[data-qa-back]');
          if (allTools) allTools.click();
          await wait(150);
          const badge = root.querySelector('[data-qa-wizard-badge="readability"]');
          const create = root.querySelector('[data-qa-create-ticket="readability"]');
          const link = root.querySelector('[data-qa-ticket="readability"]');
          return JSON.stringify({
            ok: true,
            loadedSummary,
            updateLabel,
            updated,
            lineText,
            badgeText: badge ? badge.textContent : '',
            badgeHidden: badge ? badge.hidden : null,
            badgeState: badge ? badge.dataset.qaWizardState : '',
            createLabel: create ? create.textContent : '',
            linkText: link ? link.textContent : '',
          });
        })()`));
        record(
          'qa: reopening a submitted ticket loads its fields and Update keeps the same ticket key',
          qaWizardUpdate.ok === true
            && qaWizardUpdate.loadedSummary === '[JiraTack] Readability reviewed'
            && qaWizardUpdate.updateLabel === 'Update ticket'
            && qaWizardUpdate.updated === true
            && /Updated/.test(String(qaWizardUpdate.lineText))
            && (servers.state.qaSubmitCalls || 0) === submitsBeforeWizard + 2
            && servers.state.qaSubmitted['readability|']
            && servers.state.qaSubmitted['readability|'].key === 'TEST-QA-READABILITY'
            && servers.state.qaSubmitted['readability|'].ticket.summary === '[JiraTack] Readability reviewed update'
            && Object.values(servers.state.qaSubmitted || {})
              .filter((item) => item && item.tool === 'readability' && item.key === 'TEST-QA-READABILITY').length === 1
            && qaWizardUpdate.badgeText === 'Submitted'
            && qaWizardUpdate.badgeHidden === false
            && qaWizardUpdate.badgeState === 'submitted'
            && qaWizardUpdate.createLabel === 'Open ticket'
            && qaWizardUpdate.linkText === 'TEST-QA-READABILITY',
          JSON.stringify({
            update: qaWizardUpdate,
            submitCalls: servers.state.qaSubmitCalls || 0,
            record: servers.state.qaSubmitted['readability|'] && {
              key: servers.state.qaSubmitted['readability|'].key,
              summary: servers.state.qaSubmitted['readability|'].ticket.summary,
            },
          }),
        );

        // A scan with nothing to send is Reviewed, not Submitted: a simple
        // message, an optional review-ticket link, and a small badge with no
        // submitted tint.
        const qaCleanReviewed = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const root = document.querySelector('[data-qa-row="missing-assets"]');
          const create = root ? root.querySelector('[data-qa-create-ticket="missing-assets"]') : null;
          if (!create) return JSON.stringify({ ok: false, reason: 'no-missing-assets' });
          create.click();
          await wait(300);
          const msg = root.querySelector('[data-qa-reviewed-message="missing-assets"]');
          const textEl = root.querySelector('[data-qa-reviewed-text="missing-assets"]');
          const link = root.querySelector('[data-qa-review-empty="missing-assets"]');
          const messageVisible = Boolean(msg && !msg.hidden);
          const messageText = textEl ? textEl.textContent : '';
          const linkText = link ? link.textContent : '';
          const allTools = document.querySelector('[data-qa-back]');
          if (allTools) allTools.click();
          await wait(150);
          const badge = root.querySelector('[data-qa-wizard-badge="missing-assets"]');
          const rowStyle = getComputedStyle(root);
          return JSON.stringify({
            ok: true,
            messageVisible,
            messageText,
            linkText,
            badgeText: badge ? badge.textContent : '',
            badgeHidden: badge ? badge.hidden : null,
            backgroundColor: rowStyle.backgroundColor,
          });
        })()`));
        record(
          'qa: a clean scan is Reviewed with a simple message and optional review-ticket link, without tinting',
          qaCleanReviewed.ok === true
            && qaCleanReviewed.messageVisible === true
            && /^Reviewed for Missing assets \u2014 no findings/.test(String(qaCleanReviewed.messageText))
            && qaCleanReviewed.linkText === 'Create a review ticket'
            && qaCleanReviewed.badgeText === 'Reviewed'
            && qaCleanReviewed.badgeHidden === false
            && qaCleanReviewed.backgroundColor !== 'rgb(227, 252, 239)',
          JSON.stringify(qaCleanReviewed),
        );

        // Tool 4 (merged): running with no reference asks for one rather than
        // reporting an empty, clean result.
        const qaCopy = await page.evaluate(`(async () => {
          const button = document.querySelector('[data-qa-run="copy-diff"]');
          if (!button) return 'no-button';
          button.click();
          const started = Date.now();
          while (Date.now() - started < 3000) {
            const state = document.querySelector('[data-qa-state="copy-diff"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) return text;
            await new Promise((r) => window.setTimeout(r, 50));
          }
          return 'timeout';
        })()`);
        record(
          'qa: copy diff asks for a reference document',
          /reference/i.test(String(qaCopy)),
          String(qaCopy),
        );

        // Tool 4 (tranche 3): a comparison is an input, not a run. Two of them
        // merge into one result set, which is what puts them in one subtask.
        const qaDiff = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          function selectText(id) {
            const node = document.getElementById(id);
            if (!node) return false;
            const range = document.createRange();
            range.selectNodeContents(node);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            document.dispatchEvent(new Event('selectionchange'));
            return true;
          }
          const area = document.querySelector('[data-qa-input="copy-diff"] textarea');
          const add = document.querySelector('[data-qa-diff-add]');
          if (!area || !add) return JSON.stringify({ ok: false, reason: 'no-composer' });
          // The composer lives in the expanded area; a reviewer opens the row.
          const diffRow = document.querySelector('[data-qa-row="copy-diff"]');
          const diffDetails = document.querySelector('[data-qa-details="copy-diff"]');
          if (diffRow && diffDetails && diffDetails.hidden) diffRow.click();

          if (!selectText('copy')) return JSON.stringify({ ok: false, reason: 'no-copy' });
          await wait(350);
          const chip = document.querySelector('[data-qa-diff-target]');
          const chipText = chip ? chip.textContent : '';
          area.value = 'Original headline text for the text-edit check.';
          area.dispatchEvent(new Event('input', { bubbles: true }));
          add.click();
          await wait(100);

          if (!selectText('copy2')) return JSON.stringify({ ok: false, reason: 'no-copy2' });
          await wait(350);
          area.value = 'Secondary line for the diff check.';
          area.dispatchEvent(new Event('input', { bubbles: true }));
          add.click();
          await wait(100);

          const comparisons = document.querySelectorAll('[data-qa-diff-comparison]').length;
          const run = document.querySelector('[data-qa-run="copy-diff"]');
          if (!run) return JSON.stringify({ ok: false, reason: 'no-run' });
          run.click();
          const started = Date.now();
          let stateText = '';
          while (Date.now() - started < 15000) {
            const state = document.querySelector('[data-qa-state="copy-diff"]');
            stateText = state ? state.textContent : '';
            if (stateText && stateText !== 'Not run' && stateText.indexOf('Running') !== 0) break;
            await wait(100);
          }
          const rows = document.querySelectorAll('[data-qa-rows="copy-diff"] [data-qa-status]').length;
          const removed = document.querySelectorAll('[data-qa-rows="copy-diff"] [data-qa-seg="removed"]').length;
          const added = document.querySelectorAll('[data-qa-rows="copy-diff"] [data-qa-seg="added"]').length;
          window.getSelection().removeAllRanges();
          return JSON.stringify({
            ok: true,
            chip: chipText,
            comparisons,
            state: stateText,
            rows,
            removed,
            added,
          });
        })()`));
        record(
          'qa: diff check takes its target from the page selection',
          /Original headline/.test(String(qaDiff.chip)),
          JSON.stringify(qaDiff),
        );
        record(
          'qa: two diff comparisons merge into one result set',
          qaDiff.ok === true
            && qaDiff.comparisons === 2
            && qaDiff.rows >= 2
            && qaDiff.removed > 0
            && qaDiff.added > 0,
          JSON.stringify(qaDiff),
        );
        record(
          'qa: the diff summary counts differences across comparisons',
          /across 2 comparisons/.test(String(qaDiff.state)),
          String(qaDiff.state),
        );

        // A comparison with no selection runs against the whole page. This is
        // the merged tool's main mode, and it used to throw inside applyResult
        // (the comparison list assumed a target), which left the decision line
        // and the footer unrendered.
        const qaWholePage = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          window.getSelection().removeAllRanges();
          const area = document.querySelector('[data-qa-input="copy-diff"] textarea');
          area.value = 'Original headline text for the text-edit check.';
          area.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('[data-qa-diff-add]').click();
          await wait(100);
          const chip = document.querySelector('[data-qa-diff-target]');
          const chipText = chip ? chip.textContent : '';
          document.querySelector('[data-qa-run="copy-diff"]').click();
          const started = Date.now();
          while (Date.now() - started < 15000) {
            const state = document.querySelector('[data-qa-state="copy-diff"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) break;
            await wait(100);
          }
          const decisions = document.querySelector('[data-qa-decisions="copy-diff"]');
          return JSON.stringify({
            chip: chipText,
            decisions: decisions ? decisions.textContent : '',
            rows: document.querySelectorAll('[data-qa-rows="copy-diff"] [data-qa-status]').length,
          });
        })()`));
        record(
          'qa: a comparison with no selection runs against the whole page',
          /Whole page/.test(String(qaWholePage.chip))
            && qaWholePage.rows >= 1
            && String(qaWholePage.decisions).length > 0,
          JSON.stringify(qaWholePage),
        );

        // A finished run must actually be visible. The harness used to assert
        // DOM presence only, which let an inline display:none keep the whole
        // results area — rows, filters, decision line and on-page toggle —
        // permanently hidden.
        const qaDiffVisible = JSON.parse(await page.evaluate(`(() => {
          const box = (node) => {
            if (!node) return null;
            const rect = node.getBoundingClientRect();
            return { w: Math.round(rect.width), h: Math.round(rect.height) };
          };
          const details = document.querySelector('[data-qa-details="copy-diff"]');
          return JSON.stringify({
            detailsDisplay: details ? getComputedStyle(details).display : null,
            toggle: box(document.querySelector('[data-qa-preview="copy-diff"]')),
            textarea: box(document.querySelector('[data-qa-input="copy-diff"] textarea')),
          });
        })()`));
        record(
          'qa: a finished run shows its results and the on-page toggle',
          qaDiffVisible.detailsDisplay !== 'none'
            && Boolean(qaDiffVisible.toggle)
            && qaDiffVisible.toggle.w > 0
            && qaDiffVisible.toggle.h > 0
            && Boolean(qaDiffVisible.textarea)
            && qaDiffVisible.textarea.h >= 100,
          JSON.stringify(qaDiffVisible),
        );

        // The on-page view follows the review cursor: one difference at a time.
        const qaDiffPreview = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const toggle = document.querySelector('[data-qa-preview="copy-diff"]');
          if (!toggle) return JSON.stringify({ ok: false, reason: 'no-toggle' });
          toggle.click();
          await wait(300);
          const holder = document.querySelector('.jiratack-text-preview, .jiratack-text-preview-layer');
          const panel = document.getElementById('jiratack-qa-panel');
          return JSON.stringify({
            ok: true,
            visible: Boolean(holder),
            panelDisplay: panel ? getComputedStyle(panel).display : null,
          });
        })()`));
        record(
          'qa: the diff toggle previews the current difference on the page',
          qaDiffPreview.ok === true && qaDiffPreview.visible === true,
          JSON.stringify(qaDiffPreview),
        );
        record(
          'qa: turning a preview on collapses the panel and leaves it running',
          qaDiffPreview.panelDisplay === 'none' && qaDiffPreview.visible === true,
          JSON.stringify(qaDiffPreview),
        );

        // Leaving a difference as is must clear it from the page: the reviewer
        // has just said the page is correct. Other previews stay.
        const qaStetPreview = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const before = document.querySelectorAll('.jiratack-text-preview').length;
          const stet = document.querySelector('[data-qa-rows="copy-diff"] [data-qa-stet]');
          if (!stet) return JSON.stringify({ ok: false, reason: 'no-stet' });
          stet.click();
          await wait(350);
          const after = document.querySelectorAll('.jiratack-text-preview').length;
          return JSON.stringify({ ok: true, before, after });
        })()`));
        record(
          'qa: leaving a difference as is removes its preview from the page',
          qaStetPreview.ok === true
            && qaStetPreview.before > 0
            && qaStetPreview.after === qaStetPreview.before - 1,
          JSON.stringify(qaStetPreview),
        );

        // A decision creates a second list ("Left as is"), so the chips are
        // no longer a tautology and must come back.
        const qaDecisionChips = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const filters = document.querySelector('[data-qa-filters="copy-diff"]');
          const chips = () => Array.from(document.querySelectorAll('[data-qa-filters="copy-diff"] .jt-chip'));
          const rows = () => Array.from(document.querySelectorAll('[data-qa-rows="copy-diff"] [data-qa-status]'));
          const before = rows().length;
          const shown = {
            hidden: filters ? filters.hidden : null,
            chips: chips().map((chip) => chip.textContent),
            active: chips().filter((chip) => chip.classList.contains('jt-chip--active')).length,
          };
          const stetChip = chips().find((chip) => chip.dataset.qaFilter === 'copy-diff:stet');
          if (stetChip) stetChip.click();
          await wait(150);
          const narrowed = rows().map((row) => row.dataset.qaDecision);
          const allChip = chips().find((chip) => chip.dataset.qaFilter === 'copy-diff:all');
          if (allChip) allChip.click();
          await wait(150);
          return JSON.stringify({
            ...shown,
            narrowed,
            narrowedCount: narrowed.length,
            restored: rows().length,
            before,
          });
        })()`));
        record(
          'qa: a decision brings the filter chips back, and they narrow',
          qaDecisionChips.hidden === false
            && qaDecisionChips.chips.length >= 2
            && qaDecisionChips.active === 1
            && qaDecisionChips.narrowedCount > 0
            && qaDecisionChips.narrowedCount < qaDecisionChips.before
            && qaDecisionChips.narrowed.every((decision) => decision === 'stet')
            && qaDecisionChips.restored === qaDecisionChips.before,
          JSON.stringify(qaDecisionChips),
        );

        // The ticket gets the two sentences it needs, not just the changed words.
        // Copy diff has one work item per comparison label, so each comparison
        // gets its own ticket and its findings carry actual/expected/segments.
        const qaDiffRaise = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const rows = () => Array.from(document.querySelectorAll('[data-qa-rows="copy-diff"] [data-qa-key]'));
          const initial = rows().map((row) => row.querySelector('[data-qa-toggle]')).filter(Boolean);
          if (initial.length === 0) return JSON.stringify({ ok: false, reason: 'no-toggle' });
          let clicked = 0;
          for (let index = 0; index < Math.min(initial.length, 8); index += 1) {
            const toggle = (rows()[index] || {}).querySelector
              ? rows()[index].querySelector('[data-qa-toggle]')
              : null;
            if (!toggle || /Remove from ticket/.test(toggle.textContent)) continue;
            toggle.click();
            clicked += 1;
            await wait(80);
            for (let attempt = 0; attempt < 80; attempt += 1) {
              const live = (rows()[index] || {}).querySelector
                ? rows()[index].querySelector('[data-qa-toggle]')
                : null;
              if (live && /Remove from ticket/.test(live.textContent)) break;
              await wait(100);
            }
          }
          await wait(900);
          const line = document.querySelector('[data-qa-decisions="copy-diff"]');
          return JSON.stringify({
            ok: true,
            clicked,
            line: line ? line.textContent : '',
          });
        })()`));
        const diffDraft = servers.state.qaDrafts && servers.state.qaDrafts['copy-diff'];
        const diffStaged = diffDraft && Array.isArray(diffDraft.staged) ? diffDraft.staged : [];
        const diffFinding = diffStaged
          .map((item) => item && item.finding)
          .find((finding) => finding && finding.evidence
            && finding.evidence.actual
            && finding.evidence.expected
            && Array.isArray(finding.evidence.segments));
        record(
          'qa: a diff finding carries the actual and expected sentences and keeps its comparison label',
          qaDiffRaise.ok === true
            && qaDiffRaise.clicked >= 1
            && diffStaged.length >= 1
            && new Set(diffStaged.map((item) => item.label).filter(Boolean)).size >= 2
            && Boolean(diffFinding)
            && /staged for this ticket/.test(String(qaDiffRaise.line)),
          JSON.stringify({
            diff: qaDiffRaise,
            staged: diffStaged.map((item) => ({
              label: item.label,
              key: item.finding && item.finding.key,
            })),
            hasEvidence: Boolean(diffFinding),
          }),
        );

        // Labels: the reviewer should not need a glossary for Raise / Keep / Stet.
        const qaLabels = JSON.parse(await page.evaluate(`(() => {
          const keep = document.querySelector('[data-qa-rows="copy-diff"] [data-qa-toggle]');
          const stet = document.querySelector('[data-qa-rows="copy-diff"] [data-qa-stet]');
          const foot = document.querySelector('[data-qa-view-ticket]');
          const single = document.querySelector('[data-qa-rows="copy-diff"] [data-qa-raise]');
          const oldGroup = document.querySelector('[data-qa-raise-group]');
          // The panel can be collapsed by a preview, so the switch may be in
          // the sidebar view at this point.
          const switcher = document.querySelector('#jiratack-qa-panel [data-qa-switch]')
            || document.querySelector('#jiratack-sidebar [data-qa-switch]');
          const rect = switcher ? switcher.getBoundingClientRect() : null;
          return JSON.stringify({
            keep: keep ? keep.textContent : null,
            stet: stet ? stet.textContent : null,
            foot: foot ? foot.textContent : null,
            single: single ? single.textContent : null,
            oldGroup: Boolean(oldGroup),
            switcher: switcher ? switcher.textContent : null,
            switchLeft: rect ? Math.round(rect.left) : null,
            switchTop: rect ? Math.round(rect.top) : null,
            viewport: window.innerWidth,
          });
        })()`));
        record(
          'qa: decisions read as Add to ticket and Leave as is',
          /^(Add to ticket|Remove from ticket)$/.test(String(qaLabels.keep))
            && qaLabels.stet === 'Leave as is'
            && !qaLabels.single,
          JSON.stringify(qaLabels),
        );
        record(
          'qa: View Ticket is the single static ticket control',
          qaLabels.foot === 'View Ticket'
            && !qaLabels.single
            && qaLabels.oldGroup === false,
          JSON.stringify(qaLabels),
        );
        const switchInHeader = /QA tools/.test(String(qaLabels.switcher))
          && /Tickets/.test(String(qaLabels.switcher));
        record(
          'qa: the QA/Tickets switch sits in the dock header',
          switchInHeader,
          JSON.stringify(qaLabels),
        );

        // Several changes in one paragraph must all render. A one-at-a-time
        // preview showed only the first, which reads as if the rest were fine.
        const qaMultiPreview = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          function selectText(id) {
            const node = document.getElementById(id);
            if (!node) return false;
            const range = document.createRange();
            range.selectNodeContents(node);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            document.dispatchEvent(new Event('selectionchange'));
            return true;
          }
          if (!selectText('copy3')) return JSON.stringify({ ok: false, reason: 'no-copy3' });
          await wait(350);
          const area = document.querySelector('[data-qa-input="copy-diff"] textarea');
          area.value = 'First line omega. Second line delta. Third line sigma.';
          area.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('[data-qa-diff-add]').click();
          await wait(100);
          document.querySelector('[data-qa-run="copy-diff"]').click();
          const started = Date.now();
          while (Date.now() - started < 15000) {
            const state = document.querySelector('[data-qa-state="copy-diff"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) break;
            await wait(100);
          }
          const toggle = document.querySelector('[data-qa-preview="copy-diff"]');
          if (toggle && toggle.getAttribute('aria-pressed') !== 'true') toggle.click();
          await wait(400);
          const paragraph = document.getElementById('copy3');
          const note = document.querySelector('[data-qa-preview-note="copy-diff"]');
          return JSON.stringify({
            ok: true,
            holders: paragraph ? paragraph.querySelectorAll('.jiratack-text-preview').length : 0,
            rows: document.querySelectorAll('[data-qa-rows="copy-diff"] [data-qa-status]').length,
            note: note ? note.textContent : '',
          });
        })()`));
        record(
          'qa: a paragraph with several changes shows all of them on the page',
          qaMultiPreview.ok === true
            && qaMultiPreview.holders === 3
            // The count must be changes rendered, not text nodes rebuilt: one
            // node holding three changes used to report "2 of 3 missing".
            && !/could not be shown/i.test(String(qaMultiPreview.note)),
          JSON.stringify(qaMultiPreview),
        );

        // The matching paragraph sits past the first sixty blocks. A block cap
        // made the tool compare the reference against whatever was near the top
        // of the page instead.
        const qaDeep = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          window.getSelection().removeAllRanges();
          const area = document.querySelector('[data-qa-input="copy-diff"] textarea');
          area.value = 'Deep paragraph about transdisciplinary accelerator mechanisms and shared resources programmes.';
          area.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('[data-qa-diff-add]').click();
          await wait(100);
          document.querySelector('[data-qa-run="copy-diff"]').click();
          const started = Date.now();
          while (Date.now() - started < 15000) {
            const state = document.querySelector('[data-qa-state="copy-diff"]');
            const text = state ? state.textContent : '';
            if (text && text !== 'Not run' && text.indexOf('Running') !== 0) break;
            await wait(100);
          }
          const toggle = document.querySelector('[data-qa-preview="copy-diff"]');
          if (toggle && toggle.getAttribute('aria-pressed') !== 'true') toggle.click();
          await wait(400);
          const target = document.getElementById('deep-target');
          return JSON.stringify({
            ok: true,
            holders: target ? target.querySelectorAll('.jiratack-text-preview').length : 0,
            state: (document.querySelector('[data-qa-state="copy-diff"]') || {}).textContent,
          });
        })()`));
        record(
          'qa: a paragraph near the bottom of a long page is found',
          qaDeep.ok === true && qaDeep.holders >= 1,
          JSON.stringify(qaDeep),
        );

        // Ticket creation is not a per-row or per-rule control: the only
        // ticket entry point is the static View Ticket button.
        const qaRaise = JSON.parse(await page.evaluate(`(() => {
          const buttons = Array.from(document.querySelectorAll('[data-qa-raise]'));
          return JSON.stringify({
            raiseButtons: buttons.length,
            tools: Array.from(new Set(buttons.map((b) => b.dataset.qaRaise))),
            oldBar: Boolean(document.querySelector('[data-qa-raise-bar], [data-qa-raise-group], [data-qa-raise-submit]')),
          });
        })()`));
        record(
          'qa: findings carry no per-row or footer Create ticket affordance',
          qaRaise.raiseButtons === 0 && qaRaise.oldBar === false,
          JSON.stringify(qaRaise),
        );
        // A navigation used to take the workspace with it. The dock's open
        // state and the last result for a URL are kept by the worker, keyed by
        // tab, so a page reload is a restore.
        const qaRestore = JSON.parse(await (async () => {
          // Leave the workspace open on a spelling result, as a reviewer would
          // before following a link.
          const restoreConfig = { ...pageConfig, canvasId: 'universal', canvasName: 'Fixture canvas' };
          // Ensure the QA dock is open so jiratack-qa-docked is on <html> and
          // <body> when the overlay tears down. The cleanup selector used to
          // match and remove both roots, leaving a blank page (D122).
          await page.evaluate(`(() => {
            const panel = document.getElementById('jiratack-qa-panel');
            if (!panel || getComputedStyle(panel).display === 'none') {
              const sw = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
              if (sw) sw.click();
            }
            return true;
          })()`);
          await sleep(250);
          const dockedBeforeClose = await page.evaluate(`(
            document.documentElement.classList.contains('jiratack-qa-docked')
            && document.body.classList.contains('jiratack-qa-docked')
          )`);
          // Closing the overlay now revokes the probe capability (RB-5), so a
          // re-init has to be authorised again by the worker, as startOverlay
          // does: the harness mirrors that setup here.
          await page.evaluate(`(() => {
            if (typeof window.__jiratackActiveCanvas === 'string') window.__jiratackClose();
            return true;
          })()`);
          // Let the worker process the close before re-authorising; otherwise
          // its token clear lands after this setup.
          await sleep(250);
          const closeSafety = JSON.parse(await page.evaluate(`JSON.stringify({
            root: Boolean(document.documentElement),
            body: Boolean(document.body),
            overlay: Boolean(document.getElementById('jiratack-overlay')),
            dockedOnRoot: document.documentElement.classList.contains('jiratack-qa-docked'),
            dockedOnBody: document.body.classList.contains('jiratack-qa-docked'),
            pageText: (document.body.textContent || '').includes('Strict CSP fixture'),
          })`));
          record(
            'qa: closing the overlay with the dock open leaves the page document intact',
            dockedBeforeClose === true
              && closeSafety.root === true
              && closeSafety.body === true
              && closeSafety.overlay === false
              && closeSafety.dockedOnRoot === false
              && closeSafety.dockedOnBody === false
              && closeSafety.pageText === true,
            JSON.stringify({ dockedBeforeClose, closeSafety }),
          );
          const restoreProbe = `harness-probe-${tabId}-${Date.now()}`;
          await ext.evaluate(`new Promise((resolve) => {
            chrome.storage.session.set({ 'probeToken:${tabId}': ${JSON.stringify(restoreProbe)} }, function () {
              chrome.scripting.executeScript({
                target: { tabId: ${tabId} },
                func: function (token) { window.__jiratackProbeToken = token; },
                args: [${JSON.stringify(restoreProbe)}],
              }, function () { void chrome.runtime.lastError; resolve('done'); });
            });
          })`);
          const prepared = JSON.parse(await page.evaluate(`(async () => {
            const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
            // Launcher mode, then SELECT a canvas. That choice is runtime
            // state, not part of the enrolled config; the resume must keep it.
            await wait(150);
            window.__jiratackInit(${JSON.stringify(restoreConfig)});
            for (let attempt = 0; attempt < 60; attempt += 1) {
              if (!document.querySelector('#jiratack-sidebar .jiratack-loading')) break;
              await wait(100);
            }
            await wait(600);
            const button = Array.from(document.querySelectorAll('.jiratack-canvas-button'))
              .find((node) => /Fixture canvas/.test(node.textContent));
            if (!button) return JSON.stringify({ ok: false, reason: 'no-canvas-button' });
            button.click();
            await wait(900);
            const open = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
            if (open) open.click();
            await wait(250);
            const run = document.querySelector('[data-qa-run="spelling"]');
            if (!run) return JSON.stringify({ ok: false, reason: 'no-run' });
            run.click();
            for (let attempt = 0; attempt < 200; attempt += 1) {
              const state = document.querySelector('[data-qa-state="spelling"]');
              const kind = state ? state.dataset.qaKind : '';
              if (kind === 'done' || kind === 'failed') return JSON.stringify({ ok: true });
              await wait(100);
            }
            return JSON.stringify({ ok: false, reason: 'timeout' });
          })()`));
          if (!prepared.ok) return JSON.stringify({ ok: false, reason: prepared.reason });

          const waitForOverlay = async () => {
            for (let attempt = 0; attempt < 50; attempt += 1) {
              const there = await page.evaluate(`Boolean(document.querySelector('#jiratack-sidebar'))`);
              if (there) return true;
              await sleep(100);
            }
            return false;
          };
          const dock = async () => JSON.parse(await page.evaluate(`(() => {
            const panel = document.querySelector('#jiratack-qa-panel');
            const state = document.querySelector('[data-qa-state="spelling"]');
            const badge = document.querySelector('[data-qa-badge="spelling"]');
            const details = document.querySelector('[data-qa-details="spelling"]');
            const rowsEl = document.querySelector('[data-qa-rows="spelling"]');
            const bar = document.querySelector('[data-qa-workspace]');
            return JSON.stringify({
              present: Boolean(panel),
              open: Boolean(panel) && getComputedStyle(panel).display !== 'none',
              spelling: state ? state.textContent : '',
              meta: (document.querySelector('[data-qa-meta="spelling"]') || {}).textContent || '',
              // A restore lands on the tool list, not inside the last workspace
              // (D84): the count badge is visible and the results are closed
              // until the tool is chosen.
              listMode: bar ? (bar.hidden === true && getComputedStyle(bar).display === 'none') : null,
              detailsHidden: details ? details.hidden === true : null,
              badge: badge ? badge.textContent : '',
              badgeVisible: badge ? badge.hidden === false : false,
              // Rendered, not merely un-hidden: rows inside a closed details
              // block still carry their own hidden flag.
              rowsRendered: rowsEl ? rowsEl.getClientRects().length > 0 : null,
              // The canvas the overlay came back on: the page's, not the
              // extension's enrolment default.
              header: (document.querySelector('#jiratack-sidebar') || {}).textContent || '',
            });
          })()`));
          await page.send('Page.navigate', { url: `${servers.pagesUrl}/text` });
          await waitFor(async () => (await page.evaluate('document.readyState')) === 'complete');
          if (!(await waitForOverlay())) return JSON.stringify({ ok: false, reason: 'not-reinjected' });
          await sleep(400);
          const other = await dock();
          await page.send('Page.navigate', { url: `${servers.pagesUrl}/strict` });
          await waitFor(async () => (await page.evaluate('document.readyState')) === 'complete');
          if (!(await waitForOverlay())) return JSON.stringify({ ok: false, reason: 'not-reinjected-2' });
          await sleep(400);
          const back = await dock();
          return JSON.stringify({ ok: true, other, back });
        })());
        record(
          'qa: the dock and its result survive a navigation',
          qaRestore.ok === true
            // Another page: the workspace is open, the previous page's rows
            // are not shown as if they belonged here.
            && qaRestore.other.open === true
            && !/misspellings/.test(String(qaRestore.other.spelling))
            // Still the canvas it was opened with, and still a launcher: a
            // canvas-only resume lost Switch Canvas on the next navigation.
            && /Switch Canvas/.test(String(qaRestore.other.header))
            && /Fixture canvas/.test(String(qaRestore.other.header))
            // Back on the page it came from: the result is there again.
            && qaRestore.back.open === true
            && /misspellings/.test(String(qaRestore.back.spelling))
            && /\/strict/.test(String(qaRestore.back.meta)),
          JSON.stringify(qaRestore),
        );
        record(
          'qa: a restored result lands on the tool list, not an open workspace',
          qaRestore.ok === true
            && qaRestore.back.listMode === true
            && qaRestore.back.detailsHidden === true
            && qaRestore.back.rowsRendered === false
            && /^(\d+ findings?|Clean|Failed)$/.test(String(qaRestore.back.badge))
            && qaRestore.back.badgeVisible === true,
          JSON.stringify(qaRestore.back || qaRestore),
        );

        // A third-party chat bubble is `position: fixed`. Our push-mode shift
        // used to measure its own shifted rect and oscillate remove/re-apply,
        // which is the flashing; fit mode then hid it for good because a
        // transformed body is the containing block for fixed elements.
        const qaWidget = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          let resizes = 0;
          const onResize = () => { resizes += 1; };
          const el = document.createElement('div');
          el.id = 'me-chat-widget';
          el.style.cssText = 'position:fixed;right:20px;bottom:20px;width:60px;height:60px;z-index:999999;';
          el.textContent = 'ME';
          document.body.appendChild(el);
          // The Fit toggle lives in the ticket sidebar, so the dock must be
          // closed to reach it — and the panel width is the sidebar's, not
          // the dock's.
          const dockTickets = document.querySelector('#jiratack-qa-panel [data-qa-switch-view="tickets"]');
          if (dockTickets) {
            dockTickets.click();
            await wait(600);
          }
          // The fixed-shift pass only runs in push mode; make sure we are in
          // it before studying the widget.
          let first = document.querySelector('.jiratack-layout-switch');
          if (first && first.getAttribute('aria-checked') === 'true') {
            first.click();
            await wait(700);
          }
          window.addEventListener('resize', onResize);
          // Force the same full scan a resize or a late-loaded widget causes.
          window.dispatchEvent(new Event('resize'));
          // The site's own script animates a class on a timer.
          const timer = window.setInterval(() => el.classList.toggle('pulse'), 400);
          await wait(1300); // let the rescan settle (it has a one-second max wait)
          const samples = [];
          for (let i = 0; i < 8; i += 1) {
            samples.push(el.classList.contains('jiratack-fixed-shift'));
            await wait(200);
          }
          const before = resizes;
          // Fit mode is the user's case: with transform:scale() the widget
          // moved to the bottom of the document; with zoom it stays pinned
          // and the compensated shift still clears the sidebar.
          let toggle = document.querySelector('.jiratack-layout-switch');
          if (toggle) toggle.click();
          // The shifter's rescan is bounded by a one-second max wait under the
          // widget's own mutations; wait past it before reading the state.
          await wait(1600);
          const fit = {
            zoom: document.body.style.zoom,
            transform: document.body.style.transform,
            shifted: el.classList.contains('jiratack-fixed-shift'),
            onScreen: (() => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight
                && rect.left >= 0 && rect.right <= window.innerWidth;
            })(),
            rect: (() => {
              const rect = el.getBoundingClientRect();
              return [Math.round(rect.left), Math.round(rect.top), Math.round(rect.right), Math.round(rect.bottom)];
            })(),
          };
          toggle = document.querySelector('.jiratack-layout-switch');
          if (toggle) toggle.click();
          // Back to push. The shifter is reinstalled by the layout change and
          // runs its first scan within a second; wait for that before sampling.
          await wait(1500);
          const nudges = resizes - before;
          const finalSamples = [];
          for (let i = 0; i < 4; i += 1) {
            finalSamples.push(el.classList.contains('jiratack-fixed-shift'));
            await wait(200);
          }
          window.clearInterval(timer);
          // Chat tools nest fixed layers (container + bubble). Shifting both
          // compounds to -640px and pushes the widget off-screen entirely.
          const outer = document.createElement('div');
          outer.id = 'me-chat-outer';
          outer.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
          const inner = document.createElement('button');
          inner.id = 'me-chat-bubble';
          inner.style.cssText = 'position:fixed;right:20px;bottom:20px;width:60px;height:60px;';
          outer.appendChild(inner);
          document.body.appendChild(outer);
          window.dispatchEvent(new Event('resize'));
          await wait(800);
          const nested = {
            outer: outer.classList.contains('jiratack-fixed-shift'),
            inner: inner.classList.contains('jiratack-fixed-shift'),
            visible: (() => {
              const rect = inner.getBoundingClientRect();
              return rect.left >= 0 && rect.right <= window.innerWidth;
            })(),
          };
          outer.remove();
          // The site's menu drawer lives inside a full-viewport fixed layer.
          // That layer spans the viewport, so it must never be shifted; only
          // a right-anchored widget is shifted, or the left drawer slides
          // off-screen when the sidebar opens or the layout rescans.
          const menuLayer = document.createElement('div');
          menuLayer.id = 'me-menu-layer';
          menuLayer.style.cssText = 'position:fixed;inset:0;z-index:999998;pointer-events:none;';
          const menuDrawer = document.createElement('div');
          menuDrawer.id = 'me-menu-drawer';
          menuDrawer.style.cssText = 'position:absolute;left:0;top:0;bottom:0;width:40%;background:#fff;';
          menuLayer.appendChild(menuDrawer);
          document.body.appendChild(menuLayer);
          window.dispatchEvent(new Event('resize'));
          await wait(900);
          const menu = {
            layerShifted: menuLayer.classList.contains('jiratack-fixed-shift'),
            drawerShifted: menuDrawer.classList.contains('jiratack-fixed-shift'),
            drawerLeft: Math.round(menuDrawer.getBoundingClientRect().left),
            layerWidth: Math.round(menuLayer.getBoundingClientRect().width),
            viewport: document.documentElement.clientWidth || window.innerWidth,
          };
          menuLayer.remove();
          // A full-width fixed bar (cookie banner / fixed header) is not
          // viewport-covering in height: it must still shift left so its
          // right-side Accept/Cookie buttons clear the sidebar.
          const cookieBar = document.createElement('div');
          cookieBar.id = 'me-cookie-bar';
          cookieBar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;height:56px;background:#fff;z-index:999997;';
          document.body.appendChild(cookieBar);
          window.dispatchEvent(new Event('resize'));
          await wait(900);
          const sidebarLeft = document.getElementById('jiratack-sidebar')
            ? Math.round(document.getElementById('jiratack-sidebar').getBoundingClientRect().left)
            : null;
          const barRect = cookieBar.getBoundingClientRect();
          const cookieBarState = {
            shifted: cookieBar.classList.contains('jiratack-fixed-shift'),
            left: Math.round(barRect.left),
            right: Math.round(barRect.right),
            sidebarLeft,
          };
          cookieBar.remove();
          window.removeEventListener('resize', onResize);
          const onScreen = (() => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth;
          })();
          // The jump that broke the site's chat iframe: no element may be
          // unshifted by a layout change or its resize nudges.
          const jumps = (window.__jiratackLog || [])
            .filter((line) => line.indexOf('fixed-shift -') >= 0);
          el.remove();
          return JSON.stringify({
            samples,
            fit,
            finalSamples,
            nudges,
            onScreen,
            jumps: jumps.length,
            nested,
            menu,
            cookieBar: cookieBarState,
          });
        })()`));
        record(
          'qa: a fixed site widget stays put and fit toggles nudge it',
          qaWidget.samples.length === 8
            // The initial samples can be empty while a background tab is
            // hidden; the meaningful check is the settled shift after a
            // layout toggle (which reinstalls the scan), where the old code
            // oscillated between '' and '-320px'.
            && qaWidget.samples[0] === true
            && qaWidget.samples.every((value) => value === qaWidget.samples[0])
            // Fit page: zoom (not transform), the widget stays pinned and
            // shifted, and is still inside the viewport.
            && qaWidget.fit.zoom !== ''
            && qaWidget.fit.transform === ''
            && qaWidget.fit.shifted === true
            && qaWidget.fit.onScreen === true
            && qaWidget.finalSamples[0] === true
            && qaWidget.finalSamples.every((value) => value === qaWidget.finalSamples[0])
            // A full-viewport fixed wrapper is page chrome and stays put;
            // the right-anchored widget nested inside it still shifts.
            && qaWidget.nested.outer === false
            && qaWidget.nested.inner === true
            && qaWidget.nested.visible === true
            && qaWidget.menu.layerShifted === false
            && qaWidget.menu.drawerShifted === false
            && Math.abs(qaWidget.menu.drawerLeft) <= 1
            && qaWidget.menu.layerWidth >= qaWidget.menu.viewport - 1
            // A full-width fixed bar still shifts clear of the sidebar.
            && qaWidget.cookieBar.shifted === true
            && qaWidget.cookieBar.sidebarLeft !== null
            && Math.abs(qaWidget.cookieBar.right - qaWidget.cookieBar.sidebarLeft) <= 2
            && qaWidget.cookieBar.left < 0
            && qaWidget.jumps === 0
            && qaWidget.nudges >= 2,
          JSON.stringify(qaWidget),
        );

        // Language follows the page: a Spanish page is checked with the Spanish
        // dictionary, and accented letters are words rather than invisible.
        await page.send('Page.navigate', { url: `${servers.pagesUrl}/es` });
        await waitFor(async () => (await page.evaluate('document.readyState')) === 'complete');
        // The harness injects explicitly for each fixture; a navigation needs it
        // again, otherwise the new document has no SDK. Unless the extension's
        // carry-over already reopened the overlay: calling init again is a
        // documented toggle and would close it.
        let carried = false;
        for (let attempt = 0; attempt < 30 && !carried; attempt += 1) {
          carried = await page.evaluate(`Boolean(document.querySelector('#jiratack-sidebar'))`);
          if (!carried) await sleep(100);
        }
        if (!carried) {
          await ext.evaluate(`chrome.scripting.executeScript({
            target: { tabId: ${tabId} },
            files: ['bridge.js'],
          })`);
          await ext.evaluate(`chrome.scripting.executeScript({
            target: { tabId: ${tabId} },
            world: 'MAIN',
            files: ['sdk.js'],
          })`);
          await ext.evaluate(`chrome.scripting.executeScript({
            target: { tabId: ${tabId} },
            world: 'MAIN',
            func: function (cfg) {
              if (typeof window.__jiratackInit !== 'function') return 'no-sdk';
              window.__jiratackInit(cfg);
              return 'called';
            },
            args: [${JSON.stringify(pageConfig)}],
          })`);
        }
        const qaEs = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          let switchButton = null;
          for (let attempt = 0; attempt < 200 && !switchButton; attempt += 1) {
            switchButton = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
            if (!switchButton) await wait(100);
          }
          if (!switchButton) return JSON.stringify({ ok: false, reason: 'no-qa-switch' });
          const canvasButton = Array.from(document.querySelectorAll('.jiratack-canvas-button'))
            .find((node) => /Fixture canvas/.test(node.textContent));
          if (canvasButton) {
            canvasButton.click();
            await wait(1500);
          }
          const openSwitch = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
          if (openSwitch) openSwitch.click();
          await wait(200);
          const run = document.querySelector('[data-qa-run="spelling"]');
          if (!run) return JSON.stringify({ ok: false, reason: 'no-run' });
          run.click();
          for (let attempt = 0; attempt < 300; attempt += 1) {
            const state = document.querySelector('[data-qa-state="spelling"]');
            const kind = state ? state.dataset.qaKind : '';
            if (kind === 'done' || kind === 'failed') {
              const rows = document.querySelector('[data-qa-rows="spelling"]');
              const label = document.querySelector('[data-qa-language]');
              return JSON.stringify({
                ok: true,
                state: state.textContent,
                kind,
                language: label ? label.textContent : '',
                languageCount: document.querySelectorAll('[data-qa-language]').length,
                text: rows ? rows.textContent : '',
              });
            }
            await wait(100);
          }
          return JSON.stringify({ ok: false, reason: 'timeout' });
        })()`));
        record(
          'qa: a Spanish page is checked in Spanish, accents included',
          qaEs.ok === true
            && /Language: Spanish/.test(String(qaEs.language))
            // Re-renders must not stack a chip per render.
            && qaEs.languageCount === 1
            && /"informacion"/i.test(String(qaEs.text))
            // The sentence contains "España"; only the flagged message matters.
            && !/"Espa/.test(String(qaEs.text)),
          JSON.stringify(qaEs),
        );

        // Navigating away drops the SDK; re-inject it the same way the harness
        // does for every fixture, then run one spelling pass and report.
        const spellingOn = async (path) => {
          servers.state.pins = [];
          await page.send('Page.navigate', { url: `${servers.pagesUrl}${path}` });
          await waitFor(async () => (await page.evaluate('document.readyState')) === 'complete');
          let carried = false;
          for (let attempt = 0; attempt < 30 && !carried; attempt += 1) {
            carried = await page.evaluate(`Boolean(document.querySelector('#jiratack-sidebar'))`);
            if (!carried) await sleep(100);
          }
          if (carried) {
            // The extension reopened the overlay itself; init would toggle it.
          }
          if (!carried) await ext.evaluate(`chrome.scripting.executeScript({
            target: { tabId: ${tabId} },
            files: ['bridge.js'],
          })`);
          if (!carried) await ext.evaluate(`chrome.scripting.executeScript({
            target: { tabId: ${tabId} },
            world: 'MAIN',
            files: ['sdk.js'],
          })`);
          if (!carried) await ext.evaluate(`chrome.scripting.executeScript({
            target: { tabId: ${tabId} },
            world: 'MAIN',
            func: function (cfg) {
              if (typeof window.__jiratackInit !== 'function') return 'no-sdk';
              window.__jiratackInit(cfg);
              return 'called';
            },
            args: [${JSON.stringify(pageConfig)}],
          })`);
          const startedMs = Date.now();
          const outcome = JSON.parse(await page.evaluate(`(async () => {
            const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
            let switchButton = null;
            for (let attempt = 0; attempt < 200 && !switchButton; attempt += 1) {
              switchButton = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
              if (!switchButton) await wait(100);
            }
            if (!switchButton) return JSON.stringify({ ok: false, reason: 'no-qa-switch' });
            switchButton.click();
            await wait(300);
            // A real page's lazy-image fallback: with scripting on, the
            // noscript content is raw text, so its srcset used to reach the
            // checker as prose. The visible URL is the second leak. Built with
            // DOM calls, not innerHTML, because some fixtures enforce Trusted
            // Types.
            if (${path === '/long'} && !document.getElementById('markup-fallbacks')) {
              const block = document.createElement('p');
              block.id = 'markup-fallbacks';
              const fallback = document.createElement('noscript');
              fallback.textContent = '<picture><source srcset="/static/d1bc2e4b.jpg 1x, /static/bde-kamara-2x.jpg 2x"></picture>';
              block.appendChild(fallback);
              block.appendChild(document.createTextNode(
                'See https://example.com/static/bde-kamara.html for the generic and/or specific advice,'
                + ' or write to Einsteinmed.edu and CHAM.org.',
              ));
              document.body.appendChild(block);

              // The real shape: the link text and the headline are separate
              // boxes with no text node between them, so textContent produced
              // "Read moreMontefiore".
              const card = document.createElement('a');
              card.id = 'boundary-card';
              card.href = '#';
              card.appendChild(document.createTextNode('Read more'));
              const headline = document.createElement('span');
              headline.style.display = 'block';
              // Lower case on purpose: a capitalised word mid-sentence is
              // treated as a name and skipped, which would hide the block
              // instead of testing the boundary.
              headline.textContent = 'Montefiore Einstein Orthopedic Surgery physcians';
              card.appendChild(headline);
              document.body.appendChild(card);

              // Staff cards: a name at the start of its block whose only
              // follower is a two-letter credential the tokeniser ignores.
              const names = document.createElement('p');
              names.id = 'names-card';
              names.textContent = 'Lisa Y. Follett, DO and Hertzberg, MD attended the clinic.';
              document.body.appendChild(names);

              // The control: a real typo at the start of a sentence is still a
              // typo, so the name rule must not swallow it.
              const typo = document.createElement('p');
              typo.id = 'typo-control';
              typo.textContent = 'Teh cat sat quietly on the mat.';
              document.body.appendChild(typo);
            }
            const run = document.querySelector('[data-qa-run="spelling"]');
            if (!run) return JSON.stringify({ ok: false, reason: 'no-run' });
            run.click();
            for (let attempt = 0; attempt < 400; attempt += 1) {
              const state = document.querySelector('[data-qa-state="spelling"]');
              const kind = state ? state.dataset.qaKind : '';
              if (kind === 'done' || kind === 'failed') {
                const rows = document.querySelector('[data-qa-rows="spelling"]');
                const label = document.querySelector('[data-qa-language]');
                const meta = document.querySelector('[data-qa-meta="spelling"]');
                return JSON.stringify({
                  ok: true,
                  // The badge is a count (D84); the sentence is the state text.
                  state: state.textContent,
                  detail: (document.querySelector('[data-qa-detail-body="spelling"]') || {}).textContent || '',
                  badge: (document.querySelector('[data-qa-badge="spelling"]') || {}).textContent || '',
                  kind,
                  language: label ? label.textContent : '',
                  download: (document.querySelector('[data-qa-download-language]') || {}).textContent || '',
                  downloads: document.querySelectorAll('[data-qa-download-language]').length,
                  text: rows ? rows.textContent : '',
                  // The row's own record of what ran: dictionary, coverage,
                  // share unrecognised. Nothing else in the UI survives a run.
                  meta: meta ? meta.textContent : '',
                  marks: document.querySelectorAll('.jiratack-qa-mark').length,
                  note: (document.querySelector('[data-qa-note="spelling"]') || { textContent: '', hidden: true }).hidden
                    ? ''
                    : (document.querySelector('[data-qa-note="spelling"]') || {}).textContent || '',
                });
              }
              await wait(100);
            }
            return JSON.stringify({ ok: false, reason: 'timeout' });
          })()`));
          return { ...outcome, ms: Date.now() - startedMs };
        };

        // The whole page, not the first 60 blocks: the only typo is past block
        // 60, so a short scan reports nothing and this fails.
        const qaLong = await spellingOn('/long');
        record(
          'qa: a typo past the first sixty blocks is still found',
          qaLong.ok === true
            && qaLong.kind === 'done'
            && /"sentense"/.test(String(qaLong.text))
            // Headline links (a news page's teasers) are prose too when they
            // are long and outside navigation.
            && /"wrod"/.test(String(qaLong.text))
            // The summary says how much was read, so "clean" cannot hide a
            // partial scan.
            && /· 6[0-9]{2} blocks/.test(`${qaLong.state} \u00b7 ${qaLong.detail}`)
            // A long page must not take a minute: the cost that made it do so
            // was per-block measurement and an uncached suggestion pass.
            && qaLong.ms < 20000,
          JSON.stringify(qaLong),
        );

        // Hierarchy (D86): one headline, one meta line, the rest behind
        // Details. The number is what the reviewer came for; coverage is
        // provenance and does not compete with it.
        const qaHierarchy = JSON.parse(await page.evaluate(`(() => {
          const state = document.querySelector('[data-qa-state="spelling"]');
          const detail = document.querySelector('[data-qa-detail-body="spelling"]');
          const toggle = document.querySelector('[data-qa-detail-toggle="spelling"]');
          const meta = document.querySelector('[data-qa-meta="spelling"]');
          const rows = document.querySelector('[data-qa-rows="spelling"]');
          const workspace = document.querySelector('[data-qa-row="spelling"]');
          const list = workspace ? workspace.closest('.jt-tool-list') : null;
          return JSON.stringify({
            headline: state ? state.textContent : '',
            headlineSize: state ? parseFloat(getComputedStyle(state).fontSize) : 0,
            detail: detail ? detail.textContent : '',
            detailHidden: detail ? detail.hidden : null,
            toggleHidden: toggle ? toggle.hidden : null,
            meta: meta ? meta.textContent : '',
            metaInBar: Boolean(meta && meta.closest('[data-qa-workspace]')),
            runInScan: Boolean(document.querySelector('[data-qa-row="spelling"] [data-qa-accordion-body="scan"] [data-qa-run="spelling"]')),
            rowsHeight: rows ? Math.round(rows.getBoundingClientRect().height) : 0,
            maxHeight: rows ? getComputedStyle(rows).maxHeight : '',
            workspaceHeight: workspace ? Math.round(workspace.getBoundingClientRect().height) : 0,
            listHeight: list ? Math.round(list.getBoundingClientRect().height) : 0,
            workspaceOverflow: workspace ? getComputedStyle(workspace).overflowY : '',
            workspaceScrollable: workspace ? workspace.scrollHeight > workspace.clientHeight : false,
          });
        })()`));
        record(
          'qa: the workspace leads with a headline and hides the statistics',
          /^\d+ misspellings?$/.test(String(qaHierarchy.headline))
            && qaHierarchy.headlineSize >= 19
            && !/blocks|words/.test(String(qaHierarchy.headline))
            && /blocks/.test(String(qaHierarchy.detail))
            && qaHierarchy.detailHidden === true
            && qaHierarchy.toggleHidden === false
            && /^\d{2}:\d{2} on /.test(String(qaHierarchy.meta))
            && qaHierarchy.metaInBar === true
            && qaHierarchy.runInScan === true
            && !/blocks|words/.test(String(qaHierarchy.meta)),
          JSON.stringify(qaHierarchy),
        );

        // The workspace row itself takes the leftover height and scrolls as
        // one column (headline scrolls away, rule headers stick).
        record(
          'qa: the workspace column fills the panel height and scrolls as one block',
          qaHierarchy.rowsHeight > 0
            && qaHierarchy.maxHeight === 'none'
            && qaHierarchy.workspaceOverflow === 'auto'
            && qaHierarchy.workspaceHeight > 0
            && Math.abs(qaHierarchy.workspaceHeight - qaHierarchy.listHeight) <= 1
            && qaHierarchy.workspaceScrollable === true,
          JSON.stringify({
            rowsHeight: qaHierarchy.rowsHeight,
            workspaceHeight: qaHierarchy.workspaceHeight,
            listHeight: qaHierarchy.listHeight,
            workspaceOverflow: qaHierarchy.workspaceOverflow,
            workspaceScrollable: qaHierarchy.workspaceScrollable,
          }),
        );

        const qaDetailsToggle = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const toggle = document.querySelector('[data-qa-detail-toggle="spelling"]');
          const detail = document.querySelector('[data-qa-detail-body="spelling"]');
          if (!toggle || !detail) return JSON.stringify({ ok: false });
          toggle.click();
          await wait(80);
          const open = { hidden: detail.hidden, expanded: toggle.getAttribute('aria-expanded') };
          toggle.click();
          await wait(80);
          return JSON.stringify({ ok: true, open, closed: { hidden: detail.hidden } });
        })()`));
        record(
          'qa: Details reveals the run statistics and folds them again',
          qaDetailsToggle.ok === true
            && qaDetailsToggle.open.hidden === false
            && qaDetailsToggle.open.expanded === 'true'
            && qaDetailsToggle.closed.hidden === true,
          JSON.stringify(qaDetailsToggle),
        );

        // Row actions (D86): the primary action is always visible; the rest
        // appear on hover or focus so 24 findings are not 48 grey buttons.
        const qaRowActions = JSON.parse(await page.evaluate(`(() => {
          const row = document.querySelector('[data-qa-rows="spelling"] [data-qa-key]');
          const primary = row ? row.querySelector('[data-qa-toggle]') : null;
          const ghost = row ? row.querySelector('[data-qa-more]') : null;
          const before = ghost ? getComputedStyle(ghost).opacity : null;
          if (ghost) ghost.focus();
          const focused = ghost ? getComputedStyle(ghost).opacity : null;
          return JSON.stringify({
            primary: primary ? getComputedStyle(primary).opacity : null,
            before,
            focused,
          });
        })()`));
        record(
          'qa: row actions reveal on focus and the primary action always shows',
          qaRowActions.primary === '1' && qaRowActions.before === '0' && qaRowActions.focused === '1',
          JSON.stringify(qaRowActions),
        );

        // Attributes and addresses are not prose: `srcset`, the path segments
        // and the domain parts were reported as misspellings on a real page.
        const qaMarkup = JSON.parse(await page.evaluate(`(() => {
          const block = document.getElementById('markup-fallbacks');
          const rows = document.querySelector('[data-qa-rows="spelling"]');
          const card = document.getElementById('boundary-card');
          return JSON.stringify({
            rawHasMarkup: /srcset/.test(String(block ? block.textContent : '')),
            rows: rows ? rows.textContent : '',
            cardText: card ? card.textContent : '',
            cardInner: card ? card.innerText : '',
            cardRects: card ? card.getClientRects().length : null,
          });
        })()`));
        record(
          'qa: markup and addresses are not spell-checked',
          qaMarkup.rawHasMarkup === true
            && !/srcset|d1bc2e4b|bde|kamara/.test(String(qaMarkup.rows))
            // A bare domain is an address too: `edu` and `org` are not words.
            && !/["“]edu|["“]org|Einsteinmed/.test(String(qaMarkup.rows))
            && /recieve/.test(String(qaMarkup.rows)),
          JSON.stringify({ rawHasMarkup: qaMarkup.rawHasMarkup, rows: String(qaMarkup.rows).slice(0, 160) }),
        );

        // A name followed by a short credential is a name, not a typo. The
        // tokeniser needs three letters, so "DO" and "MD" are invisible to the
        // name-phrase test.
        record(
          'qa: a name followed by a short credential is not a typo',
          !/Follett|Hertzberg/.test(String(qaMarkup.rows))
            && /"Teh"/i.test(String(qaMarkup.rows)),
          JSON.stringify({
            names: String(qaMarkup.rows).match(/Follett|Hertzberg/g),
            typo: String(qaMarkup.rows).match(/"Teh"/i),
          }),
        );

        // Two boxes on separate lines are two words: a missing text node
        // between "Read more" and the headline must not weld them together.
        record(
          'qa: a line break between boxes separates words',
          /Read more Montefiore/.test(String(qaMarkup.rows))
            && /physcians/.test(String(qaMarkup.rows))
            && !/moreMontefiore/.test(String(qaMarkup.rows)),
          JSON.stringify({
            found: String(qaMarkup.rows).match(/Read more[^\u201d]{0,40}/),
            cardText: qaMarkup.cardText,
            cardInner: qaMarkup.cardInner,
            cardRects: qaMarkup.cardRects,
            checked: /physcians/.test(String(qaMarkup.rows)),
            sample: String(qaMarkup.rows).slice(0, 300),
          }),
        );

        // en-GB is a shipped variant, not a fallback: its own dictionary and
        // the shared supplement mean British spellings and modern words are
        // not flagged, while a real typo still is.
        const qaGb = await spellingOn('/en-gb');
        record(
          'qa: a British page is checked with the UK dictionary',
          qaGb.ok === true
            && qaGb.kind === 'done'
            && /Language: English \(UK\)/.test(String(qaGb.language))
            && /"recieve"/.test(String(qaGb.text))
            // The sentence is the context; a finding is the quoted word.
            && !/"(orthopaedic|prioritise|paediatric|transformative)"/i.test(String(qaGb.text)),
          JSON.stringify(qaGb),
        );

        // One label that flips (D82): after a completed run the same button
        // reads Rerun, so a second pass is one click away.
        const rerunLabel = await page.evaluate(`(() => {
          const run = document.querySelector('[data-qa-run="spelling"]');
          return run ? run.textContent : null;
        })()`);
        record(
          'qa: the scan button reads Rerun scan after a completed pass',
          rerunLabel === 'Rerun scan',
          String(rerunLabel),
        );

        // The index is a list, not a report (D84): back out of the workspace
        // and the row shows a count badge, not the run's sentence.
        const indexCalm = JSON.parse(await page.evaluate(`(async () => {
          const panel = document.getElementById('jiratack-qa-panel');
          const back = panel.querySelector('[data-qa-back]');
          if (back) back.click();
          await new Promise((r) => window.setTimeout(r, 100));
          const badge = panel.querySelector('[data-qa-badge="spelling"]');
          const sentence = panel.querySelector('[data-qa-state="spelling"]');
          const meta = panel.querySelector('[data-qa-meta="spelling"]');
          return JSON.stringify({
            badge: badge ? badge.textContent : null,
            badgeVisible: badge ? badge.hidden === false : false,
            sentenceHidden: sentence ? sentence.hidden === true : null,
            metaHidden: meta ? meta.hidden === true : null,
          });
        })()`));
        record(
          'qa: the index shows a count badge, not the run summary',
          /^(\d+ findings?|Clean|Failed)$/.test(String(indexCalm.badge))
            && indexCalm.badgeVisible === true
            && indexCalm.sentenceHidden === true
            && indexCalm.metaHidden === true,
          JSON.stringify(indexCalm),
        );

        // More findings than the preview's old hidden 300 cap: every one is
        // still marked, which is what "the last highlight was #300" meant.
        const qaMany = await spellingOn('/many');
        record(
          'qa: more than 300 findings are all marked and numbered',
          qaMany.ok === true
            && qaMany.kind === 'done'
            && qaMany.marks >= 320
            && /32[0-9] misspellings/.test(String(qaMany.state))
            && !/could not be marked/.test(String(qaMany.note)),
          JSON.stringify(qaMany),
        );

        // A word split by inline markup is one word on screen.
        const qaSplit = await spellingOn('/split');
        record(
          'qa: a word split across inline elements is marked',
          qaSplit.ok === true
            && qaSplit.kind === 'done'
            && /"recieve"/.test(String(qaSplit.text))
            && qaSplit.marks >= 1
            && !/could not be marked/.test(String(qaSplit.note)),
          JSON.stringify(qaSplit),
        );

        // Dictionary cache: the first fetch misses the background store, the
        // second identical fetch is served locally without touching Forge.
        const dictRoundTrip = async (kind, action, id, version) => page.evaluate(`(async () => {
          const requestId = 'dict-' + String(Date.now()) + '-' + String(Math.floor(Math.random() * 1e9));
          const done = new Promise((resolve) => {
            const onMessage = (event) => {
              const data = event && event.data;
              if (!data || data.source !== 'jiratack' || data.type !== 'dict-result') return;
              if (data.requestId !== requestId) return;
              window.removeEventListener('message', onMessage);
              window.clearTimeout(timer);
              resolve(JSON.stringify({ ok: data.ok === true, cached: data.cached === true, words: (data.data && data.data.words) || null, dic: (data.data && data.data.dic) || null, version: (data.data && data.data.version) ?? null }));
            };
            window.addEventListener('message', onMessage);
            const timer = window.setTimeout(() => {
              window.removeEventListener('message', onMessage);
              resolve(JSON.stringify({ ok: false, timeout: true }));
            }, 10000);
          });
          window.postMessage({
            source: 'jiratack',
            type: 'dict-request',
            requestId,
            kind: ${JSON.stringify(kind)},
            apiUrl: ${JSON.stringify(servers.apiUrl)},
            payload: { action: ${JSON.stringify(action)}, payload: ${JSON.stringify({ op: kind === 'wordpack' ? 'words' : 'get', id })} },
            id: ${JSON.stringify(id)},
            version: ${JSON.stringify(version)},
            headers: { 'Content-Type': 'application/json' },
          }, '*');
          return done;
        })()`);
        const packMiss = JSON.parse(await dictRoundTrip('wordpack', 'qaWordPacks', 'medical', '__cold__'));
        const packHit = JSON.parse(await dictRoundTrip('wordpack', 'qaWordPacks', 'medical', packMiss.version));
        record(
          'qa: the background caches word packs by version too',
          packMiss.ok === true && packMiss.cached === false && Array.isArray(packMiss.words)
            && packHit.ok === true && packHit.cached === true,
          JSON.stringify({ miss: packMiss.cached, hit: packHit.cached }),
        );

        // A dictionary that does not match the page is said out loud after the
        // first batch, instead of flagging every word on the page.
        const qaMismatch = await spellingOn('/mismatch');
        record(
          'qa: a page whose language does not match the dictionary is refused',
          qaMismatch.ok === true
            && qaMismatch.kind === 'failed'
            && /does not look like it is written in English/.test(String(qaMismatch.state))
            && /Dictionaries/.test(String(qaMismatch.state)),
          JSON.stringify(qaMismatch),
        );

        // Fail loud: a page in a language with no pack must say so rather than
        // be checked with the English words.
        const qaDe = await spellingOn('/de');
        record(
          'qa: a language with no dictionary says so and offers a page download',
          qaDe.ok === true
            && qaDe.kind === 'failed'
            && /No German dictionary yet/.test(String(qaDe.state))
            && /Download German dictionary/.test(String(qaDe.download))
            && qaDe.downloads === 1
            && /no dictionary/.test(String(qaDe.language)),
          JSON.stringify(qaDe),
        );

        // --- Launcher: selecting a canvas opens its default page ------------
        const launched = await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const dockTickets = document.querySelector('#jiratack-qa-panel [data-qa-switch-view="tickets"]');
          if (dockTickets) {
            dockTickets.click();
            await wait(250);
          }
          const switchButton = document.querySelector('.jiratack-switch-canvas');
          if (switchButton) {
            switchButton.click();
            await wait(300);
          }
          const find = () => Array.from(document.querySelectorAll('.jiratack-canvas-row'))
            .find((el) => (el.dataset.key || '').toLowerCase() === 'test-2') || null;
          let row = find();
          if (!row) {
            const zeta = Array.from(document.querySelectorAll('.jiratack-canvas-folder'))
              .find((header) => /Zeta/.test(header.textContent || ''));
            if (zeta) zeta.click();
            await wait(120);
            row = find();
          }
          if (!row) return JSON.stringify({ ok: false, reason: 'no second canvas row' });
          row.click();
          return JSON.stringify({ ok: true, path: location.pathname });
        })()`);
        const navigated = await waitFor(() => page.evaluate(`(() => {
          const params = new URLSearchParams(location.search);
          const state = {
            path: location.pathname,
            overlay: !!document.getElementById('jiratack-overlay'),
            canvas: window.__jiratackActiveCanvas || null,
            deepParam: params.has('jiratack_canvas'),
          };
          return state.path === '/plain' && state.overlay && state.canvas === 'TEST-2'
            ? JSON.stringify(state)
            : null;
        })()`), { timeout: 25000, interval: 250 });
        const navState = navigated ? JSON.parse(navigated) : null;
        record(
          'launcher: selecting a canvas opens its default page',
          JSON.parse(launched).ok === true
            && navState !== null
            && navState.canvas === 'TEST-2'
            && navState.deepParam === false,
          JSON.stringify({ launched: JSON.parse(launched), navigated: navState }),
        );
        // page.close() only drops the CDP socket. This tab now sits on
        // /plain, so without closing it the next fixture's URL lookup can
        // find this tab instead of the one it just created.
        await browser.send('Target.closeTarget', { targetId: pageTarget.id });
      }

      if (fixture.canvasId !== 'universal') {
        // The toolbar button enrolls itself from this view (D39): it must carry
        // the real token and endpoints, and nothing more.
        const exposed = await page.evaluate(`JSON.stringify(window.__jiratackConfig || null)`);
        const parsed = JSON.parse(exposed || 'null');
        record(
          `${fixture.path}: config exposed for extension enrollment`,
          Boolean(parsed)
            && parsed.token === config.token
            && parsed.apiUrl === config.apiUrl
            && Object.keys(parsed).length === 6,
          `${exposed ? Object.keys(parsed).join(',') : 'missing'}`,
        );
      }

      if (fixture.canvasId !== 'universal') {
        const parsedBar = await waitFor(async () => {
          const raw = await page.evaluate(`JSON.stringify({
            present: !!document.getElementById('jiratack-viewport-bar'),
            buttons: document.querySelectorAll('#jiratack-viewport-bar button').length,
            filter: /All/.test(document.getElementById('jiratack-sidebar') ? document.getElementById('jiratack-sidebar').textContent : '')
          })`);
          const probe = JSON.parse(raw);
          return probe.present && probe.filter ? probe : null;
        }, { timeout: 8000, interval: 200 }) || { present: false, buttons: 0, filter: false };

        // four presets + Go (custom width) + Fit
        record(`${fixture.path}: viewport presets render`, parsedBar.present && parsedBar.buttons === 6, JSON.stringify(parsedBar));

        // The presets are only useful if a click reaches the extension. Drive
        // the real chain: bar button → bridge (isolated) → background.
        if (fixture.path === '/plain') {
          const barHit = JSON.parse(await page.evaluate(`(() => {
            const button = Array.from(document.querySelectorAll('#jiratack-viewport-bar button'))
              .find((b) => b.textContent === '1024');
            if (!button) return JSON.stringify(null);
            const r = button.getBoundingClientRect();
            const x = Math.round(r.left + r.width / 2);
            const y = Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(x, y);
            return JSON.stringify({ x, y, own: hit === button || button.contains(hit) });
          })()`));
          record('viewport presets: the buttons are hit-testable', Boolean(barHit) && barHit.own === true, JSON.stringify(barHit));

          const swTargets = await targets(chrome.port);
          const swTarget = (swTargets || []).find(
            (t) => t.type === 'service_worker' && String(t.url || '').indexOf('background.js') >= 0,
          );
          let sw = null;
          if (swTarget) {
            sw = await connect(swTarget.webSocketDebuggerUrl);
            await sw.evaluate(`(() => {
              self.__jtResizes = [];
              if (!self.__jtResizeSpy) {
                self.__jtResizeSpy = true;
                chrome.runtime.onMessage.addListener(function (message) {
                  if (message && message.type === 'jiratack-resize') {
                    self.__jtResizes.push(message);
                  }
                });
              }
            })()`);
          }
          if (barHit && sw) {
            await page.send('Input.dispatchMouseEvent', {
              type: 'mousePressed', x: barHit.x, y: barHit.y, button: 'left', clickCount: 1,
            });
            await page.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: barHit.x, y: barHit.y, button: 'left', clickCount: 1,
            });
            const seen = await waitFor(async () => {
              const raw = await sw.evaluate('JSON.stringify(self.__jtResizes || [])');
              const calls = JSON.parse(raw);
              return calls.length > 0 ? calls : null;
            }, { timeout: 5000, interval: 100 });
            record(
              'viewport presets: a click reaches the background with the page width',
              Array.isArray(seen) && seen[0].width === 1024 && seen[0].sidebarWidth === 320,
              JSON.stringify(seen),
            );
            sw.close();
          } else {
            record('viewport presets: a click reaches the background with the page width', false, 'no service worker target');
          }

          // Measured constraint, kept as a guard (D75): `zoom` scales what is
          // painted but does NOT change the layout viewport, so media queries
          // keep evaluating against the real window width. Any future attempt
          // to emulate page widths without the debugger protocol will hit
          // this, and this assertion says so instead of leaving it to be
          // rediscovered.
          const zoomProbe = await page.evaluate(`(async () => {
            const html = document.documentElement;
            const body = document.body;
            const savedHtml = html.style.zoom;
            const savedBody = body ? body.style.zoom : '';
            const before = window.matchMedia('(min-width: 1400px)').matches;
            html.style.setProperty('zoom', '0.5', 'important');
            if (body) body.style.setProperty('zoom', '0.5', 'important');
            await new Promise((r) => window.setTimeout(r, 120));
            const after = window.matchMedia('(min-width: 1400px)').matches;
            html.style.removeProperty('zoom');
            if (savedHtml) html.style.zoom = savedHtml;
            if (body) {
              body.style.removeProperty('zoom');
              if (savedBody) body.style.zoom = savedBody;
            }
            return JSON.stringify({ before, after, inner: window.innerWidth });
          })()`);
          const zoomResult = JSON.parse(zoomProbe);
          record(
            'width emulation is impossible with zoom: media queries ignore it',
            zoomResult.after === zoomResult.before,
            zoomProbe,
          );
        }
        record(`${fixture.path}: sidebar filters render`, parsedBar.filter === true, String(parsedBar.filter));

      }

      if (fixture.canvasId !== 'universal') {
        const pins = await waitFor(async () => {
          const count = await page.evaluate("document.querySelectorAll('.jiratack-pin').length");
          return count > 0 ? count : null;
        });
        record(`${fixture.path}: pins render from API data`, pins === 1, String(pins));

        // Hovering a pin names its ticket (D76): the readout exists, says the
        // key, and cannot intercept a click meant for the pin.
        const pinLabel = JSON.parse(await page.evaluate(`(async () => {
          const pin = document.querySelector('.jiratack-pin');
          if (!pin) return JSON.stringify({ ok: false, reason: 'no pin' });
          // The readout deliberately hides for a pin outside the viewport, so
          // bring it on screen first.
          pin.scrollIntoView({ block: 'center' });
          await new Promise((r) => window.setTimeout(r, 150));
          pin.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          await new Promise((r) => window.setTimeout(r, 80));
          const label = document.querySelector('.jiratack-pin-label');
          if (!label) return JSON.stringify({ ok: false, reason: 'no label' });
          const style = getComputedStyle(label);
          return JSON.stringify({
            ok: true,
            key: pin.dataset.key,
            text: label.textContent,
            visible: style.display !== 'none' && style.visibility !== 'hidden',
            pointerEvents: style.pointerEvents,
          });
        })()`));
        record(
          'pins: hovering a pin shows its ticket number',
          pinLabel.ok && pinLabel.visible === true && pinLabel.text === pinLabel.key,
          JSON.stringify(pinLabel),
        );
        record(
          'pins: the hover readout never intercepts clicks',
          pinLabel.ok && pinLabel.pointerEvents === 'none',
          String(pinLabel.pointerEvents),
        );

        // Selection on the card is blue while hover linkage stays red (D76).
        const selectedCard = JSON.parse(await page.evaluate(`(async () => {
          const card = document.querySelector('.jiratack-ticket-card');
          if (!card) return JSON.stringify({ ok: false, reason: 'no card' });
          card.click();
          // The card animates its border; read the settled colour, not a
          // blend caught mid-transition.
          await new Promise((r) => window.setTimeout(r, 400));
          const style = getComputedStyle(card);
          const current = document.querySelector('.jiratack-ticket-card.jiratack-ticket-selected');
          return JSON.stringify({
            ok: true,
            border: style.borderTopColor,
            selected: Boolean(current),
          });
        })()`));
        record(
          'cards: the selected card is blue, not red',
          selectedCard.ok && selectedCard.selected === true
            && selectedCard.border === 'rgb(0, 82, 204)',
          JSON.stringify(selectedCard),
        );

      }

      if (fixture.path === '/plain') {
        // Both QA gates closed by the browser preference, not the install (D77):
        // the dock is absent, so the sidebar must say why and offer the fix.
        await ext.evaluate('chrome.storage.local.set({ jiratackQaTools: false })');
        await page.send('Page.reload');
        const hintReady = await waitFor(() => page.evaluate(`(() => {
          const hint = document.querySelector('.jiratack-qa-hint');
          if (!hint) return null;
          return JSON.stringify({
            text: hint.textContent,
            title: hint.title,
            disabled: hint.disabled === true,
          });
        })()`), { timeout: 15000, interval: 200 });
        const hint = hintReady ? JSON.parse(hintReady) : null;
        record(
          'qa: a closed browser gate explains itself in the sidebar',
          Boolean(hint) && /open settings/i.test(hint.text || '')
            && /extension options/i.test(hint.title || ''),
          JSON.stringify(hint),
        );
        record(
          'qa: the hint is actionable, not a dead explanation',
          Boolean(hint) && hint.disabled === false,
          JSON.stringify(hint && { disabled: hint.disabled }),
        );
        await ext.evaluate('chrome.storage.local.set({ jiratackQaTools: true })');
      }

      if (fixture.path === '/fallback') {
        await page.evaluate("document.querySelector('.jiratack-pinmode-toggle').click()");
        const point = JSON.parse(await page.evaluate(`(() => {
          const rect = document.getElementById('target').getBoundingClientRect();
          return JSON.stringify({ x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) });
        })()`));
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
        const popover = await waitFor(() => page.evaluate("!!document.querySelector('.jiratack-capture-popover[data-kind=\"pin\"]')"), { timeout: 10000 });
        record('capture fallback: pin composer opens after failed tab capture is armed', popover === true, String(popover));
        await page.evaluate(`(() => {
          window.__jtFallbackErrors = [];
          const original = console.error;
          console.error = function (...args) {
            window.__jtFallbackErrors.push(args.map(String).join(' ').slice(0, 300));
            return original.apply(console, args);
          };
          window.addEventListener('unhandledrejection', (event) => {
            window.__jtFallbackErrors.push('unhandled: ' + String(event.reason && event.reason.message || event.reason).slice(0, 300));
          });
          const summary = document.querySelector('.jiratack-capture-popover[data-kind="pin"] input');
          if (summary) {
            summary.value = 'Fallback capture';
            summary.dispatchEvent(new Event('input', { bubbles: true }));
          }
          document.querySelector('.jiratack-capture-popover[data-kind="pin"] .jiratack-button-primary').click();
        })()`);
        const forcedNull = await waitFor(
          () => page.evaluate('window.__jtCaptureStubNulls === 1'),
          { timeout: 5000 },
        );
        record('capture fallback: tab capture request is forced to null', forcedNull === true, String(forcedNull));
        const fallbackShot = await waitFor(
          () => page.evaluate("!!document.querySelector('.jiratack-screenshot-preview')"),
          { timeout: 20000 },
        );
        const fallbackDiag = JSON.parse(await page.evaluate(`(() => JSON.stringify({
          form: !!document.querySelector('.jiratack-new-ticket-form .jiratack-form'),
          warning: Array.from(document.querySelectorAll('.jiratack-form-warning')).map((el) => el.textContent),
          popover: !!document.querySelector('.jiratack-capture-popover'),
          pending: !!document.querySelector('.jiratack-pin-pending'),
          errors: window.__jtFallbackErrors || [],
          log: (window.__jiratackLog || []).slice(-8),
        }))()`));
        record('capture fallback: html2canvas supplies the screenshot', fallbackShot === true, fallbackShot === true ? String(fallbackShot) : JSON.stringify(fallbackDiag));
      }

      if (fixture.path === '/plain') {
        // event-driven refresh: a pin created elsewhere appears on focus or
        // when the tab becomes visible — no reload, no timer (revised data
        // flow doc §3)
        servers.state.pins = [
          ...servers.state.pins,
          {
            key: 'TEST-2',
            summary: 'Added while open',
            url: pageUrl,
            selector: '#target',
            pinPosition: '70.0,60.0',
            status: { name: 'To Do', category: 'new' },
          },
        ];
        const fetchesBefore = servers.state.calls.filter((c) => c === 'getPinsForCanvasAndUrl').length;
        await page.evaluate("window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange'));");
        const refreshed = await waitFor(async () => {
          const count = await page.evaluate("document.querySelectorAll('.jiratack-pin').length");
          return count >= 2 ? count : null;
        }, { timeout: 10000, interval: 250 });
        const fetchesAfterFocus = servers.state.calls.filter((c) => c === 'getPinsForCanvasAndUrl').length;
        record('focus refresh picks up a new pin without reload', refreshed === 2 && fetchesAfterFocus > fetchesBefore, `${refreshed} pins, ${fetchesAfterFocus - fetchesBefore} refresh fetch(es)`);

        // BroadcastChannel: a write in another tab forces a refresh even
        // inside the coalesce window. Swap the second pin server-side, announce
        // it on the channel, and assert the page shows the new key.
        servers.state.pins = servers.state.pins.filter((pin) => pin.key !== 'TEST-2');
        servers.state.pins = [
          ...servers.state.pins,
          {
            key: 'TEST-3',
            summary: 'Added from another tab',
            url: pageUrl,
            selector: '#target',
            pinPosition: '70.0,60.0',
            status: { name: 'To Do', category: 'new' },
          },
        ];
        await page.evaluate(`(async () => {
          const channel = new window.BroadcastChannel('jiratack-pins-v1');
          channel.postMessage({ type: 'pins-changed', canvasId: window.__jiratackActiveCanvas, url: window.location.href, at: Date.now() });
          channel.close();
        })();`);
        const viaChannel = await waitFor(async () => {
          const keys = await page.evaluate("JSON.stringify([...document.querySelectorAll('.jiratack-pin')].map((e) => e.dataset.key))");
          const parsed = JSON.parse(keys);
          return parsed.includes('TEST-3') ? parsed : null;
        }, { timeout: 10000, interval: 250 });
        const fetchesAfterChannel = servers.state.calls.filter((c) => c === 'getPinsForCanvasAndUrl').length;
        record('channel message forces a refresh inside the coalesce window', Array.isArray(viaChannel) && fetchesAfterChannel > fetchesAfterFocus, `${JSON.stringify(viaChannel)}, ${fetchesAfterChannel - fetchesAfterFocus} refresh fetch(es)`);
        // The status-filter and move assertions below act on the second pin.
        servers.state.pins = servers.state.pins.filter((pin) => pin.key !== 'TEST-3');
        servers.state.pins = [
          ...servers.state.pins,
          {
            key: 'TEST-2',
            summary: 'Added while open',
            url: pageUrl,
            selector: '#target',
            pinPosition: '70.0,60.0',
            status: { name: 'To Do', category: 'new' },
          },
        ];
        await page.evaluate(`(async () => {
          const channel = new window.BroadcastChannel('jiratack-pins-v1');
          channel.postMessage({ type: 'pins-changed', canvasId: window.__jiratackActiveCanvas, url: window.location.href, at: Date.now() });
          channel.close();
        })();`);
        await waitFor(async () => {
          const keys = await page.evaluate("JSON.stringify([...document.querySelectorAll('.jiratack-pin')].map((e) => e.dataset.key))");
          const parsed = JSON.parse(keys);
          return parsed.includes('TEST-2') ? parsed : null;
        }, { timeout: 10000, interval: 250 });

        // Partial renders say so: a truncated refresh shows the notice. The
        // forced channel refresh bypasses the coalesce window.
        servers.state.forceTruncated = true;
        await page.evaluate(`(async () => {
          const channel = new window.BroadcastChannel('jiratack-pins-v1');
          channel.postMessage({ type: 'pins-changed', canvasId: window.__jiratackActiveCanvas, url: window.location.href, at: Date.now() });
          channel.close();
        })();`);
        const truncatedNote = await waitFor(async () => {
          const text = await page.evaluate("(() => { const el = document.querySelector('.jiratack-truncated'); return el ? el.textContent : null; })()");
          return text && text.includes('part of the list') ? text : null;
        }, { timeout: 10000, interval: 250 });
        record('a truncated refresh shows the partial-list notice', truncatedNote !== null, String(truncatedNote));
        // Clear the notice with a full refresh so later assertions see clean state.
        servers.state.forceTruncated = false;
        await page.evaluate(`(async () => {
          const channel = new window.BroadcastChannel('jiratack-pins-v1');
          channel.postMessage({ type: 'pins-changed', canvasId: window.__jiratackActiveCanvas, url: window.location.href, at: Date.now() });
          channel.close();
        })();`);
        await waitFor(async () => {
          const gone = await page.evaluate("!document.querySelector('.jiratack-truncated')");
          return gone === true ? gone : null;
        }, { timeout: 10000, interval: 250 });

        // --- status filter (D38) ---------------------------------------------
        // A Done ticket follows the project rule: hidden everywhere by default,
        // revealed by View All, hidden again by Filter By Status.
        servers.state.pins = [
          ...servers.state.pins,
          {
            key: 'TEST-F',
            summary: 'Done fixture pin',
            url: pageUrl,
            selector: '#target',
            pinPosition: '5.0,5.0',
            status: { name: 'Done', category: 'done' },
            projectKey: 'TEST',
            issueTypeId: '10001',
            parentKey: 'TEST-100',
            filtered: true,
          },
        ];
        // The control exists as soon as the canvas has statuses, so it cannot
        // signal delivery. Announce the write on the channel: the forced refresh
        // bypasses the coalesce window, which a plain focus correctly honours.
        const fetchesBeforeDone = servers.state.calls.filter((c) => c === 'getPinsForCanvasAndUrl').length;
        await page.evaluate(`(async () => {
          const channel = new window.BroadcastChannel('jiratack-pins-v1');
          channel.postMessage({ type: 'pins-changed', canvasId: window.__jiratackActiveCanvas, url: window.location.href, at: Date.now() });
          channel.close();
        })();`);
        const doneDelivered = await waitFor(async () => {
          const calls = servers.state.calls.filter((c) => c === 'getPinsForCanvasAndUrl').length;
          if (calls <= fetchesBeforeDone) return null;
          const hasRow = await page.evaluate("!!document.querySelector('.jiratack-statusrow')");
          return hasRow ? calls : null;
        }, { timeout: 10000, interval: 250 });
        await sleep(400);
        const control = JSON.parse(await page.evaluate(`(() => {
          const el = document.querySelector('.jiratack-statusrow');
          return el ? JSON.stringify(Array.from(el.querySelectorAll('button')).map((b) => b.textContent)) : JSON.stringify(null);
        })()`));
        if (control === null) {
          const headerDump = await page.evaluate(`(() => {
            const header = document.querySelector('#jiratack-sidebar .jiratack-canvas-selector');
            return JSON.stringify((header && header.innerHTML) || 'no header container');
          })()`);
          console.log(`[debug] statusrow absent. header=${headerDump}`);
        }
        record(
          'status filter: the control shows View All and Filter By Status',
          Array.isArray(control) && doneDelivered !== null,
          JSON.stringify(control || 'no status row'),
        );

        const hiddenState = JSON.parse(await page.evaluate(`JSON.stringify({
          pin: !!document.querySelector('.jiratack-pin[data-key="TEST-F"]'),
          listed: ((document.getElementById('jiratack-sidebar') || {}).textContent || '').includes('Done fixture pin'),
        })`));
        record(
          'status filter: a Done ticket is hidden from the canvas and the list',
          hiddenState.pin === false && hiddenState.listed === false,
          hiddenState,
        );

        await page.evaluate(`(() => {
          const hit = Array.from(document.querySelectorAll('.jiratack-statusrow button'))
            .find((b) => b.textContent === 'View All');
          if (hit) hit.click();
        })()`);
        const revealed = await waitFor(() => page.evaluate(
          "(() => { const el = document.querySelector('.jiratack-pin[data-key=\"TEST-F\"]'); return el ? el.className : null; })()",
        ), { timeout: 5000, interval: 200 });
        record(
          'status filter: View All reveals the Done ticket with muted styling',
          typeof revealed === 'string' && revealed.includes('jiratack-pin-done'),
          String(revealed),
        );
        const listedAfterReveal = await page.evaluate(
          "((document.getElementById('jiratack-sidebar') || {}).textContent || '').includes('Done fixture pin')",
        );
        record('status filter: View All also lists the Done ticket', listedAfterReveal === true, String(listedAfterReveal));
        const countLabel = JSON.parse(await page.evaluate(`(() => {
          const buttons = Array.from(document.querySelectorAll('.jiratack-statusrow button'));
          return JSON.stringify(buttons.map((b) => b.textContent));
        })()`));
        record(
          'status filter: View All carries the hidden count for re-filtering',
          countLabel.some((t) => t.includes('Filter By Status') && t.includes('1')),
          countLabel,
        );

        await page.evaluate(`(() => {
          const hit = Array.from(document.querySelectorAll('.jiratack-statusrow button'))
            .find((b) => b.textContent.indexOf('Filter By Status') === 0);
          if (hit) hit.click();
        })()`);
        const hiddenAgain = await page.evaluate("!!document.querySelector('.jiratack-pin[data-key=\"TEST-F\"]')");
        record('status filter: Filter By Status hides it again', hiddenAgain === false, String(hiddenAgain));

        // --- the dropdown (D38 amendment) ------------------------------------
        await page.evaluate(`(() => {
          const caret = document.querySelector('.jiratack-statusrow .jiratack-statuscaret');
          if (caret) caret.click();
        })()`);
        const panel = await waitFor(async () => {
          const raw = await page.evaluate(`(() => {
            const el = document.querySelector('.jiratack-statuspanel');
            if (!el) return JSON.stringify(null);
            const actions = Array.from(el.querySelectorAll('.jiratack-statuspanel-action')).map((b) => b.textContent);
            const options = Array.from(el.querySelectorAll('.jiratack-statusoption')).map((label) => ({
              name: (label.querySelector('.jiratack-statusoption-name') || {}).textContent || '',
              count: (label.querySelector('.jiratack-statusoption-count') || {}).textContent || '',
              checked: !!(label.querySelector('input') || {}).checked,
            }));
            return JSON.stringify({ actions, options });
          })()`);
          return JSON.parse(raw);
        }, { timeout: 5000, interval: 100 });
        record(
          'status filter: the caret opens a panel with All/None/Reset',
          Boolean(panel)
            && panel.actions.join(',') === 'All,None,Reset'
            && panel.options.some((row) => row.name === 'Done' && row.count === '1' && row.checked === false),
          JSON.stringify(panel),
        );

        // Ticking Done shows the Done ticket at once and remembers the choice.
        await page.evaluate(`(() => {
          const label = Array.from(document.querySelectorAll('.jiratack-statusoption'))
            .find((el) => (el.querySelector('.jiratack-statusoption-name') || {}).textContent === 'Done');
          const box = label && label.querySelector('input');
          if (box) box.click();
        })()`);
        const shownByTick = await waitFor(
          () => page.evaluate("!!document.querySelector('.jiratack-pin[data-key=\"TEST-F\"]')"),
          { timeout: 5000, interval: 100 },
        );
        const storedRule = JSON.parse(await page.evaluate(`(() => {
          const key = Object.keys(localStorage).filter((k) => k.indexOf('jiratack:statusFilter:') === 0)[0];
          return JSON.stringify(key ? JSON.parse(localStorage.getItem(key)) : null);
        })()`));
        record(
          'status filter: ticking a status shows it and persists the choice',
          shownByTick === true && Array.isArray(storedRule) && storedRule.indexOf('Done') === -1,
          `shown=${shownByTick} stored=${JSON.stringify(storedRule)}`,
        );

        // Reset returns to the project default and forgets the override.
        await page.evaluate(`(() => {
          const caret = document.querySelector('.jiratack-statusrow .jiratack-statuscaret');
          if (caret && !document.querySelector('.jiratack-statuspanel')) caret.click();
          const reset = Array.from(document.querySelectorAll('.jiratack-statuspanel-action'))
            .find((b) => b.textContent === 'Reset');
          if (reset) reset.click();
        })()`);
        await sleep(300);
        const resetHidden = await page.evaluate("!!document.querySelector('.jiratack-pin[data-key=\"TEST-F\"]')");
        const storedAfterReset = await page.evaluate(`(() => {
          const key = Object.keys(localStorage).filter((k) => k.indexOf('jiratack:statusFilter:') === 0)[0];
          return key ? localStorage.getItem(key) : null;
        })()`);
        record(
          'status filter: Reset restores the default and drops the override',
          resetHidden === false && storedAfterReset === null,
          `hidden=${resetHidden} stored=${JSON.stringify(storedAfterReset)}`,
        );

        // --- pin move: long-press, ghost, confirm, supersede (D33) -----------
        const moveCallsBaseline = servers.state.calls.length;
        const geom = JSON.parse(await page.evaluate(`(() => {
          const pin = document.querySelector('.jiratack-pin[data-key="TEST-1"]');
          const copy = document.getElementById('copy');
          if (!pin || !copy) return JSON.stringify({ ok: false });
          const p = pin.getBoundingClientRect();
          const t = copy.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
            pinX: Math.round(p.left + p.width / 2),
            pinY: Math.round(p.top + p.height / 2),
            dropX: Math.round(t.left + t.width / 2),
            dropY: Math.round(t.top + t.height / 2),
          });
        })()`));
        record('move: draggable pin located', geom.ok === true, JSON.stringify(geom));

        const second = JSON.parse(await page.evaluate(`(() => {
          const pin = document.querySelector('.jiratack-pin[data-key="TEST-2"]');
          if (!pin) return JSON.stringify({ ok: false });
          const r = pin.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          });
        })()`));

        const actionPoint = JSON.parse(await page.evaluate(`(() => {
          const el = document.getElementById('action');
          if (!el) return JSON.stringify({ ok: false });
          const r = el.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          });
        })()`));

        if (second.ok) {
          // A short press must keep the old behaviour: select, never arm.
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: second.x, y: second.y, button: 'left', clickCount: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: second.x, y: second.y, button: 'left', clickCount: 1,
          });
          await sleep(150);
          const selected = await page.evaluate(
            "(() => { const el = document.querySelector('.jiratack-pin.jiratack-pin-selected'); return el ? el.dataset.key : null; })()",
          );
          record('move: a short click still selects the pin', selected === 'TEST-2', String(selected));

          // A press that moves during the arm window must arm immediately (D33
        // amendment): hands slide while pressing on a small target, and the old
        // cancel-on-slop made that a silent dead gesture.
        if (geom.ok) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: geom.pinX, y: geom.pinY, button: 'left', clickCount: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: geom.pinX + 14, y: geom.pinY + 10, button: 'left', buttons: 1,
          });
          await sleep(60);
          const fastArmed = await page.evaluate("!!document.querySelector('.jiratack-pin-ghost')");
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: geom.pinX + 14, y: geom.pinY + 10, button: 'left', clickCount: 1,
          });
          await sleep(200);
          const fastBar = await page.evaluate("!!document.querySelector('.jiratack-move-confirm')");
          record(
            'move: a fast grab arms without the hold and proposes at drop',
            fastArmed === true && fastBar === true,
            `armed=${fastArmed}, bar=${fastBar}`,
          );
          // clear the pending move so the following scripted drag starts clean
          await page.evaluate(`(() => {
            const button = Array.from(document.querySelectorAll('.jiratack-move-confirm button'))
              .find((b) => b.textContent.indexOf('Cancel') === 0);
            if (button) button.click();
          })()`);
          await sleep(300);
        }

        // Holding still is not a move: dropping on our own pin must abandon
          // the drag instead of re-anchoring the pin to the overlay or to pixels.
          const before = servers.state.calls.filter((c) => c === 'updatePinPosition').length;
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: second.x, y: second.y, button: 'left', clickCount: 1,
          });
          await sleep(550);
          const armedAgain = await page.evaluate("!!document.querySelector('.jiratack-pin-ghost')");
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: second.x, y: second.y, button: 'left', clickCount: 1,
          });
          await sleep(600);
          const afterCount = servers.state.calls.filter((c) => c === 'updatePinPosition').length;
          record(
            'move: a long-press that does not move changes nothing',
            armedAgain === true && afterCount === before,
            `armed=${armedAgain}, calls ${before}->${afterCount}`,
          );
        }

        // The extension's resize bar is not part of the page. Watch its
        // visibility while the move captures: the tab path hides small chrome
        // for the shot, so the proof is hidden-then-restored rather than left
        // hidden.
        await page.evaluate(`(() => {
          const bar = document.getElementById('jiratack-viewport-bar');
          window.__jtBarVisibility = bar ? { seen: [], current: bar.style.visibility || '' } : null;
          if (!bar) return;
          new MutationObserver(() => {
            window.__jtBarVisibility.current = bar.style.visibility || '';
            window.__jtBarVisibility.seen.push(window.__jtBarVisibility.current);
          }).observe(bar, { attributes: true, attributeFilter: ['style'] });
        })()`);

        const pinCentre = async (key) => JSON.parse(await page.evaluate(`(() => {
          const pin = document.querySelector('.jiratack-pin[data-key="${key}"]');
          if (!pin) return JSON.stringify(null);
          const r = pin.getBoundingClientRect();
          return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
        })()`));

        const dragTo = async (from, to) => {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1,
          });
          await sleep(550);
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: to.x, y: to.y, button: 'left', buttons: 1,
          });
          await sleep(50);
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1,
          });
        };

        const waitForConfirmBar = () => waitFor(async () => {
          const raw = await page.evaluate(`(() => {
            const bar = document.querySelector('.jiratack-move-confirm');
            const pin = document.querySelector('.jiratack-pin[data-key="TEST-1"]');
            if (!bar || !pin) return JSON.stringify(null);
            const b = bar.getBoundingClientRect();
            const p = pin.getBoundingClientRect();
            return JSON.stringify({
              left: Math.round(b.left),
              top: Math.round(b.top),
              right: Math.round(b.right),
              bottom: Math.round(b.bottom),
              pinTop: Math.round(p.top),
              pinBottom: Math.round(p.bottom),
              pinX: Math.round(p.left + p.width / 2),
              viewportWidth: window.innerWidth,
            });
          })()`);
          return JSON.parse(raw);
        }, { timeout: 5000, interval: 100 });

        const clickBarButton = async (selector) => {
          const spot = JSON.parse(await page.evaluate(`(() => {
            const el = document.querySelector('${selector}');
            if (!el) return JSON.stringify({ ok: false });
            const r = el.getBoundingClientRect();
            return JSON.stringify({
              ok: true,
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
            });
          })()`));
          if (!spot.ok) return false;
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: spot.x, y: spot.y, button: 'left', clickCount: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: spot.x, y: spot.y, button: 'left', clickCount: 1,
          });
          return true;
        };

        if (geom.ok && actionPoint.ok) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: geom.pinX, y: geom.pinY, button: 'left', clickCount: 1,
          });
          await sleep(550);
          const armed = await page.evaluate("!!document.querySelector('.jiratack-pin-ghost')");
          record('move: long-press arms the drag', armed === true, String(armed));

          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: geom.dropX, y: geom.dropY, button: 'left', buttons: 1,
          });
          await sleep(50);
          const ghostAt = JSON.parse(await page.evaluate(`(() => {
            const ghost = document.querySelector('.jiratack-pin-ghost');
            if (!ghost) return JSON.stringify(null);
            const r = ghost.getBoundingClientRect();
            return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
          })()`));
          record(
            'move: ghost follows the cursor',
            Boolean(ghostAt) && Math.abs(ghostAt.x - geom.dropX) <= 2 && Math.abs(ghostAt.y - geom.dropY) <= 2,
            JSON.stringify(ghostAt),
          );

          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: geom.dropX, y: geom.dropY, button: 'left', clickCount: 1,
          });

          const confirmBar = await waitForConfirmBar();
          record('move: drop opens the confirmation bar', Boolean(confirmBar), JSON.stringify(confirmBar));
          const beside = confirmBar
            && ((Math.abs(confirmBar.top - confirmBar.pinBottom) <= 12)
              || (Math.abs(confirmBar.bottom - confirmBar.pinTop) <= 12))
            && confirmBar.left <= confirmBar.pinX
            && confirmBar.pinX <= confirmBar.right
            && confirmBar.right <= confirmBar.viewportWidth - 320;
          record('move: confirmation bar sits beside the pin', Boolean(beside), JSON.stringify(confirmBar));

          // Deferred writes: give the capture time to finish, then prove the
          // move is still only in memory.
          await sleep(1500);
          const deferred = servers.state.calls.slice(moveCallsBaseline).filter(
            (c) => c === 'beginScreenshotUpload' || c === 'uploadScreenshotChunk' || c === 'updatePinPosition',
          );
          record('move: nothing is written before confirmation', deferred.length === 0, deferred.join(',') || 'none');

          if (second.ok) {
            // One move at a time: another pin must not arm while this is open.
            await page.send('Input.dispatchMouseEvent', {
              type: 'mousePressed', x: second.x, y: second.y, button: 'left', clickCount: 1,
            });
            await sleep(550);
            const secondArmed = await page.evaluate("!!document.querySelector('.jiratack-pin-ghost')");
            await page.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: second.x, y: second.y, button: 'left', clickCount: 1,
            });
            await sleep(200);
            const stillOpen = await page.evaluate("!!document.querySelector('.jiratack-move-confirm')");
            record(
              'move: a pending move blocks new drags',
              secondArmed === false && stillOpen === true,
              `armed=${secondArmed}, bar=${stillOpen}`,
            );
          }

          await clickBarButton('.jiratack-move-confirm-accept');
          const move = await waitFor(() => servers.state.lastPinMove, { timeout: 20000, interval: 250 });
          record(
            'move: Confirm calls updatePinPosition',
            Boolean(move) && move.issueKey === 'TEST-1',
            move ? `${move.issueKey} ${move.pinPosition}` : 'no call',
          );
          record(
            'move: Confirm uses the selector under the cursor',
            Boolean(move) && move.selector === '#copy',
            move ? String(move.selector) : 'no call',
          );
          record(
            'move: Confirm sends distance and capture context',
            Boolean(move)
              && Number.isFinite(move.movedPixels)
              && move.movedPixels > 4
              && Boolean(move.captureContext && move.captureContext.viewport),
            move ? `moved ${Math.round(move.movedPixels)}px, capture=${Boolean(move.captureContext)}` : 'no call',
          );
          record(
            'move: screenshot goes through the chunked pipeline',
            Boolean(move && move.screenshotUploadId) && servers.state.lastPinMoveUploadBytes > 0,
            move ? `id=${move.screenshotUploadId} bytes=${servers.state.lastPinMoveUploadBytes}` : 'no call',
          );

          const barGone = await waitFor(async () => {
            const present = await page.evaluate("!!document.querySelector('.jiratack-move-confirm')");
            return present ? null : true;
          }, { timeout: 5000, interval: 100 });
          record('move: Confirm removes the confirmation bar', barGone === true, String(barGone));

          const bar = JSON.parse(await page.evaluate('JSON.stringify(window.__jtBarVisibility)'));
          record(
            'move: the viewport bar is hidden for tab capture and restored',
            Boolean(bar) && bar.seen.includes('hidden') && bar.current === '',
            JSON.stringify(bar),
          );

          const after = await pinCentre('TEST-1');
          record(
            'move: pin renders at the drop point',
            Boolean(after)
              && Math.abs(after.x - geom.dropX) <= 4
              && Math.abs(after.y - geom.dropY) <= 4,
            JSON.stringify(after),
          );

          // --- Cancel restores the pin and writes nothing -------------------
          const moveCallsAfterConfirm = servers.state.calls.filter((c) => c === 'updatePinPosition').length;
          const currentPin = await pinCentre('TEST-1');
          await dragTo(currentPin, actionPoint);
          const cancelBar = await waitForConfirmBar();
          record('move: a second drop opens a bar again', Boolean(cancelBar), JSON.stringify(cancelBar));
          await clickBarButton('.jiratack-move-confirm-cancel');
          await sleep(400);
          const restored = await pinCentre('TEST-1');
          const cancelCalls = servers.state.calls.filter((c) => c === 'updatePinPosition').length;
          const cancelBarGone = await page.evaluate("!!document.querySelector('.jiratack-move-confirm')");
          record(
            'move: Cancel restores the pin and writes nothing',
            Boolean(restored)
              && Math.abs(restored.x - geom.dropX) <= 4
              && Math.abs(restored.y - geom.dropY) <= 4
              && cancelCalls === moveCallsAfterConfirm
              && cancelBarGone === false,
            `pin=${JSON.stringify(restored)} calls=${cancelCalls - moveCallsAfterConfirm}`,
          );

          // --- The drag must be visible -----------------------------------
          // The dragged pin keeps its presence and changes colour, and the
          // ghost stays exactly under the cursor — including in the sidebar
          // zone, where the push-mode fixed-shift pass used to shove it 320px
          // away because it was parented to document.body (D33 amendment).
          const visiblePin = await pinCentre('TEST-1');
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: visiblePin.x, y: visiblePin.y, button: 'left', clickCount: 1,
          });
          await sleep(550);
          const dragLook = JSON.parse(await page.evaluate(`(() => {
            const el = document.querySelector('.jiratack-pin[data-key="TEST-1"]');
            const style = el ? getComputedStyle(el) : null;
            return JSON.stringify({
              dragging: !!el && el.classList.contains('jiratack-pin-dragging'),
              opacity: style ? style.opacity : null,
              background: style ? style.backgroundColor : null,
            });
          })()`));
          record(
            'move: the dragged pin stays visible and changes colour',
            dragLook.dragging === true
              && dragLook.opacity === '1'
              && dragLook.background === 'rgb(244, 197, 66)',
            JSON.stringify(dragLook),
          );

          const zone = JSON.parse(await page.evaluate(`JSON.stringify({
            width: window.innerWidth,
            zoneLeft: window.innerWidth - 320,
          })`));
          const zoneX = Math.round(zone.zoneLeft + 120);
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: zoneX, y: visiblePin.y, button: 'left', buttons: 1,
          });
          await sleep(700); // let the fixed-shift rescan run
          const zoneGhost = JSON.parse(await page.evaluate(`(() => {
            const ghost = document.querySelector('.jiratack-pin-ghost');
            if (!ghost) return JSON.stringify(null);
            const r = ghost.getBoundingClientRect();
            return JSON.stringify({
              x: Math.round(r.x + r.width / 2),
              y: Math.round(r.y + r.height / 2),
              translate: ghost.style.getPropertyValue('translate'),
              parent: ghost.parentElement ? ghost.parentElement.id || ghost.parentElement.className : null,
            });
          })()`));
          record(
            'move: the ghost follows the cursor into the sidebar zone',
            Boolean(zoneGhost)
              && Math.abs(zoneGhost.x - zoneX) <= 4
              && zoneGhost.translate === ''
              && zoneGhost.parent === 'jiratack-overlay',
            `cursor=${zoneX} ${JSON.stringify(zoneGhost)}`,
          );
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: zoneX, y: visiblePin.y, button: 'left', clickCount: 1,
          });
          await sleep(400);
          const zoneBar = await page.evaluate("!!document.querySelector('.jiratack-move-confirm')");
          record(
            'move: releasing over our own sidebar proposes nothing',
            zoneBar === false,
            `bar=${zoneBar}`,
          );

          // --- Sidebar centring: a card click brings the pin into the middle of
          // the page. The pin marker lives inside the fixed overlay, so
          // `scrollIntoView` on it is a no-op — the pin's anchor drives the
          // scroll, which is why this regressed to "nothing happens".
          await page.evaluate(`(() => {
            if (!document.getElementById('jiratack-centre-spacer')) {
              const spacer = document.createElement('div');
              spacer.id = 'jiratack-centre-spacer';
              spacer.style.height = '3000px';
              document.body.appendChild(spacer);
            }
            window.scrollTo(0, 1600);
          })()`);
          await sleep(250);
          const scrolledDown = await page.evaluate('window.scrollY');
          const cardActivated = await page.evaluate(`(() => {
            const card = document.querySelector('#jiratack-sidebar .jiratack-ticket-card[data-key="TEST-1"]');
            if (!card) return false;
            card.scrollIntoView({ block: 'nearest' });
            card.click();
            return true;
          })()`);
          const centred = await waitFor(async () => {
            const y = await page.evaluate('window.scrollY');
            return y < scrolledDown - 400 ? y : null;
          }, { timeout: 5000, interval: 100 });
          record(
            'sidebar: selecting a card scrolls the page to the pin',
            cardActivated === true && scrolledDown > 1000 && centred !== null,
            `from ${scrolledDown} to ${centred}`,
          );
          // leave the page where the next test expects it
          await page.evaluate(`(() => {
            window.scrollTo(0, 0);
            const spacer = document.getElementById('jiratack-centre-spacer');
            if (spacer) spacer.remove();
          })()`);
          await sleep(300);

          // --- Accordion: one open card at a time ---------------------------
          // Close whatever an earlier step left open, so this starts clean.
          await page.evaluate(`(() => {
            const open = document.querySelector('.jiratack-inline-edit');
            const card = open && open.closest('.jiratack-ticket-card');
            if (card) card.click();
          })()`);
          await sleep(300);

          const openedFirst = await page.evaluate(`(() => {
            const card = document.querySelector('.jiratack-ticket-card[data-key="TEST-1"]');
            if (!card) return false;
            card.click();
            return true;
          })()`);
          await sleep(400);
          const firstState = JSON.parse(await page.evaluate(`(() => JSON.stringify({
            editors: document.querySelectorAll('.jiratack-inline-edit').length,
            first: !!document.querySelector('.jiratack-ticket-card[data-key="TEST-1"] .jiratack-inline-edit'),
          }))()`));
          await page.evaluate(`(() => {
            const card = document.querySelector('.jiratack-ticket-card[data-key="TEST-2"]');
            if (card) card.click();
          })()`);
          await sleep(400);
          const secondState = JSON.parse(await page.evaluate(`(() => JSON.stringify({
            editors: document.querySelectorAll('.jiratack-inline-edit').length,
            first: !!document.querySelector('.jiratack-ticket-card[data-key="TEST-1"] .jiratack-inline-edit'),
            second: !!document.querySelector('.jiratack-ticket-card[data-key="TEST-2"] .jiratack-inline-edit'),
          }))()`));
          record(
            'sidebar: opening a card closes the previously open one',
            openedFirst === true
              && firstState.editors === 1 && firstState.first === true
              && secondState.editors === 1 && secondState.second === true && secondState.first === false,
            `${JSON.stringify(firstState)} -> ${JSON.stringify(secondState)}`,
          );

          // --- Closing the overlay discards a pending move ------------------
          const closeCallsBefore = servers.state.calls.filter((c) => c === 'updatePinPosition').length;
          const beforeClose = await pinCentre('TEST-1');
          await dragTo(beforeClose, actionPoint);
          const closeBar = await waitForConfirmBar();
          record('move: a third drop opens a bar again', Boolean(closeBar), JSON.stringify(closeBar));
          await page.evaluate('window.__jiratackClose()');
          await sleep(800);
          const closeCalls = servers.state.calls.filter((c) => c === 'updatePinPosition').length;
          const overlayGone = await page.evaluate("!document.getElementById('jiratack-overlay')");
          record(
            'move: closing the overlay discards the pending move',
            closeCalls === closeCallsBefore && overlayGone === true,
            `calls=${closeCalls - closeCallsBefore}, overlayGone=${overlayGone}`,
          );

          // --- Cross-URL card: the overlay follows exactly one navigation ---
          // Carry requires a live probe token and an open overlay (S5-02), so
          // remint the token and reopen the overlay the way the toolbar does
          // before posting the page-world message the bridge relays.
          await ext.evaluate(`new Promise((resolve) => {
            chrome.storage.session.set({ 'probeToken:${tabId}': ${JSON.stringify(probeToken)} }, function () {
              chrome.scripting.executeScript({
                target: { tabId: ${tabId} },
                func: function (token) { window.__jiratackProbeToken = token; },
                args: [${JSON.stringify(probeToken)}],
              }, function () { void chrome.runtime.lastError; resolve('done'); });
            });
          })`);
          await page.evaluate(`window.__jiratackInit(${JSON.stringify(pageConfig)})`);
          const reopened = await waitFor(async () => {
            const ok = await page.evaluate(`Boolean(document.getElementById('jiratack-overlay'))`);
            return ok ? true : null;
          }, { timeout: 10000, interval: 150 });
          record('cross-URL: the overlay reopens before the carry is sent', reopened === true, String(reopened));
          await sleep(300);
          // Base tab has the isolated-world bridge injected, so the carry
          // message reaches the background like a real sidebar click. The
          // overlay must come back on the new URL without the toolbar (D40).
          await page.evaluate(`window.postMessage({
            source: 'jiratack',
            type: 'carry-overlay',
            url: '${servers.pagesUrl}/text',
          }, '*')`);
          await sleep(250);
          await page.send('Page.navigate', { url: `${servers.pagesUrl}/text` });
          const revived = await waitFor(async () => {
            const raw = await page.evaluate(`JSON.stringify({
              overlay: !!document.getElementById('jiratack-overlay'),
              sidebar: !!document.getElementById('jiratack-sidebar'),
              canvas: window.__jiratackActiveCanvas || null,
              path: location.pathname,
            })`);
            const parsed = JSON.parse(raw);
            return parsed.overlay && parsed.sidebar ? parsed : null;
          }, { timeout: 20000, interval: 300 });
          record(
            'cross-URL: the overlay reopens by itself on the next page',
            Boolean(revived) && revived.path === '/text',
            JSON.stringify(revived),
          );

          // A plain navigation (no carry flag) must not reopen it.
          await ext.evaluate(`chrome.scripting.executeScript({
            target: { tabId: ${tabId} },
            world: 'MAIN',
            func: function () { window.__jiratackClose(); },
          })`);
          await sleep(400);
          await page.send('Page.navigate', { url: `${servers.pagesUrl}/plain` });
          await sleep(2500);
          const stayedClosed = await page.evaluate("!document.getElementById('jiratack-overlay')");
          record(
            'cross-URL: a plain navigation does not reopen the overlay',
            stayedClosed === true,
            String(stayedClosed),
          );
        }
      }

      if (fixture.path === '/repeat') {
        // KAN-83 shape: a stored text change whose word appears several times.
        // The preview must resolve it without asking the reviewer to re-select.
        const switchReady = await waitFor(() => page.evaluate(`(() => {
          const el = document.querySelector('.jiratack-ticket-card[data-key="TEST-N"] .jiratack-textchange-switch');
          return el ? true : null;
        })()`), { timeout: 15000 });
        record('text change: a stored change shows its switch', switchReady === true, String(switchReady));

        await page.evaluate(`(() => {
          window.__repeatErrors = [];
          window.addEventListener('error', (event) => window.__repeatErrors.push(String(event.message || event.error)));
          const el = document.querySelector('.jiratack-ticket-card[data-key="TEST-N"] .jiratack-textchange-switch');
          if (el) el.click();
        })()`);
        await sleep(400);
        const diag = JSON.parse(await page.evaluate(`(() => {
          const sw = document.querySelector('.jiratack-ticket-card[data-key="TEST-N"] .jiratack-textchange-switch');
          return JSON.stringify({
            checked: sw ? sw.getAttribute('aria-checked') : 'no-switch',
            previews: document.querySelectorAll('[class*="jiratack-text-preview"]').length,
            inline: document.querySelectorAll('.jiratack-text-preview-replacement').length,
            boxes: document.querySelectorAll('.jiratack-text-preview-box').length,
            toasts: Array.from(document.querySelectorAll('.jiratack-toast')).map((t) => t.textContent),
            heading: (document.getElementById('news-heading') || {}).textContent,
            onPage: !!document.querySelector('.jiratack-ticket-card[data-key="TEST-N"]'),
            errors: window.__repeatErrors || [],
            debug: window.__jtDebugText || null,
            scope: (() => {
              const root = document.querySelector('#news-heading');
              if (!root) return 'no-root';
              return JSON.stringify({ text: root.textContent, html: root.innerHTML });
            })(),
            headingText: (document.getElementById('news-heading') || {}).textContent,
          });
        })()`));
        record(
          'text change: a repeated word resolves and previews',
          diag.checked === 'true' && (diag.inline > 0 || diag.boxes > 0),
          JSON.stringify(diag),
        );
        record(
          'text change: no "could not locate" toast for an existing word',
          !Array.isArray(diag.toasts) || diag.toasts.every((t) => String(t).indexOf('Could not locate') === -1),
          JSON.stringify(diag.toasts || []),
        );
      }

      if (fixture.path === '/form') {
        const clickAt = async (spot) => {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: spot.x, y: spot.y, button: 'none', buttons: 0,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: spot.x, y: spot.y, button: 'left', clickCount: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: spot.x, y: spot.y, button: 'left', clickCount: 1,
          });
        };
        const pointFor = async (selector) => JSON.parse(await page.evaluate(`(() => {
          const el = document.querySelector('${selector}');
          if (!el) return JSON.stringify({ ok: false });
          const r = el.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          });
        })()`));

        // --- pin capture: one mode, then an anchored composer ---------------
        const pinControl = JSON.parse(await page.evaluate(`(() => {
          const button = document.querySelector('.jiratack-pinmode-toggle');
          const hint = document.querySelector('.jiratack-pinmode-hint');
          const row = document.querySelector('.jiratack-pinmode');
          const help = document.querySelector('.jiratack-pinmode-help');
          const tip = document.querySelector('.jiratack-pinmode-tooltip');
          return JSON.stringify({
            label: button ? button.textContent : null,
            hint: hint ? hint.textContent : null,
            hintSize: hint ? getComputedStyle(hint).fontSize : null,
            rowBackground: row ? getComputedStyle(row).backgroundColor : null,
            rowDisplay: row ? getComputedStyle(row).display : null,
            helpLabel: help ? help.getAttribute('aria-label') : null,
            tooltip: tip ? tip.textContent : '',
            background: button ? getComputedStyle(button).backgroundColor : null,
            pressed: button ? button.getAttribute('aria-pressed') : null,
          });
        })()`));
        record(
          'form: the capture control is New Pin with directions',
          pinControl.label === 'New Pin'
            && /Pin an element, or select text to suggest an edit/.test(pinControl.hint || '')
            && pinControl.pressed === 'false',
          JSON.stringify(pinControl),
        );
        record(
          'form: the New Pin directions share one shaded row',
          parseFloat(pinControl.hintSize || '0') >= 13
            && pinControl.rowDisplay === 'flex'
            && pinControl.rowBackground !== 'rgba(0, 0, 0, 0)',
          JSON.stringify({
            size: pinControl.hintSize,
            display: pinControl.rowDisplay,
            background: pinControl.rowBackground,
          }),
        );
        record(
          'form: the pin help explains Enter and the native select limit',
          pinControl.helpLabel === 'How pinning works'
            && /press Enter/.test(pinControl.tooltip || '')
            && /Native select options/.test(pinControl.tooltip || ''),
          JSON.stringify({ label: pinControl.helpLabel, tooltip: pinControl.tooltip }),
        );
        const helpTip = JSON.parse(await page.evaluate(`(() => {
          const help = document.querySelector('.jiratack-pinmode-help');
          const tip = document.querySelector('.jiratack-pinmode-tooltip');
          if (!help || !tip) return JSON.stringify({ ok: false });
          help.focus();
          const state = {
            ok: true,
            shown: getComputedStyle(tip).display !== 'none',
            expanded: help.getAttribute('aria-expanded') === 'true',
          };
          help.blur();
          return JSON.stringify(state);
        })()`));
        record(
          'form: the pin help tooltip opens on keyboard focus',
          helpTip.ok === true && helpTip.shown === true && helpTip.expanded === true,
          JSON.stringify(helpTip),
        );

        const pinMode = await pointFor('.jiratack-pinmode-toggle');
        record('form: New Pin is the only capture control', pinMode.ok === true, JSON.stringify(pinMode));
        if (pinMode.ok) await clickAt(pinMode);
        await sleep(150);
        const armed = JSON.parse(await page.evaluate(`(() => {
          const button = document.querySelector('.jiratack-pinmode-toggle');
          const hint = document.querySelector('.jiratack-pinmode-hint');
          return JSON.stringify({
            pressed: button ? button.getAttribute('aria-pressed') : null,
            background: button ? getComputedStyle(button).backgroundColor : null,
            hint: hint ? hint.textContent : null,
          });
        })()`));
        record(
          'form: New Pin shows an armed state and cancel hint',
          armed.pressed === 'true'
            && armed.background !== pinControl.background
            && /Esc cancels/.test(armed.hint || ''),
          JSON.stringify(armed),
        );

        const copyPoint = await pointFor('#copy');
        const composerStarted = Date.now();
        if (copyPoint.ok) await clickAt(copyPoint);

        const popoverAppeared = await waitFor(() => page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="pin"]');
          return card ? true : null;
        })()`), { timeout: 20000 });
        record('form: an element click opens the capture popover', popoverAppeared === true, String(popoverAppeared));
        record(
          'form: the composer opens without waiting for the screenshot',
          popoverAppeared === true && Date.now() - composerStarted < 1000,
          `${Date.now() - composerStarted}ms`,
        );

        const popoverShape = JSON.parse(await page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="pin"]');
          return JSON.stringify({
            title: card && card.querySelector('.jiratack-capture-title')
              ? card.querySelector('.jiratack-capture-title').textContent
              : null,
            summary: card && card.querySelector('input') ? card.querySelector('input').placeholder : null,
            description: card && card.querySelector('textarea')
              ? card.querySelector('textarea').placeholder
              : null,
            actions: card
              ? Array.from(card.querySelectorAll('.jiratack-capture-actions button')).map((b) => b.textContent)
              : [],
          });
        })()`));
        record(
          'form: the popover asks for Summary and Description',
          popoverShape.title === 'New ticket'
            && popoverShape.summary === 'Pin Summary'
            && popoverShape.description === 'Detailed Description',
          JSON.stringify(popoverShape),
        );
        record(
          'form: Create ticket hands the content to the sidebar',
          popoverShape.actions[0] === 'Create ticket',
          JSON.stringify(popoverShape.actions),
        );

        await page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="pin"]');
          if (!card) return;
          const summary = card.querySelector('input');
          const description = card.querySelector('textarea');
          summary.value = 'MVP bug';
          summary.dispatchEvent(new Event('input', { bubbles: true }));
          description.value = 'Captured from the popover.';
          description.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);

        const addPoint = await pointFor('.jiratack-capture-popover[data-kind="pin"] .jiratack-capture-actions .jiratack-button-primary');
        await page.evaluate('window.__jtCaptureDelayMs = 1200');
        if (addPoint.ok) await clickAt(addPoint);
        await sleep(300);
        const pinSkeleton = JSON.parse(await page.evaluate(`(() => {
          const layer = document.querySelector('.jiratack-capture-interstitial');
          const sidebar = document.getElementById('jiratack-sidebar');
          const rect = layer ? layer.getBoundingClientRect() : null;
          return JSON.stringify({
            present: !!layer,
            visible: !!(layer && rect && rect.width > 0 && getComputedStyle(layer).display !== 'none'),
            inSidebar: !!(layer && sidebar && sidebar.contains(layer)),
            label: layer ? layer.textContent : null,
          });
        })()`));
        record(
          'form: Add shows a ticket skeleton while the capture runs',
          pinSkeleton.present === true
            && pinSkeleton.visible === true
            && pinSkeleton.inSidebar === true
            && /Preparing ticket/.test(pinSkeleton.label || ''),
          JSON.stringify(pinSkeleton),
        );

        const opened = await waitFor(
          () => page.evaluate("!!document.querySelector('.jiratack-new-ticket-form .jiratack-form')"),
          { timeout: 20000 },
        );
        record('form: Create ticket opens the sidebar', opened === true, String(opened));
        const pinSkeletonGone = await page.evaluate(
          "!document.querySelector('.jiratack-capture-interstitial')",
        );
        record(
          'form: the pin skeleton is replaced by the form',
          opened === true && pinSkeletonGone === true,
          String(pinSkeletonGone),
        );
        await page.evaluate('window.__jtCaptureDelayMs = 0');

        const shotReady = await waitFor(
          () => page.evaluate("!!document.querySelector('.jiratack-screenshot-preview')"),
          { timeout: 15000 },
        );
        record('form: the screenshot is ready when the sidebar opens', shotReady === true, String(shotReady));

        const layout = JSON.parse(await page.evaluate(`(() => {
          const rect = (selector) => {
            const el = document.querySelector(selector);
            return el ? el.getBoundingClientRect() : null;
          };
          const assignee = rect('#jiratack-assignee');
          const priority = rect('#jiratack-priority');
          const priorityEl = document.getElementById('jiratack-priority');
          const parentEl = document.getElementById('jiratack-parent');
          const project = rect('#jiratack-project');
          const summary = rect('#jiratack-summary');
          const description = rect('#jiratack-description');
          const attachRow = rect('.jiratack-attach-row');
          const evidenceList = rect('.jiratack-evidence-list');
          const sidebar = document.getElementById('jiratack-sidebar');
          const listToggle = document.querySelector('.jiratack-compose-list-toggle');
          const attachmentInput = document.querySelector('.jiratack-attachment-input');
          return JSON.stringify({
            activeId: document.activeElement ? document.activeElement.id || null : null,
            sections: Array.from(document.querySelectorAll('.jiratack-form-section .jiratack-section-title'))
              .map((el) => el.textContent),
            hasAssigneeCard: !!document.querySelector('.jiratack-assignee-card'),
            reporterInsideAssignee: !!document.querySelector('.jiratack-assignee-card .jiratack-form-meta'),
            hasEvidenceSection: !!document.querySelector('.jiratack-form-section .jiratack-attach-row'),
            recordButtonClass: document.querySelector('.jiratack-record-button')
              ? document.querySelector('.jiratack-record-button').className
              : null,
            assigneeTop: assignee ? Math.round(assignee.top) : null,
            assigneeRight: assignee ? Math.round(assignee.right) : null,
            assigneeBottom: assignee ? Math.round(assignee.bottom) : null,
            assigneeWidth: assignee ? Math.round(assignee.width) : null,
            assigneeHeight: assignee ? Math.round(assignee.height) : null,
            priorityTop: priority ? Math.round(priority.top) : null,
            priorityLeft: priority ? Math.round(priority.left) : null,
            priorityRight: priority ? Math.round(priority.right) : null,
            priorityWidth: priority ? Math.round(priority.width) : null,
            priorityHeight: priority ? Math.round(priority.height) : null,
            priorityVisible: priorityEl ? priorityEl.getClientRects().length > 0 : false,
            parentInDetails: parentEl
              ? Boolean(parentEl.closest('details.jiratack-additional'))
              : false,
            additionalOpen: (() => {
              const details = document.querySelector('.jiratack-additional');
              return details ? details.open === true : null;
            })(),
            projectTop: project ? Math.round(project.top) : null,
            summaryTop: summary ? Math.round(summary.top) : null,
            summaryBottom: summary ? Math.round(summary.bottom) : null,
            descriptionTop: description ? Math.round(description.top) : null,
            descriptionBottom: description ? Math.round(description.bottom) : null,
            attachTop: attachRow ? Math.round(attachRow.top) : null,
            attachBottom: attachRow ? Math.round(attachRow.bottom) : null,
            evidenceTop: evidenceList ? Math.round(evidenceList.top) : null,
            projectValue: document.getElementById('jiratack-project')
              ? document.getElementById('jiratack-project').value
              : null,
            assigneeValue: document.getElementById('jiratack-assignee')
              ? document.getElementById('jiratack-assignee').value
              : null,
            parentValue: document.getElementById('jiratack-parent')
              ? document.getElementById('jiratack-parent').value
              : null,
            summaryValue: document.getElementById('jiratack-summary')
              ? document.getElementById('jiratack-summary').value
              : null,
            descriptionValue: document.getElementById('jiratack-description')
              ? document.getElementById('jiratack-description').value
              : null,
            attachButtons: document.querySelectorAll('.jiratack-attach-row .jiratack-button').length,
            attachmentHidden: attachmentInput ? attachmentInput.offsetParent === null : false,
            hasTextChange: !!document.querySelector('.jiratack-textchange'),
            hasPopover: !!document.querySelector('.jiratack-capture-popover'),
            hasFilter: !!document.querySelector('.jiratack-filter-toggle'),
            hasContext: !!document.querySelector('.jiratack-compose-context'),
            composing: sidebar ? sidebar.classList.contains('jiratack-composing') : false,
            listToggle: listToggle ? listToggle.textContent.trim() : null,
            hasPinMode: !!document.querySelector('.jiratack-pinmode-toggle'),
            hasThumbnail: !!document.querySelector('.jiratack-screenshot-preview'),
            counter: document.querySelector('.jiratack-counter')
              ? document.querySelector('.jiratack-counter').textContent
              : null,
            summaryPlaceholder: document.getElementById('jiratack-summary')
              ? document.getElementById('jiratack-summary').placeholder
              : null,
            descriptionPlaceholder: document.getElementById('jiratack-description')
              ? document.getElementById('jiratack-description').placeholder
              : null,
          });
        })()`));

        record('form: Assignee is focused on open', layout.activeId === 'jiratack-assignee', String(layout.activeId));
        record(
          'form: grouped sections separate the form',
          JSON.stringify(layout.sections) === JSON.stringify(['Assigned to', 'Ticket', 'Evidence']),
          JSON.stringify(layout.sections),
        );
        record(
          'form: the tinted Assignee card contains the reporter line',
          layout.hasAssigneeCard === true && layout.reporterInsideAssignee === true,
          JSON.stringify({ card: layout.hasAssigneeCard, reporter: layout.reporterInsideAssignee }),
        );
        record(
          'form: Evidence groups the attach and record buttons',
          layout.hasEvidenceSection === true
            && /jiratack-record-button/.test(layout.recordButtonClass || ''),
          JSON.stringify({ evidence: layout.hasEvidenceSection, record: layout.recordButtonClass }),
        );
        record(
          'form: Assignee is the first key field',
          layout.assigneeTop !== null
            && layout.projectTop !== null
            && layout.summaryTop !== null
            && layout.assigneeTop < layout.projectTop
            && layout.assigneeTop < layout.summaryTop,
          `assignee=${layout.assigneeTop}, project=${layout.projectTop}, summary=${layout.summaryTop}`,
        );
        record(
          'form: Priority is visible without opening Additional fields',
          layout.priorityVisible === true && layout.additionalOpen === false,
          JSON.stringify({
            visible: layout.priorityVisible,
            additionalOpen: layout.additionalOpen,
          }),
        );
        record(
          'form: Priority sits beside Assignee on one row',
          layout.priorityTop !== null
            && layout.assigneeTop !== null
            && Math.abs(layout.priorityTop - layout.assigneeTop) <= 2
            && layout.priorityLeft >= layout.assigneeRight - 1,
          JSON.stringify({
            assignee: [layout.assigneeTop, layout.assigneeRight],
            priority: [layout.priorityTop, layout.priorityLeft],
          }),
        );
        record(
          'form: Assignee and Priority controls are the same size',
          layout.assigneeWidth !== null
            && layout.priorityWidth !== null
            && Math.abs(layout.assigneeWidth - layout.priorityWidth) <= 1
            && Math.abs(layout.assigneeHeight - layout.priorityHeight) <= 1,
          JSON.stringify({
            assignee: [layout.assigneeWidth, layout.assigneeHeight],
            priority: [layout.priorityWidth, layout.priorityHeight],
          }),
        );
        record(
          'form: Parent stays in the collapsed Additional fields',
          layout.parentInDetails === true && layout.additionalOpen === false,
          JSON.stringify({ inDetails: layout.parentInDetails, open: layout.additionalOpen }),
        );

        // Narrow the sidebar: the same row wraps rather than clipping.
        const narrowRestore = await page.evaluate(`(() => {
          const sidebar = document.getElementById('jiratack-sidebar');
          if (!sidebar) return null;
          const previous = sidebar.style.width;
          sidebar.style.width = '260px';
          return previous;
        })()`);
        await sleep(150);
        const narrowLayout = JSON.parse(await page.evaluate(`(() => {
          const rect = (selector) => {
            const el = document.querySelector(selector);
            return el ? el.getBoundingClientRect() : null;
          };
          const assignee = rect('#jiratack-assignee');
          const priority = rect('#jiratack-priority');
          const card = rect('.jiratack-assignee-card');
          return JSON.stringify({
            assigneeTop: assignee ? Math.round(assignee.top) : null,
            assigneeBottom: assignee ? Math.round(assignee.bottom) : null,
            priorityTop: priority ? Math.round(priority.top) : null,
            priorityRight: priority ? Math.round(priority.right) : null,
            cardRight: card ? Math.round(card.right) : null,
            visible: priority ? priority.offsetParent !== null : false,
          });
        })()`));
        record(
          'form: Priority wraps below Assignee when the sidebar is narrow',
          narrowLayout.visible === true
            && narrowLayout.priorityTop !== null
            && narrowLayout.assigneeBottom !== null
            && narrowLayout.priorityTop >= narrowLayout.assigneeBottom
            && narrowLayout.priorityRight <= narrowLayout.cardRight,
          JSON.stringify(narrowLayout),
        );
        if (narrowRestore !== null) {
          await page.evaluate(`(() => {
            const sidebar = document.getElementById('jiratack-sidebar');
            if (sidebar) sidebar.style.width = ${JSON.stringify(narrowRestore)};
          })()`);
          await sleep(100);
        }
        record(
          'form: the popover content is carried into the sidebar',
          layout.summaryValue === 'MVP bug' && layout.descriptionValue === 'Captured from the popover.',
          `${layout.summaryValue} / ${layout.descriptionValue}`,
        );
        record(
          'form: project and assignee default from the previous ticket',
          layout.projectValue === 'TEST' && layout.assigneeValue === 'Previous Assignee',
          `project=${layout.projectValue}, assignee=${layout.assigneeValue}`,
        );
        record(
          'form: parent defaults from the previous ticket',
          layout.parentValue === 'TEST-100',
          String(layout.parentValue),
        );
        record(
          'form: summary precedes description',
          layout.summaryBottom !== null
            && layout.descriptionTop !== null
            && layout.summaryBottom <= layout.descriptionTop,
          `summary.bottom=${layout.summaryBottom}, description.top=${layout.descriptionTop}`,
        );
        record(
          'form: description precedes the attach/record row',
          layout.descriptionBottom !== null
            && layout.attachTop !== null
            && layout.descriptionBottom <= layout.attachTop,
          `description.bottom=${layout.descriptionBottom}, attach.top=${layout.attachTop}`,
        );
        record(
          'form: captured evidence lists below the buttons',
          layout.attachBottom !== null
            && layout.evidenceTop !== null
            && layout.evidenceTop >= layout.attachBottom - 1,
          `attach.bottom=${layout.attachBottom}, evidence.top=${layout.evidenceTop}`,
        );
        record(
          'form: attach and record are two buttons',
          layout.attachButtons === 2,
          String(layout.attachButtons),
        );
        record(
          'form: the native file input is hidden behind the button',
          layout.attachmentHidden === true,
          String(layout.attachmentHidden),
        );
        record(
          'form: no text-change row for a normal pin',
          layout.hasTextChange === false,
          String(layout.hasTextChange),
        );
        record(
          'form: the composer is gone once the sidebar opens',
          layout.hasPopover === false,
          String(layout.hasPopover),
        );
        record(
          'form: compose mode hides filters and shows the page context',
          layout.composing && layout.hasFilter === false && layout.hasContext === true,
          JSON.stringify({ composing: layout.composing, filter: layout.hasFilter, context: layout.hasContext }),
        );
        record(
          'form: the ticket list collapses to one line',
          layout.listToggle !== null && /ticket/.test(layout.listToggle),
          String(layout.listToggle),
        );
        record(
          'form: capture controls are removed while composing',
          layout.hasPinMode === false,
          String(layout.hasPinMode),
        );
        record(
          'form: the screenshot is a visible thumbnail',
          layout.hasThumbnail === true,
          String(layout.hasThumbnail),
        );
        record(
          'form: the counter reflects the carried summary',
          layout.counter === '7/215',
          String(layout.counter),
        );
        record(
          'form: writing placeholders name the fields',
          layout.summaryPlaceholder === 'Pin Summary'
            && layout.descriptionPlaceholder === 'Detailed Description',
          `${layout.summaryPlaceholder} / ${layout.descriptionPlaceholder}`,
        );

        // M-4a: the ceiling is applied before upload, and evidence can be
        // taken back. The recording shares the ten slots (D101); this covers
        // the file half, which is the one the reviewer hits.
        //
        // The MB line comes from the fixture's `attachmentLimits` answer, so
        // wait for it: the order of the two sentences is then a fact, not a
        // race with the prefetch. L-5: the ceiling is the smaller of Jira's
        // limit and the transport ceiling, so the copy no longer credits Jira
        // for the per-file number.
        const noteLimits = await waitFor(() => page.evaluate(`(() => {
          const note = document.querySelector('.jiratack-evidence-list > .jiratack-form-hint');
          const text = note ? note.textContent : '';
          return /Up to \\d+ MB per file\./.test(text) ? JSON.stringify({ text }) : null;
        })()`), { timeout: 8000 });
        const noteState = noteLimits ? JSON.parse(noteLimits) : null;
        record(
          'form: the note names the per-file ceiling after the recording note',
          Boolean(noteState)
            && noteState.text.indexOf('including a recording') >= 0
            && noteState.text.indexOf('MB per file')
              > noteState.text.indexOf('including a recording'),
          JSON.stringify(noteState),
        );

        // A clip that lands on a full list evicts exactly one file, and the
        // warning names that one. The harness cannot produce a real clip
        // (getDisplayMedia needs a picker and a user gesture), so the model is
        // asserted here and the DOM wiring in `clampFilesForClip` — setting
        // `skippedReason = 'recording'` and `skippedFiles = clamped.dropped`,
        // which selects the "removed to make room for the recording" sentence
        // (D102) — is inspection-only.
        const clipClamp = clampFilesForRecording(10);
        record(
          'form: a clip landing on a full list evicts exactly one (model)',
          clipClamp.keep === 9 && clipClamp.dropped === 1,
          JSON.stringify(clipClamp),
        );

        // Every lookup is guarded: a build with no remove button must record a
        // failure, not throw and abort the rest of the fixture.
        const ceiling = JSON.parse(await page.evaluate(`(() => {
          const input = document.querySelector('.jiratack-attachment-input');
          const rows = () => Array.from(document.querySelectorAll('.jiratack-attachment-item'));
          const noteBox = document.querySelector('.jiratack-evidence-list > .jiratack-form-hint');
          const noteText = () => (noteBox ? noteBox.textContent : '');
          const attach = document.querySelector('.jiratack-attach-button');
          const recordButton = document.querySelector('.jiratack-record-button');
          const recordStatus = document.querySelector('.jiratack-recording-row .jiratack-form-hint');
          const recordRemove = document.querySelector('.jiratack-recording-remove');
          const preview = document.querySelector('.jiratack-video-preview');
          const errorBox = document.querySelector('.jiratack-form-error');
          const clickRemove = (row) => {
            const button = row && row.querySelector('.jiratack-attachment-remove');
            if (!button) return false;
            button.click();
            return true;
          };
          const pick = (count, prefix) => {
            const dt = new DataTransfer();
            for (let i = 0; i < count; i += 1) {
              dt.items.add(new File(['x'], prefix + '-' + i + '.txt', { type: 'text/plain' }));
            }
            input.files = dt.files;
            input.dispatchEvent(new Event('change'));
          };
          // No clip exists yet, so the control that removes one must not be
          // offered: a visible control that does nothing reads as a bug.
          const noClipRemoveHidden = recordRemove ? recordRemove.offsetParent === null : null;
          const warningEl = document.querySelector('.jiratack-attachment-warning');
          const warnStyleOf = () => (warningEl ? window.getComputedStyle(warningEl) : null);
          const warnStyle = warnStyleOf();
          // Before any skip the alert must exist, carry role=alert, and be
          // hidden and empty: an always-present empty alert would be announced
          // as a refusal that did not happen.
          const emptyAlert = {
            present: Boolean(warningEl),
            role: warningEl ? warningEl.getAttribute('role') : null,
            display: warnStyle ? warnStyle.display : null,
            hidden: warningEl ? warningEl.offsetParent === null : null,
            text: warningEl ? warningEl.textContent : null,
          };
          // The reviewer is at the Attach control when files are picked, not
          // at the bottom of the form: start there so a refusal that lands
          // below the fold is observable.
          const formEl = document.querySelector('.jiratack-form');
          if (formEl) formEl.scrollTop = 0;
          pick(11, 'ceiling');
          const warningVisible = (() => {
            if (!warningEl || warningEl.offsetParent === null) return false;
            const wr = warningEl.getBoundingClientRect();
            const fr = formEl ? formEl.getBoundingClientRect() : null;
            const bar = document.querySelector('.jiratack-form-actions');
            const br = bar ? bar.getBoundingClientRect() : null;
            const bottom = fr && br ? Math.min(fr.bottom, br.top) : (fr ? fr.bottom : 0);
            const hit = document.elementFromPoint(
              Math.round(wr.left + wr.width / 2),
              Math.round(wr.top + wr.height / 2),
            );
            return wr.top >= (fr ? fr.top : 0) - 1
              && wr.bottom <= bottom + 1
              && Boolean(hit && (hit === warningEl || warningEl.contains(hit)));
          })();
          // The warning is above the standing note, both below the attachment
          // list, and the sticky footer is below both. Scroll to the bottom so
          // the sticky footer is measured in its natural place rather than
          // stuck over content that has scrolled past it.
          if (formEl) formEl.scrollTop = formEl.scrollHeight;
          const rectOf = (selector) => {
            const node = document.querySelector(selector);
            return node ? node.getBoundingClientRect() : null;
          };
          const listRect = rectOf('.jiratack-attachment-list');
          const warnRect = warningEl ? warningEl.getBoundingClientRect() : null;
          const noteRect = rectOf('.jiratack-evidence-list > .jiratack-form-hint');
          const actionsRect = rectOf('.jiratack-form-actions');
          const order = {
            listBottom: listRect ? listRect.bottom : null,
            warningTop: warnRect ? warnRect.top : null,
            warningBottom: warnRect ? warnRect.bottom : null,
            noteTop: noteRect ? noteRect.top : null,
            noteBottom: noteRect ? noteRect.bottom : null,
            actionsTop: actionsRect ? actionsRect.top : null,
          };
          const shownStyle = warnStyleOf();
          const first = {
            rows: rows().length,
            removes: document.querySelectorAll('.jiratack-attachment-remove').length,
            attachDisabled: attach.disabled,
            note: noteText(),
            noClipRemoveHidden,
            warning: warningEl && warningEl.offsetParent !== null ? warningEl.textContent : null,
            warningRole: warningEl ? warningEl.getAttribute('role') : null,
            warningDisplay: shownStyle ? shownStyle.display : null,
            warningColor: shownStyle ? shownStyle.color : null,
            warningBackground: shownStyle ? shownStyle.backgroundColor : null,
            warningVisible,
            emptyAlert,
            order,
          };
          // The recording occupies a slot, so at ten files the control is
          // disabled. The guard in its click handler is the second line of
          // defence (reachable if that disabled state is ever stale), so
          // enable it and click: it must refuse, never start a capture.
          const recordingIdle = {
            disabled: recordButton.disabled,
            label: recordButton.textContent,
            status: recordStatus ? recordStatus.textContent : null,
            removeHidden: recordRemove ? recordRemove.offsetParent === null : null,
            previewHidden: preview ? preview.style.display === 'none' : null,
          };
          recordButton.disabled = false;
          recordButton.click();
          const recordingGuard = {
            error: errorBox && errorBox.style.display !== 'none' ? errorBox.textContent : null,
            label: recordButton.textContent,
            status: recordStatus ? recordStatus.textContent : null,
            previewHidden: preview ? preview.style.display === 'none' : null,
          };
          if (errorBox) errorBox.style.display = 'none';
          const removed = clickRemove(rows()[0]);
          const afterRemoveStyle = warnStyleOf();
          const afterRemove = {
            removed,
            rows: rows().length,
            attachDisabled: attach.disabled,
            note: noteText(),
            warningPresent: Boolean(warningEl),
            warningHidden: warningEl ? warningEl.offsetParent === null : false,
            warningDisplay: afterRemoveStyle ? afterRemoveStyle.display : null,
            warningText: warningEl ? warningEl.textContent : null,
          };
          // The freed slot must be usable again by a fresh selection.
          pick(1, 'refill');
          const refillStyle = warnStyleOf();
          const refilled = {
            rows: rows().length,
            attachDisabled: attach.disabled,
            note: noteText(),
            warningHidden: warningEl ? warningEl.offsetParent === null : false,
            warningDisplay: refillStyle ? refillStyle.display : null,
            warningText: warningEl ? warningEl.textContent : null,
          };
          // A selection that fits clears the refusal; a later one that does not
          // must raise it again rather than stay silent.
          pick(1, 'overflow');
          const overflowStyle = warnStyleOf();
          const overflowed = {
            rows: rows().length,
            attachDisabled: attach.disabled,
            warning: warningEl && warningEl.offsetParent !== null ? warningEl.textContent : null,
            warningDisplay: overflowStyle ? overflowStyle.display : null,
          };
          // The singular sentence is the one a single skip produces; a larger
          // over-selection must still name the count and use the plural.
          pick(2, 'plural');
          const pluralStyle = warnStyleOf();
          const plural = {
            rows: rows().length,
            warning: warningEl && warningEl.offsetParent !== null ? warningEl.textContent : null,
            warningDisplay: pluralStyle ? pluralStyle.display : null,
          };
          let guard = 0;
          while (rows().length > 0 && guard < 40) {
            if (!clickRemove(rows()[0])) break;
            guard += 1;
          }
          return JSON.stringify({
            first, recordingIdle, recordingGuard, afterRemove, refilled, overflowed, plural,
            cleaned: rows().length,
          });
        })()`));
        record(
          'form: an eleventh file is not added and the alert says so',
          ceiling.first.rows === 10
            && /1 file was not added/.test(ceiling.first.warning || '')
            && /including a recording/.test(ceiling.first.note)
            && !/not added/.test(ceiling.first.note),
          JSON.stringify(ceiling.first),
        );
        record(
          'form: the skipped-files alert is scrolled into view',
          ceiling.first.warningVisible === true,
          String(ceiling.first.warningVisible),
        );
        record(
          'form: skipped files are a red alert, not a grey hint',
          ceiling.first.warningRole === 'alert'
            && ceiling.first.warningDisplay === 'block'
            && ceiling.first.warningColor === 'rgb(191, 38, 0)'
            && ceiling.first.warningBackground === 'rgb(255, 235, 230)',
          JSON.stringify({
            role: ceiling.first.warningRole,
            display: ceiling.first.warningDisplay,
            color: ceiling.first.warningColor,
            background: ceiling.first.warningBackground,
          }),
        );
        record(
          'form: an empty alert is hidden so nothing is announced',
          ceiling.first.emptyAlert.present === true
            && ceiling.first.emptyAlert.role === 'alert'
            && ceiling.first.emptyAlert.display === 'none'
            && ceiling.first.emptyAlert.hidden === true
            && ceiling.first.emptyAlert.text === '',
          JSON.stringify(ceiling.first.emptyAlert),
        );
        record(
          'form: the alert sits between the list and the note, above the actions',
          typeof ceiling.first.order.listBottom === 'number'
            && typeof ceiling.first.order.warningTop === 'number'
            && typeof ceiling.first.order.noteTop === 'number'
            && typeof ceiling.first.order.actionsTop === 'number'
            && ceiling.first.order.listBottom <= ceiling.first.order.warningTop
            && ceiling.first.order.warningBottom <= ceiling.first.order.noteTop
            && ceiling.first.order.noteBottom <= ceiling.first.order.actionsTop,
          JSON.stringify(ceiling.first.order),
        );
        record(
          'form: the attach control stops at the ceiling',
          ceiling.first.attachDisabled === true,
          String(ceiling.first.attachDisabled),
        );
        // W1: removal must only be offered for evidence that exists. The clip
        // half of the same rule is asserted below at the ceiling.
        record(
          'form: Remove recording is hidden while no clip exists',
          ceiling.first.noClipRemoveHidden === true,
          String(ceiling.first.noClipRemoveHidden),
        );
        record(
          'form: at the ceiling the record control is disabled with no clip',
          ceiling.recordingIdle.disabled === true
            && ceiling.recordingIdle.label === 'Record screen'
            && ceiling.recordingIdle.status === ''
            && ceiling.recordingIdle.removeHidden === true
            && ceiling.recordingIdle.previewHidden === true,
          JSON.stringify(ceiling.recordingIdle),
        );
        record(
          'form: recording at the ceiling is refused, not started',
          /At most 10 files can be attached/.test(ceiling.recordingGuard.error || '')
            && /Remove a file first/.test(ceiling.recordingGuard.error || '')
            && ceiling.recordingGuard.label === 'Record screen'
            && ceiling.recordingGuard.status === ''
            && ceiling.recordingGuard.previewHidden === true,
          JSON.stringify(ceiling.recordingGuard),
        );
        record(
          'form: every selected file can be removed, freeing the slot',
          ceiling.first.removes === 10
            && ceiling.afterRemove.removed === true
            && ceiling.afterRemove.rows === 9
            && ceiling.afterRemove.attachDisabled === false
            && ceiling.afterRemove.warningPresent === true
            && ceiling.afterRemove.warningHidden === true
            && ceiling.afterRemove.warningDisplay === 'none'
            && ceiling.afterRemove.warningText === '',
          JSON.stringify(ceiling.afterRemove),
        );
        record(
          'form: the freed slot takes a new selection up to the ceiling',
          ceiling.refilled.rows === 10
            && ceiling.refilled.attachDisabled === true
            && !/not added/.test(ceiling.refilled.note)
            && ceiling.refilled.warningHidden === true
            && ceiling.refilled.warningDisplay === 'none'
            && ceiling.refilled.warningText === '',
          JSON.stringify(ceiling.refilled),
        );
        record(
          'form: a fresh overflow after a fit raises the alert again',
          ceiling.overflowed.rows === 10
            && ceiling.overflowed.attachDisabled === true
            && /1 file was not added/.test(ceiling.overflowed.warning || '')
            && ceiling.overflowed.warningDisplay === 'block',
          JSON.stringify(ceiling.overflowed),
        );
        record(
          'form: a larger over-selection reports the plural count',
          ceiling.plural.rows === 10
            && /2 files were not added/.test(ceiling.plural.warning || '')
            && ceiling.plural.warningDisplay === 'block',
          JSON.stringify(ceiling.plural),
        );
        // D102 splits the refusal sentence by reason: files dropped by a
        // selection say "not added — up to 10 can be attached", files evicted
        // by a clip say "removed to make room for the recording". Only the
        // selection sentence is reachable here (a clip needs a real
        // getDisplayMedia capture and a user gesture, see the note above), so
        // this pins the exact selection wording and the recording sentence
        // stays inspection-only in src/bookmarklet/form.js (skippedReason).
        record(
          'form: the not-added alert names the count, reason and ceiling exactly',
          ceiling.first.warning === '1 file was not added — up to 10 can be attached.'
            && ceiling.plural.warning === '2 files were not added — up to 10 can be attached.',
          JSON.stringify({ first: ceiling.first.warning, plural: ceiling.plural.warning }),
        );
        record(
          'form: the ceiling probe leaves the form empty',
          ceiling.cleaned === 0,
          String(ceiling.cleaned),
        );

        const typeReady = await waitFor(() => page.evaluate(`(() => {
          const select = document.getElementById('jiratack-issue-type');
          return select && !select.disabled && select.value ? true : null;
        })()`), { timeout: 8000 });
        record('form: issue types resolve', typeReady === true, String(typeReady));

        // The preview capture must never hide the reviewer's UI. Sampling the
        // computed visibility of the sidebar cannot catch a synchronous render,
        // so watch the overlay's style mutations and count hidden states.
        await page.evaluate(`(() => {
          window.__jiratackSidebarHides = 0;
          const overlay = document.getElementById('jiratack-overlay');
          const sidebar = document.getElementById('jiratack-sidebar');
          if (!overlay || !sidebar) return;
          const observer = new MutationObserver(() => {
            if (window.getComputedStyle(sidebar).visibility === 'hidden') {
              window.__jiratackSidebarHides += 1;
            }
          });
          observer.observe(overlay, { attributes: true, subtree: true, attributeFilter: ['style'] });
          window.__jiratackSidebarObserver = observer;
        })()`);

        // A slow Jira is the case the reviewer feels: the form must close before
        // the response, not after it.
        servers.state.createDelayMs = 900;
        servers.state.lastCreate = null;
        // Counted from here, because earlier fixtures have already uploaded
        // screenshots through the same action.
        const uploadBeginsAtSubmit = servers.state.calls
          .filter((call) => call === 'beginScreenshotUpload').length;

        await page.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          modifiers: 4,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
        await page.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          modifiers: 4,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });

        await sleep(200);
        const duringSave = JSON.parse(await page.evaluate(`JSON.stringify({
          form: !!document.querySelector('.jiratack-new-ticket-form .jiratack-form'),
          pending: !!document.querySelector('.jiratack-ticket-pending'),
          pendingKey: (document.querySelector('.jiratack-pending-key') || {}).textContent || null,
          pendingChip: (document.querySelector('.jiratack-pending-chip') || {}).textContent || null,
        })`));
        record(
          'save: the form closes before Jira answers',
          duringSave.form === false && servers.state.lastCreate === null,
          `form=${duringSave.form} answered=${servers.state.lastCreate !== null}`,
        );
        record(
          'save: the pin shows a pending card while it saves',
          duringSave.pending === true
            && duringSave.pendingKey === 'Saving…'
            && duringSave.pendingChip === 'Saving…',
          JSON.stringify(duringSave),
        );

        const created = await waitFor(() => servers.state.lastCreate, { timeout: 20000 });
        servers.state.createDelayMs = 0;

        const afterSave = JSON.parse(await page.evaluate(`JSON.stringify({
          pending: !!document.querySelector('.jiratack-ticket-pending'),
          real: !!document.querySelector('.jiratack-ticket-card[data-key="TEST-9"]'),
        })`));
        record(
          'save: the pending card becomes the ticket',
          afterSave.pending === false && afterSave.real === true,
          JSON.stringify(afterSave),
        );

        const firstCard = await page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-ticket-card');
          return card ? card.dataset.key || null : null;
        })()`);
        record(
          'sidebar: the newest ticket is at the top',
          firstCard === 'TEST-9',
          `first=${firstCard}`,
        );
        record(
          'form: create carries a canvas preview when the canvas has none',
          Boolean(created)
            && typeof created.canvasThumbnail === 'string'
            && created.canvasThumbnail.indexOf('data:image/jpeg') === 0,
          created && created.canvasThumbnail
            ? `${created.canvasThumbnail.length} chars`
            : `no thumbnail (note=${created && created.canvasThumbnailNote}, shot=${Boolean(created && created.screenshotUploadId)})`,
        );
        record(
          'form: Cmd/Ctrl+Enter creates the ticket',
          Boolean(created) && created.summary === 'MVP bug',
          created ? String(created.summary) : 'no call',
        );
        // The ceiling probe must hand the next create an empty form: a leftover
        // file is read and uploaded through the same begin/chunk actions as the
        // screenshot, so left in place it would add one upload begin per file.
        const probeUploadBegins = servers.state.calls
          .filter((call) => call === 'beginScreenshotUpload').length - uploadBeginsAtSubmit;
        record(
          'form: the ceiling probe leaves nothing to upload with the create',
          Boolean(created) && probeUploadBegins === 1,
          `${probeUploadBegins} upload begin(s) for the screenshot alone`,
        );

        const sidebarHides = await page.evaluate(`(() => {
          if (window.__jiratackSidebarObserver) window.__jiratackSidebarObserver.disconnect();
          return window.__jiratackSidebarHides || 0;
        })()`);
        record(
          'form: the sidebar is never hidden while the preview is captured',
          sidebarHides === 0,
          `${sidebarHides} hidden state(s)`,
        );
        // The raster excludes JiraTack chrome by ignoring the overlay subtree
        // (D61): any chrome node mounted outside it would leak into the card
        // preview and the ticket evidence.
        const chromeOutside = await page.evaluate(`(() => {
          const out = [];
          document.querySelectorAll('[id^="jiratack-"]').forEach((el) => {
            if (/^(STYLE|SCRIPT|LINK|META)$/.test(el.tagName || '')) return;
            if (el.id === 'jiratack-overlay' || el.id === 'jiratack-viewport-bar') return;
            if (el.closest && el.closest('#jiratack-overlay')) return;
            out.push(el.id);
          });
          return out;
        })()`);
        record(
          'chrome: all JiraTack nodes live under the ignored overlay',
          Array.isArray(chromeOutside) && chromeOutside.length === 0,
          Array.isArray(chromeOutside) ? (chromeOutside.join(',') || 'none outside') : 'no result',
        );
        record(
          'form: create carries project, type, assignee, parent and screenshot',
          Boolean(created)
            && created.projectKey === 'TEST'
            && Boolean(created.issueTypeId)
            && created.assigneeAccountId === 'fixture-account-9'
            && created.parentKey === 'TEST-100'
            && Boolean(created.screenshotUploadId),
          created
            ? `project=${created.projectKey} type=${created.issueTypeId} assignee=${created.assigneeAccountId} parent=${created.parentKey} shot=${Boolean(created.screenshotUploadId)}`
            : 'no call',
        );

        const restored = await waitFor(() => page.evaluate(`(() => {
          const form = document.querySelector('.jiratack-new-ticket-form .jiratack-form');
          const filter = document.querySelector('.jiratack-filter-toggle');
          return !form && filter ? true : null;
        })()`), { timeout: 15000 });
        record('form: creating returns the sidebar to browsing', restored === true, String(restored));
      }

      if (fixture.path === '/text') {
        const clickAt = async (spot) => {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: spot.x, y: spot.y, button: 'none', buttons: 0,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: spot.x, y: spot.y, button: 'left', clickCount: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: spot.x, y: spot.y, button: 'left', clickCount: 1,
          });
        };
        const pointFor = async (selector) => JSON.parse(await page.evaluate(`(() => {
          const el = document.querySelector('${selector}');
          if (!el) return JSON.stringify({ ok: false });
          const r = el.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          });
        })()`));

        const baseline = await page.evaluate("document.getElementById('copy').textContent");

        // No Text change mode: selecting text is the whole entry point.
        const hasTextMode = await page.evaluate(
          "!!document.querySelector('.jiratack-mode-btn[data-mode=\"text\"]')",
        );
        record('text: there is no Text change mode', hasTextMode === false, String(hasTextMode));

        // A real mouse drag, not a synthetic selection: the pill must survive
        // the native selectionchange that fires on mouse release.
        const selectionPoints = JSON.parse(await page.evaluate(`(() => {
          const copy = document.getElementById('copy');
          const node = copy && copy.firstChild;
          if (!node) return JSON.stringify({ ok: false });
          const range = document.createRange();
          range.setStart(node, 0);
          range.setEnd(node, 'Original'.length);
          const rects = Array.from(range.getClientRects())
            .filter((rect) => rect.width > 1 && rect.height > 1);
          if (rects.length === 0) return JSON.stringify({ ok: false });
          const first = rects[0];
          const last = rects[rects.length - 1];
          return JSON.stringify({
            ok: true,
            startX: Math.round(first.left + 1),
            startY: Math.round(first.top + first.height / 2),
            endX: Math.round(last.right - 1),
            endY: Math.round(last.top + last.height / 2),
          });
        })()`));

        if (selectionPoints.ok) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: selectionPoints.startX,
            y: selectionPoints.startY,
            button: 'none',
            buttons: 0,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: selectionPoints.startX,
            y: selectionPoints.startY,
            button: 'left',
            clickCount: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: selectionPoints.startX + 3,
            y: selectionPoints.startY,
            button: 'left',
            buttons: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: selectionPoints.endX,
            y: selectionPoints.endY,
            button: 'left',
            buttons: 1,
          });
        }

        const duringDrag = await page.evaluate(`(() => {
          const el = document.querySelector('.jiratack-suggest-pill');
          return el ? el.style.display !== 'none' : false;
        })()`);
        record('text: the pill waits for the mouse release', duringDrag === false, String(duringDrag));

        if (selectionPoints.ok) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: selectionPoints.endX,
            y: selectionPoints.endY,
            button: 'left',
            clickCount: 1,
          });
        }

        const pill = await waitFor(() => page.evaluate(`(() => {
          const el = document.querySelector('.jiratack-suggest-pill');
          return el && el.style.display !== 'none' ? true : null;
        })()`), { timeout: 6000 });
        record('text: a mouse selection shows the Suggest edit pill after release', pill === true, String(pill));

        const pillPoint = await pointFor('.jiratack-suggest-pill');
        if (pillPoint.ok) await clickAt(pillPoint);

        const popoverAppeared = await waitFor(() => page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="text"]');
          return card ? true : null;
        })()`), { timeout: 20000 });
        record('text: the pill opens the replacement popover', popoverAppeared === true, String(popoverAppeared));

        const shape = JSON.parse(await page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="text"]');
          return JSON.stringify({
            title: card && card.querySelector('.jiratack-capture-title')
              ? card.querySelector('.jiratack-capture-title').textContent
              : null,
            original: card && card.querySelector('.jiratack-capture-original')
              ? card.querySelector('.jiratack-capture-original').textContent
              : null,
            placeholder: card && card.querySelector('textarea')
              ? card.querySelector('textarea').placeholder
              : null,
            fieldLabel: card && card.querySelector('.jiratack-capture-field .jiratack-field-label')
              ? card.querySelector('.jiratack-capture-field .jiratack-field-label').textContent
              : null,
            switchLabel: card && card.querySelector('.jiratack-switch')
              ? card.querySelector('.jiratack-switch').textContent
              : null,
            actions: card
              ? Array.from(card.querySelectorAll('.jiratack-capture-actions button')).map((b) => b.textContent)
              : [],
          });
        })()`));
        record('text: the popover quotes the selection', shape.original === 'Original', String(shape.original));
        record(
          'text: the popover asks for suggested text',
          shape.placeholder === 'What should it say instead?' && shape.fieldLabel === 'Suggested text',
          JSON.stringify({ placeholder: shape.placeholder, field: shape.fieldLabel }),
        );
        record(
          'text: View on page lives in the popover',
          /View on page/.test(shape.switchLabel || ''),
          String(shape.switchLabel),
        );
        record(
          'text: Create ticket is the popover action',
          shape.actions[0] === 'Create ticket',
          JSON.stringify(shape.actions),
        );

        await page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="text"]');
          const input = card && card.querySelector('textarea');
          if (!input) return;
          input.value = 'Updated';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);

        const popoverSwitch = await pointFor('.jiratack-capture-popover[data-kind="text"] .jiratack-switch');
        const popoverSwitchInitial = await page.evaluate(
          "document.querySelector('.jiratack-capture-popover[data-kind=\"text\"] .jiratack-switch').getAttribute('aria-checked')",
        );
        record(
          'text: the popover preview switch is off by default',
          popoverSwitchInitial === 'false',
          String(popoverSwitchInitial),
        );

        if (popoverSwitch.ok) await clickAt(popoverSwitch);
        await sleep(200);
        const preview = JSON.parse(await page.evaluate(`(() => {
          const original = document.querySelector('.jiratack-text-preview-original');
          const replacement = document.querySelector('.jiratack-text-preview-replacement');
          const copy = document.getElementById('copy');
          return JSON.stringify({
            originalText: original ? original.textContent : null,
            replacementText: replacement ? replacement.textContent : null,
            originalDecoration: original ? getComputedStyle(original).textDecorationLine : null,
            originalColor: original ? getComputedStyle(original).color : null,
            replacementColor: replacement ? getComputedStyle(replacement).color : null,
            replacementDecoration: replacement ? getComputedStyle(replacement).textDecorationLine : null,
            replacementStyle: replacement ? getComputedStyle(replacement).textDecorationStyle : null,
            copyText: copy ? copy.textContent : null,
            bubble: !!document.querySelector('.jiratack-text-preview-bubble'),
            pendingPin: (() => {
              const el = document.querySelector('.jiratack-pin-pending');
              return el ? getComputedStyle(el).display : null;
            })(),
            checked: document.querySelector('.jiratack-capture-popover[data-kind="text"] .jiratack-switch')
              ? document.querySelector('.jiratack-capture-popover[data-kind="text"] .jiratack-switch').getAttribute('aria-checked')
              : null,
          });
        })()`));
        record(
          'text: preview replaces the original instead of striking it',
          preview.originalText === null
            && preview.replacementText === 'Updated'
            && preview.bubble === false,
          JSON.stringify(preview),
        );
        record(
          'text: the replacement is green with a dotted underline',
          preview.replacementColor === 'rgb(0, 102, 68)'
            && String(preview.replacementDecoration).includes('underline')
            && preview.replacementStyle === 'dotted',
          JSON.stringify({
            color: preview.replacementColor,
            decoration: preview.replacementDecoration,
            style: preview.replacementStyle,
          }),
        );
        record(
          'text: the page reads as the proposed text',
          preview.replacementText === 'Updated'
            && String(preview.copyText).startsWith('Updated headline'),
          JSON.stringify(preview.copyText),
        );
        record(
          'text: the popover switch reflects the preview',
          preview.checked === 'true',
          String(preview.checked),
        );
        record(
          'text: the pending pin is hidden while the popover preview is on',
          preview.pendingPin === 'none',
          String(preview.pendingPin),
        );

        if (popoverSwitch.ok) await clickAt(popoverSwitch);
        await sleep(200);
        const hidden = JSON.parse(await page.evaluate(`(() => JSON.stringify({
          copyText: document.getElementById('copy').textContent,
          spans: document.querySelectorAll('.jiratack-text-preview').length,
          pendingPin: (() => {
            const el = document.querySelector('.jiratack-pin-pending');
            return el ? getComputedStyle(el).display : null;
          })(),
          checked: document.querySelector('.jiratack-capture-popover[data-kind="text"] .jiratack-switch')
            ? document.querySelector('.jiratack-capture-popover[data-kind="text"] .jiratack-switch').getAttribute('aria-checked')
            : null,
        }))()`));
        record(
          'text: hiding the popover preview restores the page',
          hidden.copyText === baseline && hidden.spans === 0 && hidden.checked === 'false',
          JSON.stringify(hidden),
        );
        record(
          'text: the pending pin returns when the popover preview is off',
          hidden.pendingPin !== 'none',
          String(hidden.pendingPin),
        );

        const addPoint = await pointFor('.jiratack-capture-popover[data-kind="text"] .jiratack-capture-actions .jiratack-button-primary');
        // Hold the capture open so the wait is observable. The tab capture
        // hides the composer; the sidebar skeleton must still be on screen.
        await page.evaluate('window.__jtCaptureDelayMs = 1500');
        if (addPoint.ok) await clickAt(addPoint);
        await sleep(300);
        const interstitial = JSON.parse(await page.evaluate(`(() => {
          const layer = document.querySelector('.jiratack-capture-interstitial');
          const line = layer ? layer.querySelector('.jiratack-interstitial-line') : null;
          const sidebar = document.getElementById('jiratack-sidebar');
          const rect = layer ? layer.getBoundingClientRect() : null;
          return JSON.stringify({
            present: !!layer,
            visible: !!(layer && rect && rect.width > 0 && getComputedStyle(layer).display !== 'none'),
            inSidebar: !!(layer && sidebar && sidebar.contains(layer)),
            animation: line ? getComputedStyle(line).animationName : null,
            label: layer ? layer.textContent : null,
          });
        })()`));
        record(
          'text: Add shows a ticket skeleton while the capture runs',
          interstitial.present === true
            && interstitial.visible === true
            && interstitial.inSidebar === true
            && /Preparing ticket/.test(interstitial.label || '')
            && interstitial.animation !== 'none',
          JSON.stringify(interstitial),
        );

        const opened = await waitFor(
          () => page.evaluate("!!document.querySelector('.jiratack-new-ticket-form .jiratack-form')"),
          { timeout: 20000 },
        );
        record('text: Create ticket opens the sidebar', opened === true, String(opened));
        const interstitialGone = await page.evaluate(
          "!document.querySelector('.jiratack-capture-interstitial')",
        );
        record(
          'text: the skeleton is replaced by the form',
          opened === true && interstitialGone === true,
          String(interstitialGone),
        );
        await page.evaluate('window.__jtCaptureDelayMs = 0');

        const layout = JSON.parse(await page.evaluate(`(() => {
          const rect = (selector) => {
            const el = document.querySelector(selector);
            return el ? el.getBoundingClientRect() : null;
          };
          const pair = rect('.jiratack-textchange');
          const summary = rect('#jiratack-summary');
          const description = rect('#jiratack-description');
          const title = rect('.jiratack-textchange-title');
          const toggle = rect('.jiratack-textchange-toggle');
          const edit = rect('.jiratack-textchange-edit');
          const track = rect('.jiratack-textchange-toggle .jiratack-switch-track');
          const pairEl = document.querySelector('.jiratack-textchange-pair');
          const originalEl = document.querySelector('.jiratack-textchange-original');
          const pairStyle = pairEl ? getComputedStyle(pairEl) : null;
          const originalStyle = originalEl ? getComputedStyle(originalEl) : null;
          const sectionTitles = Array.from(document.querySelectorAll('.jiratack-form-section .jiratack-section-title'))
            .map((el) => el.textContent);
          return JSON.stringify({
            hasPair: !!pair,
            pairTop: pair ? Math.round(pair.top) : null,
            pairBottom: pair ? Math.round(pair.bottom) : null,
            summaryBottom: summary ? Math.round(summary.bottom) : null,
            descriptionTop: description ? Math.round(description.top) : null,
            original: document.querySelector('.jiratack-textchange-original')
              ? document.querySelector('.jiratack-textchange-original').textContent
              : null,
            suggested: document.querySelector('.jiratack-textchange-suggested')
              ? document.querySelector('.jiratack-textchange-suggested').textContent
              : null,
            edit: document.querySelector('.jiratack-textchange-edit')
              ? document.querySelector('.jiratack-textchange-edit').textContent
              : null,
            titleText: document.querySelector('.jiratack-textchange-title')
              ? document.querySelector('.jiratack-textchange-title').textContent
              : null,
            toggleText: document.querySelector('.jiratack-textchange-toggle')
              ? document.querySelector('.jiratack-textchange-toggle').textContent
              : null,
            hasContentTitle: sectionTitles.includes('Content'),
            titleLeft: title ? Math.round(title.left) : null,
            toggleLeft: toggle ? Math.round(toggle.left) : null,
            toggleRight: toggle ? Math.round(toggle.right) : null,
            editLeft: edit ? Math.round(edit.left) : null,
            cardLeft: pair ? Math.round(pair.left) : null,
            cardRight: pair ? Math.round(pair.right) : null,
            trackWidth: track ? Math.round(track.width) : null,
            pairWhiteSpace: pairStyle ? pairStyle.whiteSpace : null,
            pairTextOverflow: originalStyle ? originalStyle.textOverflow : null,
            switchExists: !!document.querySelector('.jiratack-textchange-toggle'),
            switchChecked: document.querySelector('.jiratack-textchange-toggle')
              ? document.querySelector('.jiratack-textchange-toggle').getAttribute('aria-checked')
              : null,
            summaryValue: document.getElementById('jiratack-summary')
              ? document.getElementById('jiratack-summary').value
              : null,
            counter: document.querySelector('.jiratack-counter')
              ? document.querySelector('.jiratack-counter').textContent
              : null,
            assigneeValue: document.getElementById('jiratack-assignee')
              ? document.getElementById('jiratack-assignee').value
              : null,
            activeId: document.activeElement ? document.activeElement.id || null : null,
            attachButtons: document.querySelectorAll('.jiratack-attach-row .jiratack-button').length,
            hasOldEditor: !!document.querySelector('.jiratack-textedit'),
            hasPopover: !!document.querySelector('.jiratack-capture-popover'),
          });
        })()`));

        record('text: the sidebar shows a compact text-change pair', layout.hasPair === true, String(layout.hasPair));
        record(
          'text: the pair shows Original → Suggested',
          layout.original === 'Original' && layout.suggested === 'Updated',
          `${layout.original} -> ${layout.suggested}`,
        );
        record(
          'text: the text-change card has no CONTENT wrapper',
          layout.hasContentTitle === false && layout.hasPair === true,
          JSON.stringify({ content: layout.hasContentTitle, pair: layout.hasPair }),
        );
        record(
          'text: the card top line is title, toggle, Edit',
          layout.titleText === 'Text change'
            && /View on page/.test(layout.toggleText || '')
            && layout.edit === 'Edit'
            && layout.titleLeft < layout.toggleLeft
            && layout.toggleRight < layout.editLeft,
          JSON.stringify(layout),
        );
        record(
          'text: the view toggle is larger and centered',
          layout.trackWidth >= 38
            && Math.abs(
              (layout.toggleLeft + layout.toggleRight) / 2
              - (layout.cardLeft + layout.cardRight) / 2,
            ) <= 20,
          JSON.stringify({
            track: layout.trackWidth,
            card: [layout.cardLeft, layout.cardRight],
            toggle: [layout.toggleLeft, layout.toggleRight],
          }),
        );
        record(
          'text: the pair wraps instead of truncating',
          layout.pairWhiteSpace === 'normal' && layout.pairTextOverflow !== 'ellipsis',
          JSON.stringify({ whiteSpace: layout.pairWhiteSpace, textOverflow: layout.pairTextOverflow }),
        );
        record('text: Edit is offered beside the pair', layout.edit === 'Edit', String(layout.edit));
        record(
          'text: View on page is offered in the form too',
          layout.switchExists === true && layout.switchChecked === 'false',
          JSON.stringify({ exists: layout.switchExists, checked: layout.switchChecked }),
        );
        record(
          'text: the pair sits between summary and description',
          layout.summaryBottom !== null
            && layout.pairTop !== null
            && layout.descriptionTop !== null
            && layout.pairTop >= layout.summaryBottom
            && layout.pairBottom <= layout.descriptionTop,
          JSON.stringify(layout),
        );
        record(
          'text: the summary is prefilled and visible',
          layout.summaryValue === 'Text change: Original' && layout.counter === '21/215',
          `${layout.summaryValue} ${layout.counter}`,
        );
        record(
          'text: Assignee leads and defaults from the previous ticket',
          layout.activeId === 'jiratack-assignee' && layout.assigneeValue === 'Previous Assignee',
          `active=${layout.activeId}, assignee=${layout.assigneeValue}`,
        );
        record('text: the old large editor is gone', layout.hasOldEditor === false, String(layout.hasOldEditor));
        record(
          'text: the composer is gone once the sidebar opens',
          layout.hasPopover === false,
          String(layout.hasPopover),
        );
        record('text: attach/record row is still present', layout.attachButtons === 2, String(layout.attachButtons));

        // The sidebar's sticky action bar can cover the lower content on a
        // short viewport; bring the pair into the open before clicking it.
        await page.evaluate(
          "document.querySelector('.jiratack-textchange').scrollIntoView({ block: 'center' })",
        );
        await sleep(150);

        const formSwitch = await pointFor('.jiratack-textchange-toggle');
        if (formSwitch.ok) await clickAt(formSwitch);
        await sleep(200);
        const formPreview = JSON.parse(await page.evaluate(`(() => JSON.stringify({
          original: document.querySelector('.jiratack-text-preview-original')
            ? document.querySelector('.jiratack-text-preview-original').textContent
            : null,
          replacement: document.querySelector('.jiratack-text-preview-replacement')
            ? document.querySelector('.jiratack-text-preview-replacement').textContent
            : null,
          checked: document.querySelector('.jiratack-textchange-toggle')
            ? document.querySelector('.jiratack-textchange-toggle').getAttribute('aria-checked')
            : null,
          pendingPin: (() => {
            const el = document.querySelector('.jiratack-pin-pending');
            return el ? getComputedStyle(el).display : null;
          })(),
        }))()`));
        record(
          'text: the form switch previews the replacement',
          formPreview.original === null
            && formPreview.replacement === 'Updated'
            && formPreview.checked === 'true',
          JSON.stringify(formPreview),
        );
        record(
          'text: the pending pin is hidden while the form preview is on',
          formPreview.pendingPin === 'none',
          String(formPreview.pendingPin),
        );

        if (formSwitch.ok) await clickAt(formSwitch);
        await sleep(200);

        // Simulate a framework re-render: wrapping changes the text node path,
        // so the preview must fall back to locating the phrase again.
        await page.evaluate(`(() => {
          const copy = document.getElementById('copy');
          const text = copy.textContent;
          copy.textContent = '';
          const span = document.createElement('span');
          span.textContent = text;
          copy.appendChild(span);
        })()`);

        if (formSwitch.ok) await clickAt(formSwitch);
        await sleep(200);
        const afterRerender = JSON.parse(await page.evaluate(`(() => JSON.stringify({
          copyText: document.getElementById('copy').textContent,
          original: document.querySelector('.jiratack-text-preview-original')
            ? document.querySelector('.jiratack-text-preview-original').textContent
            : null,
          checked: document.querySelector('.jiratack-textchange-toggle')
            ? document.querySelector('.jiratack-textchange-toggle').getAttribute('aria-checked')
            : null,
          spans: document.querySelectorAll('.jiratack-text-preview').length,
        }))()`));
        record(
          'text: the form preview re-resolves after a page re-render',
          afterRerender.checked === 'true'
            && afterRerender.original === null
            && afterRerender.spans > 0
            && String(afterRerender.copyText).startsWith('Updated headline'),
          JSON.stringify(afterRerender),
        );

        if (formSwitch.ok) await clickAt(formSwitch);
        await sleep(200);
        const hiddenAgain = JSON.parse(await page.evaluate(`(() => JSON.stringify({
          copyText: document.getElementById('copy').textContent,
          spans: document.querySelectorAll('.jiratack-text-preview').length,
          pendingPin: (() => {
            const el = document.querySelector('.jiratack-pin-pending');
            return el ? getComputedStyle(el).display : null;
          })(),
        }))()`));
        record(
          'text: the form switch restores the page',
          hiddenAgain.copyText === baseline && hiddenAgain.spans === 0,
          JSON.stringify(hiddenAgain),
        );
        record(
          'text: the pending pin returns when the form preview is off',
          hiddenAgain.pendingPin !== 'none',
          String(hiddenAgain.pendingPin),
        );

        // Edit round-trip: the pair reopens the composer with Save.
        await page.evaluate(
          "document.querySelector('.jiratack-textchange').scrollIntoView({ block: 'center' })",
        );
        await sleep(150);
        const editPoint = await pointFor('.jiratack-textchange-edit');
        if (editPoint.ok) await clickAt(editPoint);
        const editOpened = await waitFor(() => page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="text"]');
          const save = card && card.querySelector('.jiratack-capture-actions .jiratack-button-primary');
          return card && save && save.textContent === 'Save' ? true : null;
        })()`), { timeout: 6000 });
        record('text: Edit reopens the composer with Save', editOpened === true, String(editOpened));

        await page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="text"]');
          const input = card && card.querySelector('textarea');
          if (!input) return;
          input.value = 'Updated again';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        const savePoint = await pointFor('.jiratack-capture-popover[data-kind="text"] .jiratack-capture-actions .jiratack-button-primary');
        if (savePoint.ok) await clickAt(savePoint);
        await sleep(300);
        const edited = JSON.parse(await page.evaluate(`(() => JSON.stringify({
          popoverGone: !document.querySelector('.jiratack-capture-popover[data-kind="text"]'),
          suggested: document.querySelector('.jiratack-textchange-suggested')
            ? document.querySelector('.jiratack-textchange-suggested').textContent
            : null,
        }))()`));
        record(
          'text: saving the edit updates the pair',
          edited.popoverGone === true && edited.suggested === 'Updated again',
          JSON.stringify(edited),
        );

        const typeReady = await waitFor(() => page.evaluate(`(() => {
          const select = document.getElementById('jiratack-issue-type');
          return select && !select.disabled && select.value ? true : null;
        })()`), { timeout: 8000 });
        record('text: issue types resolve for the create', typeReady === true, String(typeReady));

        servers.state.lastCreate = null;

        // A failed background save must reopen the form with the draft intact.
        servers.state.createFailuresLeft = 1;
        servers.state.createDelayMs = 400;
        await page.evaluate("document.querySelector('.jiratack-form-actions .jiratack-button-primary').scrollIntoView({ block: 'nearest' })");
        let createPoint = await pointFor('.jiratack-form-actions .jiratack-button-primary');
        if (createPoint.ok) await clickAt(createPoint);

        const reopened = await waitFor(() => page.evaluate(`(() => {
          const form = document.querySelector('.jiratack-new-ticket-form .jiratack-form');
          if (!form) return null;
          const summary = document.getElementById('jiratack-summary');
          const error = document.querySelector('.jiratack-form-error');
          let errorVisible = false;
          if (error && error.offsetParent !== null) {
            const er = error.getBoundingClientRect();
            const fr = form.getBoundingClientRect();
            // The sticky action bar covers the bottom of the scrollport, so
            // "inside the form" is not "readable": measure against the bar.
            const bar = document.querySelector('.jiratack-form-actions');
            const br = bar ? bar.getBoundingClientRect() : null;
            const readableBottom = br ? Math.min(fr.bottom, br.top) : fr.bottom;
            // The other sticky bar occludes the top the same way.
            const head = document.querySelector('.jiratack-form-top');
            const hr = head ? head.getBoundingClientRect() : null;
            const readableTop = hr ? Math.max(fr.top, hr.bottom) : fr.top;
            const hit = document.elementFromPoint(
              Math.round(er.left + er.width / 2),
              Math.round(er.top + er.height / 2),
            );
            errorVisible = er.top >= readableTop - 1
              && er.bottom <= readableBottom + 1
              && Boolean(hit && (hit === error || error.contains(hit)));
          }
          return summary && summary.value ? JSON.stringify({
            summary: summary.value,
            error: (error && error.textContent) || null,
            pending: !!document.querySelector('.jiratack-ticket-pending'),
            errorVisible,
          }) : null;
        })()`), { timeout: 15000 });
        const reopenedState = reopened ? JSON.parse(reopened) : null;
        record(
          'save: a failed save reopens the form with the draft',
          Boolean(reopenedState)
            && reopenedState.summary === 'Text change: Original'
            && /Simulated Jira outage/.test(reopenedState.error || '')
            && reopenedState.pending === false,
          JSON.stringify(reopenedState),
        );
        record(
          'save: the reopened error is scrolled into view',
          Boolean(reopenedState) && reopenedState.errorVisible === true,
          JSON.stringify({ visible: reopenedState && reopenedState.errorVisible }),
        );

        servers.state.createDelayMs = 0;
        await page.evaluate("document.querySelector('.jiratack-form-actions .jiratack-button-primary').scrollIntoView({ block: 'nearest' })");
        createPoint = await pointFor('.jiratack-form-actions .jiratack-button-primary');
        if (createPoint.ok) await clickAt(createPoint);
        const created = await waitFor(() => servers.state.lastCreate, { timeout: 20000 });
        record(
          'text: create stores the edited text change',
          Boolean(created)
            && created.textChange
            && created.textChange.original === 'Original'
            && created.textChange.suggested === 'Updated again',
          created ? JSON.stringify(created.textChange) : 'no call',
        );
        record(
          'text: create carries the assignee and parent defaults',
          Boolean(created)
            && created.assigneeAccountId === 'fixture-account-9'
            && created.parentKey === 'TEST-100',
          created ? `assignee=${created.assigneeAccountId} parent=${created.parentKey}` : 'no call',
        );

        const cardAppeared = await waitFor(() => page.evaluate(`(() => {
          const el = document.querySelector('.jiratack-ticket-card[data-key="TEST-9"] .jiratack-textchange-switch');
          return el ? true : null;
        })()`), { timeout: 15000 });
        record('text: the created ticket shows the text-change switch', cardAppeared === true, String(cardAppeared));

        const pair = await page.evaluate(`(() => {
          const el = document.querySelector('.jiratack-ticket-card[data-key="TEST-9"] .jiratack-ticket-textchange-pair');
          return el ? el.textContent : null;
        })()`);
        record(
          'text: the card shows Original → Suggested',
          Boolean(pair) && pair.includes('Original') && pair.includes('Updated again'),
          String(pair),
        );

        // JS click: the card may sit below the fold after the header version
        // stamp changed the layout; a synthesised mouse click can miss it.
        await page.evaluate("document.querySelector('.jiratack-ticket-card[data-key=\"TEST-9\"] .jiratack-textchange-switch').click()");
        await sleep(200);
        const cardPreview = JSON.parse(await page.evaluate(`(() => JSON.stringify({
          original: document.querySelector('.jiratack-text-preview-original')
            ? document.querySelector('.jiratack-text-preview-original').textContent
            : null,
          replacement: document.querySelector('.jiratack-text-preview-replacement')
            ? document.querySelector('.jiratack-text-preview-replacement').textContent
            : null,
          copyText: document.getElementById('copy').textContent,
          pinDisplay: (() => {
            const el = document.querySelector('.jiratack-pin[data-key="TEST-9"]');
            return el ? getComputedStyle(el).display : null;
          })(),
          checked: document.querySelector('.jiratack-ticket-card[data-key="TEST-9"] .jiratack-textchange-switch')
            ? document.querySelector('.jiratack-ticket-card[data-key="TEST-9"] .jiratack-textchange-switch').getAttribute('aria-checked')
            : null,
        }))()`));
        record(
          'text: the card switch previews the stored change',
          cardPreview.original === null
            && cardPreview.replacement === 'Updated again'
            && cardPreview.checked === 'true'
            && String(cardPreview.copyText).startsWith('Updated again headline'),
          JSON.stringify(cardPreview),
        );
        record(
          'text: the ticket pin is hidden while the card preview is on',
          cardPreview.pinDisplay === 'none',
          String(cardPreview.pinDisplay),
        );

        await page.evaluate("document.querySelector('.jiratack-ticket-card[data-key=\"TEST-9\"] .jiratack-textchange-switch').click()");
        await sleep(200);
        const cardHidden = JSON.parse(await page.evaluate(`(() => JSON.stringify({
          copyText: document.getElementById('copy').textContent,
          spans: document.querySelectorAll('.jiratack-text-preview').length,
          pinDisplay: (() => {
            const el = document.querySelector('.jiratack-pin[data-key="TEST-9"]');
            return el ? getComputedStyle(el).display : null;
          })(),
          checked: document.querySelector('.jiratack-ticket-card[data-key="TEST-9"] .jiratack-textchange-switch')
            ? document.querySelector('.jiratack-ticket-card[data-key="TEST-9"] .jiratack-textchange-switch').getAttribute('aria-checked')
            : null,
        }))()`));
        record(
          'text: the card switch hides the preview',
          cardHidden.copyText === baseline && cardHidden.spans === 0 && cardHidden.checked === 'false',
          JSON.stringify(cardHidden),
        );
        record(
          'text: the ticket pin returns when the card preview is off',
          cardHidden.pinDisplay !== 'none',
          String(cardHidden.pinDisplay),
        );

        // Re-open the overlay: the pair must come back from metadata.
        await page.evaluate('window.__jiratackClose()');
        await sleep(200);
        await page.evaluate(`window.__jiratackInit(${JSON.stringify(pageConfig)})`);
        const cardAfterReload = await waitFor(() => page.evaluate(`(() => {
          const el = document.querySelector('.jiratack-ticket-card[data-key="TEST-9"] .jiratack-textchange-switch');
          return el ? true : null;
        })()`), { timeout: 15000 });
        record('text: the switch survives a reopen from metadata', cardAfterReload === true, String(cardAfterReload));

        await page.evaluate("document.querySelector('.jiratack-ticket-card[data-key=\"TEST-9\"] .jiratack-textchange-switch').click()");
        await sleep(200);
        const reloadPreview = await page.evaluate(
          "!!document.querySelector('.jiratack-text-preview-replacement')",
        );
        record('text: the reopened switch still previews the change', reloadPreview === true, String(reloadPreview));

        // --- New Pin owns the page while armed (D96) -------------------------
        const pressEscape = async () => {
          await page.send('Input.dispatchKeyEvent', {
            type: 'keyDown', key: 'Escape', code: 'Escape',
            windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
          });
          await page.send('Input.dispatchKeyEvent', {
            type: 'keyUp', key: 'Escape', code: 'Escape',
            windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
          });
          await sleep(250);
        };

        // Clear any pill left over from the earlier text-change flow before
        // asserting that the shield itself blocks selection.
        await pressEscape();

        const armed = JSON.parse(await page.evaluate(`(() => {
          const btn = document.querySelector('.jiratack-pinmode-toggle');
          if (!btn) return null;
          const selection = window.getSelection();
          if (selection) selection.removeAllRanges();
          btn.click();
          const shield = document.querySelector('.jiratack-pin-shield');
          const hint = document.querySelector('.jiratack-pinmode-hint');
          return JSON.stringify({
            pressed: btn.getAttribute('aria-pressed'),
            shield: !!shield,
            firstChild: !!(shield && shield.parentElement && shield.parentElement.firstElementChild === shield),
            hint: hint ? hint.textContent : null,
          });
        })()`));
        record('text: New Pin can be armed from the header', armed.pressed === 'true', JSON.stringify(armed));
        record(
          'pin: armed New Pin covers the page with a shield below the sidebar',
          armed.shield === true && armed.firstChild === true,
          JSON.stringify({ shield: armed.shield, firstChild: armed.firstChild }),
        );
        record(
          'pin: the armed hint explains Enter and Esc',
          /press Enter/.test(armed.hint || '') && /Esc cancels/.test(armed.hint || ''),
          String(armed.hint),
        );

        // A page link must receive no click: the shield places a pin instead.
        const linkPoint = await pointFor('#links a[href="/plain"]');
        const pathBefore = await page.evaluate('location.pathname');
        if (linkPoint.ok) await clickAt(linkPoint);
        const linkPin = await waitFor(() => page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="pin"]');
          return card ? true : null;
        })()`), { timeout: 10000 });
        const pathAfter = await page.evaluate('location.pathname');
        record(
          'pin: an armed click on a page link pins it instead of navigating',
          pathBefore === pathAfter && linkPin === true,
          JSON.stringify({ before: pathBefore, after: pathAfter, pin: linkPin }),
        );
        await pressEscape();

        // Enter pins the hovered element without clicking it, so an open
        // custom menu stays open and the option can be targeted.
        const armedForEnter = await page.evaluate(`(() => {
          const btn = document.querySelector('.jiratack-pinmode-toggle');
          if (!btn) return false;
          if (btn.getAttribute('aria-pressed') !== 'true') btn.click();
          return btn.getAttribute('aria-pressed') === 'true';
        })()`);
        const enterPoint = await pointFor('#copy2');
        if (enterPoint.ok) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: enterPoint.x, y: enterPoint.y, button: 'none', buttons: 0,
          });
          await sleep(100);
          await page.send('Input.dispatchKeyEvent', {
            type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r',
            windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
          });
          await page.send('Input.dispatchKeyEvent', {
            type: 'keyUp', key: 'Enter', code: 'Enter',
            windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
          });
        }
        const enterPin = await waitFor(() => page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-capture-popover[data-kind="pin"]');
          return card ? true : null;
        })()`), { timeout: 10000 });
        record(
          'pin: Enter pins the element under the cursor without clicking',
          armedForEnter === true && enterPoint.ok === true && enterPin === true,
          JSON.stringify({ armed: armedForEnter, point: enterPoint.ok, pin: enterPin }),
        );
        await pressEscape();

        // Text selection is a New Pin-off gesture. With the shield up, a drag
        // must not produce a native selection or the Suggest edit pill.
        const rearmed = await page.evaluate(`(() => {
          const btn = document.querySelector('.jiratack-pinmode-toggle');
          if (!btn) return false;
          if (btn.getAttribute('aria-pressed') !== 'true') btn.click();
          const selection = window.getSelection();
          if (selection) selection.removeAllRanges();
          return btn.getAttribute('aria-pressed') === 'true';
        })()`);
        record('pin: New Pin can be re-armed after a capture', rearmed === true, String(rearmed));

        if (rearmed && selectionPoints.ok) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: selectionPoints.startX, y: selectionPoints.startY, button: 'left', clickCount: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: selectionPoints.startX + 3, y: selectionPoints.startY, button: 'left', buttons: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: selectionPoints.endX, y: selectionPoints.endY, button: 'left', buttons: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: selectionPoints.endX, y: selectionPoints.endY, button: 'left', clickCount: 1,
          });
          await sleep(500);
          const selectionState = JSON.parse(await page.evaluate(`(() => {
            const selection = window.getSelection();
            return JSON.stringify({
              selected: selection ? String(selection).trim() : '',
              pill: (() => {
                const el = document.querySelector('.jiratack-suggest-pill');
                return !!(el && el.style.display !== 'none');
              })(),
            });
          })()`));
          record(
            'text: armed New Pin blocks page text selection',
            selectionState.selected === '' && selectionState.pill === false,
            JSON.stringify(selectionState),
          );
          // The release may also have placed a pin; close anything still open.
          await pressEscape();
        } else if (rearmed === true) {
          record('text: armed New Pin blocks page text selection', false, 'selection points missing');
        }

        // Selection still works with New Pin off: the earlier drag proved it,
        // and disarming must hand the page back.
        const disarmed = await page.evaluate(`(() => {
          const btn = document.querySelector('.jiratack-pinmode-toggle');
          if (!btn) return false;
          if (btn.getAttribute('aria-pressed') === 'true') btn.click();
          return btn.getAttribute('aria-pressed') === 'false'
            && !document.querySelector('.jiratack-pin-shield');
        })()`);
        record('pin: disarming removes the shield and hands the page back', disarmed === true, String(disarmed));

        // Regression: a selection containing <br> reports a newline through
        // Selection.toString(), while Range.toString() concatenates the text
        // nodes with nothing between them. The preview must accept that
        // boundary difference, or View on page can never turn on.
        const brSetup = JSON.parse(await page.evaluate(`(() => {
          let p = document.getElementById('br-phrase');
          if (!p) {
            p = document.createElement('p');
            p.id = 'br-phrase';
            p.appendChild(document.createTextNode('Schedule appointments,'));
            p.appendChild(document.createElement('br'));
            p.appendChild(document.createTextNode('view test results and more.'));
            const target = document.getElementById('target');
            if (target && target.parentNode) target.parentNode.insertBefore(p, target);
            else document.body.appendChild(p);
          }
          p.scrollIntoView({ block: 'start' });
          const range = document.createRange();
          range.selectNodeContents(p);
          const rects = Array.from(range.getClientRects())
            .filter((rect) => rect.width > 1 && rect.height > 1);
          if (rects.length === 0) return JSON.stringify({ ok: false });
          const first = rects[0];
          const last = rects[rects.length - 1];
          return JSON.stringify({
            ok: true,
            startX: Math.round(first.left + 1),
            startY: Math.round(first.top + first.height / 2),
            endX: Math.round(last.right - 1),
            endY: Math.round(last.top + last.height / 2),
          });
        })()`));

        if (brSetup.ok) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: brSetup.startX, y: brSetup.startY, button: 'none', buttons: 0,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: brSetup.startX, y: brSetup.startY, button: 'left', clickCount: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: brSetup.startX + 3, y: brSetup.startY, button: 'left', buttons: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: brSetup.endX, y: brSetup.endY, button: 'left', buttons: 1,
          });
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: brSetup.endX, y: brSetup.endY, button: 'left', clickCount: 1,
          });
          const brPill = await waitFor(() => page.evaluate(`(() => {
            const el = document.querySelector('.jiratack-suggest-pill');
            return el && el.style.display !== 'none' ? true : null;
          })()`), { timeout: 6000 });
          record('text: a selection with a line break offers Suggest edit', brPill === true, String(brPill));

          await page.evaluate(`(() => {
            window.__brErrors = [];
            window.addEventListener('error', (event) => window.__brErrors.push(String(event.message || event.error)));
            window.addEventListener('unhandledrejection', (event) => window.__brErrors.push('unhandled: ' + String(event.reason && event.reason.message || event.reason)));
          })()`);
          const brPillPoint = await pointFor('.jiratack-suggest-pill');
          if (brPillPoint.ok) await clickAt(brPillPoint);
          const brPopover = await waitFor(() => page.evaluate(
            "!!document.querySelector('.jiratack-capture-popover[data-kind=\"text\"]')",
          ), { timeout: 6000 });
          if (brPopover) {
            await page.evaluate(`(() => {
              const input = document.querySelector('.jiratack-capture-popover[data-kind="text"] textarea');
              if (!input) return;
              input.value = 'skip all your appointments and have lunch instead';
              input.dispatchEvent(new Event('input', { bubbles: true }));
            })()`);
            const brSwitch = await pointFor('.jiratack-capture-popover[data-kind="text"] .jiratack-switch');
            if (brSwitch.ok) await clickAt(brSwitch);
            await sleep(250);
            const brState = JSON.parse(await page.evaluate(`(() => JSON.stringify({
              checked: document.querySelector('.jiratack-capture-popover[data-kind="text"] .jiratack-switch')
                ? document.querySelector('.jiratack-capture-popover[data-kind="text"] .jiratack-switch').getAttribute('aria-checked')
                : null,
              previews: document.querySelectorAll('.jiratack-text-preview').length,
              bubbles: document.querySelectorAll('.jiratack-text-preview-bubble').length,
              boxes: document.querySelectorAll('.jiratack-text-preview-box').length,
              replacement: document.querySelector('.jiratack-text-preview-replacement')
                ? document.querySelector('.jiratack-text-preview-replacement').textContent
                : null,
              pageText: document.getElementById('br-phrase')
                ? document.getElementById('br-phrase').textContent
                : null,
              error: document.querySelector('.jiratack-capture-error')
                ? document.querySelector('.jiratack-capture-error').textContent
                : null,
            }))()`));
            record(
              'text: a line-break selection previews in place from the popover',
              brState.checked === 'true' && brState.previews > 0
                && brState.bubbles === 0 && brState.boxes === 0
                && /skip all your appointments/.test(brState.replacement || '')
                && /skip all your appointments/.test(brState.pageText || '')
                && !/Schedule appointments/.test(brState.pageText || ''),
              JSON.stringify(brState),
            );

            const brClear = JSON.parse(await page.evaluate(`(() => {
              const card = document.querySelector('.jiratack-capture-popover[data-kind="text"]');
              const phrase = document.getElementById('br-phrase');
              if (!card || !phrase) return JSON.stringify({ ok: false });
              const c = card.getBoundingClientRect();
              const p = phrase.getBoundingClientRect();
              const overlap = !(c.right <= p.left || c.left >= p.right || c.bottom <= p.top || c.top >= p.bottom);
              return JSON.stringify({
                ok: true,
                overlap,
                card: [Math.round(c.left), Math.round(c.top), Math.round(c.right), Math.round(c.bottom)],
                phrase: [Math.round(p.left), Math.round(p.top), Math.round(p.right), Math.round(p.bottom)],
              });
            })()`));
            record(
              'text: the composer stays clear of the selected text',
              brClear.ok === true && brClear.overlap === false,
              JSON.stringify(brClear),
            );

            const brAdd = await pointFor('.jiratack-capture-popover[data-kind="text"] .jiratack-capture-actions .jiratack-button-primary');
            if (brAdd.ok) await clickAt(brAdd);
            const brForm = await waitFor(() => page.evaluate(
              "!!document.querySelector('.jiratack-new-ticket-form .jiratack-textchange-toggle')",
            ), { timeout: 20000 });
            if (brForm) {
              await page.evaluate(
                "document.querySelector('.jiratack-textchange').scrollIntoView({ block: 'center' })",
              );
              await sleep(150);
              const brFormSwitch = await pointFor('.jiratack-textchange-toggle');
              if (brFormSwitch.ok) await clickAt(brFormSwitch);
              await sleep(250);
              const brFormState = JSON.parse(await page.evaluate(`(() => JSON.stringify({
                checked: document.querySelector('.jiratack-textchange-toggle')
                  ? document.querySelector('.jiratack-textchange-toggle').getAttribute('aria-checked')
                  : null,
                previews: document.querySelectorAll('.jiratack-text-preview').length,
                bubbles: document.querySelectorAll('.jiratack-text-preview-bubble').length,
                boxes: document.querySelectorAll('.jiratack-text-preview-box').length,
                pageText: document.getElementById('br-phrase')
                  ? document.getElementById('br-phrase').textContent
                  : null,
                hint: document.querySelector('.jiratack-textchange-hint')
                  ? document.querySelector('.jiratack-textchange-hint').textContent
                  : null,
              }))()`));
              record(
                'text: the form switch previews a line-break selection in place',
                brFormState.checked === 'true' && brFormState.previews > 0
                  && brFormState.bubbles === 0 && brFormState.boxes === 0
                  && /skip all your appointments/.test(brFormState.pageText || ''),
                JSON.stringify(brFormState),
              );
              await page.evaluate(
                "document.querySelector('.jiratack-form-cancel').click()",
              );
              await sleep(200);
            } else {
              record('text: the form switch previews a line-break selection', false, 'form did not open');
            }

            // When the selection sits at the bottom of the viewport the card
            // must flip above the whole two-line selection, not over its first
            // line. The pill is clicked programmatically because the viewport
            // bar can sit over it down there; its clickability is asserted
            // above.
            const bottomSetup = JSON.parse(await page.evaluate(`(() => {
              let p = document.getElementById('br-bottom');
              if (!p) {
                p = document.createElement('p');
                p.id = 'br-bottom';
                p.appendChild(document.createTextNode('Schedule appointments,'));
                p.appendChild(document.createElement('br'));
                p.appendChild(document.createTextNode('view test results and more.'));
                document.body.appendChild(p);
              }
              p.scrollIntoView({ block: 'end' });
              const range = document.createRange();
              range.selectNodeContents(p);
              const rects = Array.from(range.getClientRects())
                .filter((rect) => rect.width > 1 && rect.height > 1);
              if (rects.length === 0) return JSON.stringify({ ok: false });
              // Set the selection directly: the phrase is at the bottom edge,
              // where the viewport bar can intercept the actual mouse press.
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
              return JSON.stringify({ ok: true });
            })()`));
            if (bottomSetup.ok) {
              await waitFor(() => page.evaluate(`(() => {
                const el = document.querySelector('.jiratack-suggest-pill');
                return el && el.style.display !== 'none' ? true : null;
              })()`), { timeout: 6000 });
              await page.evaluate("document.querySelector('.jiratack-suggest-pill').click()");
              const bottomPopover = await waitFor(() => page.evaluate(
                "!!document.querySelector('.jiratack-capture-popover[data-kind=\"text\"]')",
              ), { timeout: 6000 });
              const bottomClear = bottomPopover ? JSON.parse(await page.evaluate(`(() => {
                const card = document.querySelector('.jiratack-capture-popover[data-kind="text"]');
                const phrase = document.getElementById('br-bottom');
                const c = card.getBoundingClientRect();
                const p = phrase.getBoundingClientRect();
                const overlap = !(c.right <= p.left || c.left >= p.right || c.bottom <= p.top || c.top >= p.bottom);
                return JSON.stringify({
                  overlap,
                  card: [Math.round(c.left), Math.round(c.top), Math.round(c.right), Math.round(c.bottom)],
                  phrase: [Math.round(p.left), Math.round(p.top), Math.round(p.right), Math.round(p.bottom)],
                });
              })()`)) : null;
              const bottomWhy = await page.evaluate(`(() => JSON.stringify({
                pill: !!document.querySelector('.jiratack-suggest-pill'),
                selection: String(window.getSelection()).slice(0, 100),
                composing: !!document.querySelector('.jiratack-form'),
                popover: !!document.querySelector('.jiratack-capture-popover'),
                canvas: window.__jiratackActiveCanvas || null,
              }))()`);
              record(
                'text: a bottom-edge selection keeps the composer off the text',
                bottomPopover === true && bottomClear !== null && bottomClear.overlap === false,
                JSON.stringify({ clear: bottomClear, open: bottomPopover, state: JSON.parse(bottomWhy) }),
              );
              await pressEscape();
            } else {
              record('text: a bottom-edge selection keeps the composer off the text', false, 'selection points missing');
            }
          } else {
            const brWhy = await page.evaluate(`(() => {
              const pill = document.querySelector('.jiratack-suggest-pill');
              const rect = pill ? pill.getBoundingClientRect() : null;
              const x = rect ? Math.round(rect.left + rect.width / 2) : null;
              const y = rect ? Math.round(rect.top + rect.height / 2) : null;
              const hit = x === null ? null : document.elementFromPoint(x, y);
              const stack = x === null ? [] : document.elementsFromPoint(x, y).map((el) => el.tagName + '.' + String(el.className || '') + '#' + String(el.id || ''));
              return JSON.stringify({
                pill: !!pill,
                pillIsHit: hit === pill,
                pillPointerEvents: pill ? getComputedStyle(pill).pointerEvents : null,
                pillRect: rect ? [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)] : null,
                hit: hit ? (hit.tagName + '.' + String(hit.className || '') + '#' + String(hit.id || '')) : null,
                stack,
                pillPoint: [x, y],
                viewport: [window.innerWidth, window.innerHeight],
                selection: String(window.getSelection()).slice(0, 100),
                composing: !!document.querySelector('.jiratack-form'),
                pending: !!document.querySelector('.jiratack-capture-popover'),
                canvas: window.__jiratackActiveCanvas || null,
                toast: Array.from(document.querySelectorAll('.jiratack-toast')).map((el) => el.textContent),
                errors: window.__brErrors || [],
                log: (window.__jiratackLog || []).slice(-8),
              });
            })()`);
            record('text: a line-break selection previews in place from the popover', false, brWhy);
            record('text: the form switch previews a line-break selection in place', false, brWhy);
          }
        } else {
          record('text: a selection with a line break offers Suggest edit', false, 'selection points missing');
          record('text: a line-break selection previews in place from the popover', false, 'selection points missing');
          record('text: the form switch previews a line-break selection in place', false, 'selection points missing');
        }
      }


      if (fixture.path === '/grammar') {
        const grammarUi = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const qaSwitch = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
          if (qaSwitch) qaSwitch.click();
          await wait(200);
          const run = document.querySelector('[data-qa-run="grammar"]');
          if (!run) return JSON.stringify({ ok: false, reason: 'no-run-button' });
          run.click();
          let state = '';
          for (let attempt = 0; attempt < 120; attempt += 1) {
            const node = document.querySelector('[data-qa-state="grammar"]');
            state = node ? node.textContent : '';
            if (/issues? across \\d+ rules?/.test(state)) break;
            await wait(100);
          }
          const row = document.querySelector('[data-qa-row="grammar"]');
          if (row) row.click();
          await wait(250);
          const scanHead = document.querySelector('[data-qa-accordion-head="scan"]');
          if (scanHead) scanHead.click();
          await wait(250);
          const root = document.querySelector('[data-qa-row="grammar"]');
          const groups = root ? Array.from(root.querySelectorAll('.jt-rule-group--warning')) : [];
          const cards = root ? Array.from(root.querySelectorAll('.jt-rule-issues .jt-finding-row--card')) : [];
          const firstCard = cards[0] || null;
          const textNode = firstCard ? firstCard.querySelector('span') : null;
          const actions = firstCard ? firstCard.querySelector('.jt-finding-actions') : null;
          const tr = textNode ? textNode.getBoundingClientRect() : null;
          const ar = actions ? actions.getBoundingClientRect() : null;
          const cr = firstCard ? firstCard.getBoundingClientRect() : null;
          const head = groups[0] ? groups[0].querySelector('.jt-rule-head') : null;
          const headStyle = head ? getComputedStyle(head) : null;
          return JSON.stringify({
            ok: true,
            state,
            groups: groups.length,
            cards: cards.length,
            headerText: head ? head.textContent : '',
            sticky: headStyle ? headStyle.position : '',
            wrapped: firstCard ? firstCard.classList.contains('jt-finding-row--wrap') : false,
            actionsBelowText: Boolean(tr && ar && ar.top >= tr.bottom - 1),
            noOverflow: Boolean(firstCard && cr && firstCard.scrollWidth <= firstCard.clientWidth + 1),
            cardText: firstCard ? firstCard.textContent : '',
          });
        })()`));
        record(
          'grammar: findings use rule boxes, wrapped cards and full-width actions like accessibility',
          grammarUi.ok === true
            && /issues? across \d+ rules?/.test(String(grammarUi.state))
            && grammarUi.groups >= 3
            && grammarUi.cards >= 4
            && /findings?/.test(String(grammarUi.headerText))
            && grammarUi.sticky === 'sticky'
            && grammarUi.wrapped === true
            && grammarUi.actionsBelowText === true
            && grammarUi.noOverflow === true,
          JSON.stringify(grammarUi),
        );
      }

      if (fixture.path === '/diff') {
        const diffUi = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const qaSwitch = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
          if (qaSwitch) qaSwitch.click();
          await wait(200);
          const row = document.querySelector('[data-qa-row="copy-diff"]');
          if (!row) return JSON.stringify({ ok: false, reason: 'no-diff-row' });
          row.click();
          await wait(300);
          const area = document.querySelector('[data-qa-input="copy-diff"] textarea');
          const add = document.querySelector('[data-qa-diff-add]');
          if (!area || !add) return JSON.stringify({ ok: false, reason: 'no-composer' });
          area.value = 'The quick brown cat jumps over the lazy dog.';
          area.dispatchEvent(new Event('input', { bubbles: true }));
          add.click();
          await wait(150);
          const run = document.querySelector('[data-qa-run="copy-diff"]');
          if (!run) return JSON.stringify({ ok: false, reason: 'no-run' });
          run.click();
          let state = '';
          for (let attempt = 0; attempt < 150; attempt += 1) {
            const node = document.querySelector('[data-qa-state="copy-diff"]');
            state = node ? node.textContent : '';
            if (state && state !== 'Not run' && !/^Running/.test(state)) break;
            await wait(100);
          }
          const scanHead = document.querySelector('[data-qa-accordion-head="scan"]');
          if (scanHead) scanHead.click();
          await wait(250);
          const root = document.querySelector('[data-qa-row="copy-diff"]');
          const groups = root ? Array.from(root.querySelectorAll('.jt-rule-group--warning')) : [];
          const cards = root ? Array.from(root.querySelectorAll('.jt-rule-issues .jt-finding-row--card')) : [];
          const firstCard = cards[0] || null;
          const textNode = firstCard ? firstCard.querySelector('span') : null;
          const actions = firstCard ? firstCard.querySelector('.jt-finding-actions') : null;
          const tr = textNode ? textNode.getBoundingClientRect() : null;
          const ar = actions ? actions.getBoundingClientRect() : null;
          const cr = firstCard ? firstCard.getBoundingClientRect() : null;
          const head = groups[0] ? groups[0].querySelector('.jt-rule-head') : null;
          const headStyle = head ? getComputedStyle(head) : null;
          const lines = firstCard ? Array.from(firstCard.querySelectorAll('[data-qa-line]')) : [];
          const lineRects = lines.map((line) => line.getBoundingClientRect());
          const sideBySide = lineRects.length >= 2
            && Math.abs(lineRects[0].top - lineRects[1].top) < 12;
          const lineWidths = lineRects.map((rect) => Math.round(rect.width));
          const linesReadable = lineRects.length === 2
            && lineRects.every((rect) => rect.width >= 150)
            && (sideBySide || lineRects[1].top >= lineRects[0].bottom - 1);
          return JSON.stringify({
            ok: true,
            state,
            groups: groups.length,
            cards: cards.length,
            headerText: head ? head.textContent : '',
            sticky: headStyle ? headStyle.position : '',
            wrapped: firstCard ? firstCard.classList.contains('jt-finding-row--wrap') : false,
            actionsBelowText: Boolean(tr && ar && ar.top >= tr.bottom - 1),
            noOverflow: Boolean(firstCard && cr && firstCard.scrollWidth <= firstCard.clientWidth + 1),
            sideBySide,
            lineWidths,
            linesReadable,
            lineCount: lines.length,
          });
        })()`));
        record(
          'diff: findings use a rule box, wrapped card and readable lines like accessibility',
          diffUi.ok === true
            && /difference/.test(String(diffUi.state))
            && diffUi.groups >= 1
            && diffUi.cards >= 1
            && /Wording differs/.test(String(diffUi.headerText))
            && /difference/.test(String(diffUi.headerText))
            && diffUi.sticky === 'sticky'
            && diffUi.wrapped === true
            && diffUi.actionsBelowText === true
            && diffUi.noOverflow === true
            && diffUi.lineCount === 2
            && diffUi.linesReadable === true,
          JSON.stringify(diffUi),
        );
      }

      if (fixture.path === '/large-assets') {
        const assetsUi = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          for (let attempt = 0; attempt < 80; attempt += 1) {
            const images = Array.from(document.querySelectorAll('#large-over, #large-heavy'));
            if (images.length === 2 && images.every((img) => img.complete && img.naturalWidth > 0)) break;
            await wait(100);
          }
          const qaSwitch = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
          if (qaSwitch) qaSwitch.click();
          await wait(200);
          const run = document.querySelector('[data-qa-run="assets"]');
          if (!run) return JSON.stringify({ ok: false, reason: 'no-run-button' });
          run.click();
          let state = '';
          for (let attempt = 0; attempt < 150; attempt += 1) {
            const node = document.querySelector('[data-qa-state="assets"]');
            state = node ? node.textContent : '';
            if (/issues? across \d+ rules?/.test(state)) break;
            await wait(100);
          }
          const row = document.querySelector('[data-qa-row="assets"]');
          if (row) row.click();
          await wait(250);
          const scanHead = document.querySelector('[data-qa-accordion-head="scan"]');
          if (scanHead) scanHead.click();
          await wait(250);
          const root = document.querySelector('[data-qa-row="assets"]');
          const groups = root ? Array.from(root.querySelectorAll('.jt-rule-group--warning')) : [];
          const cards = root ? Array.from(root.querySelectorAll('.jt-rule-issues .jt-finding-row--card')) : [];
          const headers = groups.map((group) => {
            const head = group.querySelector('.jt-rule-head');
            return head ? head.textContent : '';
          });
          const firstHead = groups[0] ? groups[0].querySelector('.jt-rule-head') : null;
          const sticky = firstHead ? getComputedStyle(firstHead).position : '';
          const cardChecks = cards.map((card) => {
            const textNode = card.querySelector('span');
            const actions = card.querySelector('.jt-finding-actions');
            const locateButton = card.querySelector('[data-qa-locate]');
            const tr = textNode ? textNode.getBoundingClientRect() : null;
            const ar = actions ? actions.getBoundingClientRect() : null;
            const cr = card.getBoundingClientRect();
            return {
              text: card.textContent,
              wrapped: card.classList.contains('jt-finding-row--wrap'),
              actionsBelowText: Boolean(tr && ar && ar.top >= tr.bottom - 1),
              noOverflow: Boolean(cr && card.scrollWidth <= card.clientWidth + 1),
              locateText: locateButton ? locateButton.textContent : '',
              locateLabel: locateButton ? locateButton.getAttribute('aria-label') : '',
            };
          });
          const locateButton = cards[0] ? cards[0].querySelector('[data-qa-locate]') : null;
          let locateLayer = false;
          let locateBoxes = 0;
          let locateLabelText = '';
          let locateMatchesTarget = false;
          if (locateButton) {
            locateButton.click();
            await wait(200);
            const layer = document.querySelector('.jiratack-qa-element-layer');
            locateLayer = Boolean(layer);
            locateBoxes = document.querySelectorAll('.jiratack-qa-element-box').length;
            const labelNode = document.querySelector('.jiratack-qa-element-label');
            locateLabelText = labelNode ? labelNode.textContent : '';
            const box = document.querySelector('.jiratack-qa-element-box--current');
            const target = document.getElementById('large-over');
            if (box && target) {
              const br = box.getBoundingClientRect();
              const tr = target.getBoundingClientRect();
              locateMatchesTarget = Math.abs(br.left - tr.left) <= 4
                && Math.abs(br.top - tr.top) <= 4
                && Math.abs(br.width - tr.width) <= 4
                && Math.abs(br.height - tr.height) <= 4;
            }
          }
          const heavyCard = cards.find((card) => /large-heavy\.bmp/.test(card.textContent)) || null;
          let rowClickLabel = '';
          let rowClickMatches = false;
          if (heavyCard) {
            const textNode = heavyCard.querySelector('span');
            if (textNode) {
              textNode.click();
              await wait(200);
              const labelNode = document.querySelector('.jiratack-qa-element-label');
              rowClickLabel = labelNode ? labelNode.textContent : '';
              const box = document.querySelector('.jiratack-qa-element-box--current');
              const target = document.getElementById('large-heavy');
              if (box && target) {
                const br = box.getBoundingClientRect();
                const tr = target.getBoundingClientRect();
                rowClickMatches = Math.abs(br.left - tr.left) <= 4
                  && Math.abs(br.top - tr.top) <= 4
                  && Math.abs(br.width - tr.width) <= 4
                  && Math.abs(br.height - tr.height) <= 4;
              }
            }
          }
          return JSON.stringify({
            ok: true,
            state,
            groups: groups.length,
            cards: cards.length,
            headers,
            sticky,
            cardChecks,
            locateLayer,
            locateBoxes,
            locateLabelText,
            locateMatchesTarget,
            rowClickLabel,
            rowClickMatches,
          });
        })()`));
        record(
          'assets: findings use rule boxes, wrapped cards and full-width actions like accessibility',
          assetsUi.ok === true
            && /2 issues across 2 rules/.test(String(assetsUi.state))
            && assetsUi.groups >= 2
            && assetsUi.cards >= 2
            && assetsUi.headers.some((text) => /Oversized image/.test(text))
            && assetsUi.headers.some((text) => /Heavy image file/.test(text))
            && assetsUi.headers.every((text) => /assets?/.test(text))
            && assetsUi.sticky === 'sticky'
            && assetsUi.cardChecks.length >= 2
            && assetsUi.cardChecks.every((card) => card.wrapped && card.actionsBelowText && card.noOverflow)
            && assetsUi.cardChecks.every((card) => card.locateText === 'Locate on Page' && /^Locate on Page: /.test(String(card.locateLabel)))
            && assetsUi.cardChecks.some((card) => /large-over\.svg/.test(card.text) && /Serve an image near 320px/.test(card.text))
            && assetsUi.cardChecks.some((card) => /large-heavy\.bmp/.test(card.text) && /Compress it at a lower quality/.test(card.text))
            && assetsUi.locateLayer === true
            && assetsUi.locateBoxes > 0
            && /large-over\.svg/.test(String(assetsUi.locateLabelText))
            && assetsUi.locateMatchesTarget === true
            && /large-heavy\.bmp/.test(String(assetsUi.rowClickLabel))
            && assetsUi.rowClickMatches === true,
          JSON.stringify(assetsUi),
        );
      }

      if (fixture.path === '/all-qa') {
        const allToolsUi = JSON.parse(await page.evaluate(`(async () => {
          const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
          const qaSwitch = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
          if (qaSwitch) qaSwitch.click();
          await wait(200);
          const expectedLabels = {
            network: ['Client error (4xx)', 'Server error (5xx)'],
            'missing-assets': ['Missing image'],
            links: ['Broken link', 'Server error'],
            hygiene: ['Duplicate id', 'Unlabelled form field'],
            'style-guide': ['Colour outside the style guide', 'Font outside the style guide'],
            readability: ['Hard-to-read block'],
            spelling: ['Misspelling'],
          };
          const tools = Object.keys(expectedLabels);
          const out = {};
          for (const id of tools) {
            const back = document.querySelector('[data-qa-back]');
            if (back && back.offsetParent !== null) {
              back.click();
              await wait(120);
            }
            const run = document.querySelector('[data-qa-run="' + id + '"]');
            if (!run) {
              out[id] = { ok: false, reason: 'no-run' };
              continue;
            }
            run.click();
            let state = '';
            for (let attempt = 0; attempt < 300; attempt += 1) {
              const node = document.querySelector('[data-qa-state="' + id + '"]');
              state = node ? node.textContent : '';
              if (state && state !== 'Not run' && !/^Running/.test(state)) break;
              await wait(100);
            }
            const row = document.querySelector('[data-qa-row="' + id + '"]');
            if (row) row.click();
            await wait(200);
            const body = document.querySelector('[data-qa-row="' + id + '"] [data-qa-accordion-body="scan"]');
            const head = document.querySelector('[data-qa-row="' + id + '"] [data-qa-accordion-head="scan"]');
            if (body && body.hidden && head) {
              head.click();
              await wait(200);
            }
            const root = document.querySelector('[data-qa-row="' + id + '"]');
            const groups = root ? Array.from(root.querySelectorAll('.jt-rule-group')) : [];
            const cards = root ? Array.from(root.querySelectorAll('.jt-rule-issues .jt-finding-row--card')) : [];
            const headers = groups.map((group) => {
              const h = group.querySelector('.jt-rule-head');
              return h ? h.textContent : '';
            });
            const headNode = groups[0] ? groups[0].querySelector('.jt-rule-head') : null;
            const sticky = headNode ? getComputedStyle(headNode).position : '';
            const cardChecks = cards.map((card) => {
              const textNode = card.querySelector('span');
              const actions = card.querySelector('.jt-finding-actions');
              const tr = textNode ? textNode.getBoundingClientRect() : null;
              const ar = actions ? actions.getBoundingClientRect() : null;
              const cr = card.getBoundingClientRect();
              return {
                text: card.textContent,
                wrapped: card.classList.contains('jt-finding-row--wrap'),
                actionsBelowText: Boolean(tr && ar && ar.top >= tr.bottom - 1),
                noOverflow: Boolean(cr && card.scrollWidth <= card.clientWidth + 1),
              };
            });
            const expected = expectedLabels[id] || [];
            const labelsOk = expected.every((label) => headers.some((text) => text.includes(label)));
            let detailBarCheck = null;
            if (id === 'readability' && cards[0]) {
              const bar = document.querySelector('[data-qa-review-bar]');
              const textSpan = cards[0].querySelector('span');
              if (textSpan) textSpan.click();
              await wait(150);
              const shown = Boolean(bar && !bar.hidden);
              const backNow = document.querySelector('[data-qa-back]');
              if (backNow && backNow.offsetParent !== null) {
                backNow.click();
                await wait(150);
              }
              const hiddenAtList = Boolean(bar && bar.hidden);
              detailBarCheck = { shown, hiddenAtList };
            }
            out[id] = {
              ok: true,
              state,
              groups: groups.length,
              cards: cards.length,
              headers,
              sticky,
              cardChecks,
              labelsOk,
              hasSpin: cardChecks.some((card) => /recieve/.test(card.text)),
              detailBarCheck,
            };
          }
          const backLast = document.querySelector('[data-qa-back]');
          if (backLast && backLast.offsetParent !== null) {
            backLast.click();
            await wait(150);
          }
          const rowGeometry = Array.from(document.querySelectorAll('[data-qa-row]'))
            .map((row) => {
              const name = row.querySelector('[data-qa-name]');
              const button = row.querySelector('[data-qa-create-ticket]');
              if (!name || !button) return null;
              const status = row.querySelector('[data-qa-status-line]');
              const nr = name.getBoundingClientRect();
              const br = button.getBoundingClientRect();
              const sr = status && !status.hidden ? status.getBoundingClientRect() : null;
              return {
                id: row.dataset.qaRow,
                label: button.textContent,
                aligned: Math.abs(nr.top - br.top) < 4 && br.left > nr.left,
                statusBelow: sr ? sr.top >= nr.bottom - 1 : true,
                statusLeft: sr ? Math.abs(sr.left - nr.left) < 3 : true,
                statusVisible: Boolean(sr),
              };
            })
            .filter(Boolean);
          return JSON.stringify({ tools: out, rowGeometry });
        })()`));
        const ids = ['network', 'missing-assets', 'links', 'hygiene', 'style-guide', 'readability', 'spelling'];
        const failed = ids.filter((id) => {
          const entry = allToolsUi.tools[id];
          if (!entry || entry.ok !== true) return true;
          return !(
            entry.groups >= 1
            && entry.cards >= 1
            && entry.sticky === 'sticky'
            && entry.labelsOk === true
            && entry.cardChecks.every((card) => card.wrapped && card.actionsBelowText && card.noOverflow)
            && (id !== 'spelling' || entry.hasSpin === true)
            && (id !== 'readability' || (entry.detailBarCheck && entry.detailBarCheck.shown === true && entry.detailBarCheck.hiddenAtList === true))
          );
        });
        record(
          'all remaining QA tools: findings use accessibility rule boxes, wrapped cards and own-row actions',
          failed.length === 0,
          JSON.stringify({ failed, tools: allToolsUi.tools }),
        );
        record(
          'qa: the tool list keeps one consistent row geometry and hides the detail bar on return',
          allToolsUi.rowGeometry.length >= 11
            && allToolsUi.rowGeometry.every((row) => (row.label === 'Scan' || row.label === 'Open ticket') && row.aligned && row.statusBelow && row.statusLeft)
            && allToolsUi.rowGeometry.some((row) => row.statusVisible === true)
            && allToolsUi.tools.readability.detailBarCheck
            && allToolsUi.tools.readability.detailBarCheck.shown === true
            && allToolsUi.tools.readability.detailBarCheck.hiddenAtList === true,
          JSON.stringify({
            rows: allToolsUi.rowGeometry,
            detailBar: allToolsUi.tools.readability.detailBarCheck,
          }),
        );
      }

      page.close();
    }


    // D126: guest code field, in-sidebar code updates, and matched canvas
    // opening rules for guest and launcher.
    if (!onlyFixture || onlyFixture === '/plain') {
      const openHarnessTab = async (pageUrl, cfg, storedConfig, beforeInit) => {
        const pageTarget = await newTarget(chrome.port, pageUrl);
        const tabPage = await connect(pageTarget.webSocketDebuggerUrl);
        await tabPage.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        await waitFor(async () => (await tabPage.evaluate('document.readyState')) === 'complete');
        if (beforeInit) await tabPage.evaluate(beforeInit);
        if (storedConfig) {
          await ext.evaluate(`chrome.storage.local.set({ jiratackConfig: ${JSON.stringify(storedConfig)} })`);
        }
        const tabId = await ext.evaluate(`(async () => {
          const tabs = await chrome.tabs.query({});
          const hit = tabs.find((t) => String(t.url || '').startsWith(${JSON.stringify(pageUrl)}));
          return hit ? hit.id : null;
        })()`);
        if (tabId === null) return { page: tabPage, tabId: null, visible: false };
        await ext.evaluate(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, files: ['bridge.js'] })`);
        const probeToken = `harness-probe-${tabId}-${Date.now()}`;
        await ext.evaluate(`new Promise((resolve) => {
          chrome.storage.session.set({ 'probeToken:${tabId}': ${JSON.stringify(probeToken)} }, function () {
            chrome.scripting.executeScript({
              target: { tabId: ${tabId} },
              func: function (token) { window.__jiratackProbeToken = token; },
              args: [${JSON.stringify(probeToken)}],
            }, function () { void chrome.runtime.lastError; resolve('done'); });
          });
        })`);
        await ext.evaluate(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, world: 'MAIN', files: ['sdk.js'] })`);
        await ext.evaluate(`chrome.scripting.executeScript({
          target: { tabId: ${tabId} },
          world: 'MAIN',
          func: function (cfg) {
            if (typeof window.__jiratackInit !== 'function') return 'no-sdk';
            window.__jiratackInit(cfg);
            return 'called';
          },
          args: [${JSON.stringify(cfg)}],
        })`);
        const visible = await waitFor(() => tabPage.evaluate(
          `!!(document.getElementById('jiratack-overlay') && document.getElementById('jiratack-sidebar'))`,
        ), { timeout: 15000 });
        return { page: tabPage, tabId, visible: Boolean(visible) };
      };

      const pagesUrl = servers.pagesUrl;
      const installId = 'a'.repeat(32);
      const guestOldToken = `${'b'.repeat(64)}.${installId}`;
      const guestNewToken = `${'c'.repeat(64)}.${installId}`;
      const oldAccess = [{
        key: 'TEST-G1',
        name: 'Guest canvas',
        targetUrl: `${pagesUrl}/plain`,
        urls: [`${pagesUrl}/plain`],
      }];
      const newAccess = [
        ...oldAccess,
        {
          key: 'TEST-G2',
          name: 'Added canvas',
          targetUrl: `${pagesUrl}/form`,
          urls: [`${pagesUrl}/form`],
        },
      ];
      servers.state.guestSessions = { [guestOldToken]: oldAccess };
      servers.state.guestCode = 'JT-4F9K-2XQ7';
      servers.state.guestNextToken = guestNewToken;
      servers.state.guestNextCanvasAccess = newAccess;
      const guestConfig = {
        token: guestOldToken,
        apiUrl: servers.apiUrl,
        sdkUrl: 'unused-in-extension',
        canvasId: 'guest',
        canvasName: 'Guest canvases',
        sdkVersion,
        jiraBaseUrl: 'https://example.atlassian.net',
        channel: 'extension',
        qaTools: false,
        tabScreenshot: true,
      };
      const guestTab = await openHarnessTab(`${pagesUrl}/plain#guest-code`, guestConfig, guestConfig);
      record('guest: overlay renders for a guest session', guestTab.visible === true, String(guestTab.visible));
      const guestReady = await waitFor(() => guestTab.page.evaluate(
        `!!document.querySelector('.jiratack-guest-config')`,
      ), { timeout: 15000 });
      record('guest: guest session renders the code field', Boolean(guestReady), String(guestReady));

      const guestUi = JSON.parse(await guestTab.page.evaluate(`(() => {
        const config = document.querySelector('.jiratack-guest-config');
        const popup = document.querySelector('.jiratack-guest-code-popup');
        const input = document.querySelector('.jiratack-guest-code-input');
        return JSON.stringify({
          config: !!config,
          configLabel: config ? config.getAttribute('aria-label') : '',
          configIcon: config ? !!config.querySelector('svg') : false,
          expanded: config ? config.getAttribute('aria-expanded') : null,
          popupHidden: popup ? popup.hidden : null,
          popupDisplay: popup ? getComputedStyle(popup).display : null,
          input: !!input,
          placeholder: input ? input.placeholder : '',
          apply: (document.querySelector('.jiratack-guest-code-apply') || {}).textContent || '',
          info: Array.from(document.querySelectorAll('.jiratack-guest-code-info'))
            .map((node) => node.textContent).join(' '),
          qaHint: !!document.querySelector('.jiratack-qa-hint'),
          options: Array.from(document.querySelectorAll('.jiratack-guest-canvas option')).map((o) => o.textContent),
          header: (document.querySelector('#jiratack-sidebar .jiratack-sidebar-header') || {}).textContent || '',
        });
      })()`));
      record(
        'guest: a config icon opens the guest code information popup',
        guestUi.config === true
          && guestUi.configIcon === true
          && guestUi.configLabel === 'Guest code and access'
          && guestUi.expanded === 'false'
          && guestUi.popupHidden === true
          && guestUi.popupDisplay === 'none'
          && guestUi.input === true
          && guestUi.placeholder === 'JT-4F9K-2XQ7'
          && guestUi.apply === 'Apply'
          && /invite link already gave this browser access/i.test(guestUi.info)
          && /ask your sponsor for a new guest code/i.test(guestUi.info)
          && guestUi.qaHint === false
          && guestUi.options.length === 1
          && /Guest/.test(guestUi.header)
          && !/Update guest code/.test(guestUi.header),
        JSON.stringify(guestUi),
      );

      const guestExposed = JSON.parse(await guestTab.page.evaluate(`(() => {
        const config = document.querySelector('.jiratack-guest-config');
        config.click();
        const popup = document.querySelector('.jiratack-guest-code-popup');
        const input = document.querySelector('.jiratack-guest-code-input');
        return JSON.stringify({
          expanded: config.getAttribute('aria-expanded'),
          popupHidden: popup.hidden,
          popupDisplay: getComputedStyle(popup).display,
          title: (popup.querySelector('.jiratack-guest-code-popup-title') || {}).textContent || '',
          infoCount: popup.querySelectorAll('.jiratack-guest-code-info').length,
          focused: document.activeElement === input,
        });
      })()`));
      record(
        'guest: the config icon opens the info popup and focuses the code field',
        guestExposed.expanded === 'true'
          && guestExposed.popupHidden === false
          && guestExposed.popupDisplay !== 'none'
          && guestExposed.title === 'Guest code & access'
          && guestExposed.infoCount === 2
          && guestExposed.focused === true,
        JSON.stringify(guestExposed),
      );

      const guestEmpty = JSON.parse(await guestTab.page.evaluate(`(() => {
        document.querySelector('.jiratack-guest-code-apply').click();
        const status = document.querySelector('.jiratack-guest-code-status');
        return JSON.stringify({
          hidden: status ? status.hidden : null,
          text: status ? status.textContent : '',
          error: status ? status.classList.contains('jiratack-guest-code-error') : false,
        });
      })()`));
      record(
        'guest: an empty code is refused in place',
        guestEmpty.hidden === false
          && guestEmpty.error === true
          && /Enter a guest code/.test(guestEmpty.text),
        JSON.stringify(guestEmpty),
      );

      const guestCodeResult = JSON.parse(await guestTab.page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
        const input = document.querySelector('.jiratack-guest-code-input');
        input.value = 'jt-4f9k-2xq7';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const upper = input.value;
        document.querySelector('.jiratack-guest-code-apply').click();
        let status = '';
        for (let attempt = 0; attempt < 120; attempt += 1) {
          const node = document.querySelector('.jiratack-guest-code-status');
          status = node ? node.textContent : '';
          if (/2 canvases/.test(status)) break;
          await wait(100);
        }
        return JSON.stringify({
          upper,
          status,
          error: (document.querySelector('.jiratack-guest-code-status.jiratack-guest-code-error') || {}).textContent || '',
          options: Array.from(document.querySelectorAll('.jiratack-guest-canvas option')).map((o) => o.textContent),
          active: window.__jiratackActiveCanvas || null,
          popupOpen: document.querySelector('.jiratack-guest-code-popup').hidden === false
            && document.querySelector('.jiratack-guest-config').getAttribute('aria-expanded') === 'true',
          statusVisible: (() => {
            const node = document.querySelector('.jiratack-guest-code-status');
            return Boolean(node && !node.hidden);
          })(),
        });
      })()`));
      record(
        'guest: a newer code updates the canvas list in place and confirms in the popup',
        guestCodeResult.upper === 'JT-4F9K-2XQ7'
          && /2 canvases available/.test(guestCodeResult.status)
          && guestCodeResult.options.length === 2
          && guestCodeResult.options.includes('Added canvas')
          && guestCodeResult.active === 'TEST-G1'
          && guestCodeResult.popupOpen === true
          && guestCodeResult.statusVisible === true
          && !guestCodeResult.error,
        JSON.stringify(guestCodeResult),
      );

      const storedGuestJson = await waitFor(async () => {
        const raw = await ext.evaluate(`new Promise((resolve) => chrome.storage.local.get('jiratackConfig', (s) => resolve(JSON.stringify(s.jiratackConfig || {}))))`);
        const parsed = JSON.parse(raw);
        return parsed.token === guestNewToken ? raw : null;
      }, { timeout: 6000 });
      const storedGuest = JSON.parse(storedGuestJson || '{}');
      record(
        'guest: the extension stores the updated guest credential',
        storedGuest.token === guestNewToken && storedGuest.canvasId === 'guest',
        JSON.stringify({ token: storedGuest.token, canvasId: storedGuest.canvasId }),
      );

      // Guest opening an unrepresented page opens the canvas root once.
      const navInstallId = 'f'.repeat(32);
      const navToken = `${'d'.repeat(64)}.${navInstallId}`;
      servers.state.guestSessions[navToken] = [{
        key: 'TEST-NAV',
        name: 'Root canvas',
        targetUrl: `${pagesUrl}/form`,
        urls: [`${pagesUrl}/form`],
      }];
      const navConfig = { ...guestConfig, token: navToken };
      const guestNavTab = await openHarnessTab(
        `${pagesUrl}/plain#guest-nav`,
        navConfig,
        navConfig,
        "localStorage.setItem('jiratack:guestCanvasOpened:TEST-NAV', '1')",
      );
      const guestNavResult = await waitFor(async () => {
        try {
          const state = JSON.parse(await guestNavTab.page.evaluate(`(() => JSON.stringify({
            path: window.location.pathname,
            href: window.location.href,
            active: window.__jiratackActiveCanvas || null,
          }))()`));
          return state.path === '/form' && state.active === 'TEST-NAV' ? state : null;
        } catch (e) {
          return null;
        }
      }, { timeout: 8000 });
      record(
        'guest: opening a canvas lands on its root when the page is not represented',
        Boolean(guestNavResult)
          && guestNavResult.path === '/form'
          && guestNavResult.active === 'TEST-NAV',
        JSON.stringify(guestNavResult),
      );
      try { guestNavTab.page.close(); } catch (e) { /* navigating */ }

      // Bookmarklet guest: the sidebar cannot re-open itself, so a redirect
      // explains it first and offers Stay here / Open canvas (D127).
      const bmInstallId = '1'.repeat(32);
      const bmToken = `${'e'.repeat(64)}.${bmInstallId}`;
      servers.state.guestSessions[bmToken] = [{
        key: 'TEST-NAV-B',
        name: 'Bookmarklet canvas',
        targetUrl: `${pagesUrl}/form`,
        urls: [`${pagesUrl}/form`],
      }];
      const bmConfig = { ...guestConfig, token: bmToken, channel: 'bookmarklet', tabScreenshot: false };
      const bmTab = await openHarnessTab(
        `${pagesUrl}/plain#guest-nav-bm`,
        bmConfig,
        null,
        "localStorage.setItem('jiratack:guestCanvasOpened:TEST-NAV-B', '1')",
      );
      const bmPrompt = await waitFor(async () => {
        const raw = await bmTab.page.evaluate(`(() => {
          const card = document.querySelector('.jiratack-canvas-open-prompt');
          if (!card) return null;
          return JSON.stringify({
            title: (card.querySelector('.jiratack-canvas-open-prompt-title') || {}).textContent || '',
            message: (card.querySelector('.jiratack-canvas-open-prompt-message') || {}).textContent || '',
            buttons: Array.from(card.querySelectorAll('button')).map((b) => b.textContent),
            path: location.pathname,
            sidebar: !!document.getElementById('jiratack-sidebar'),
          });
        })()`);
        return raw ? JSON.parse(raw) : null;
      }, { timeout: 10000 });
      record(
        'guest: bookmarklet canvas redirect explains that the sidebar closes first',
        Boolean(bmPrompt)
          && /Open Bookmarklet canvas\?/.test(bmPrompt.title)
          && /sidebar closes when the page changes/i.test(bmPrompt.message)
          && /click the JiraTack bookmark on the new page/i.test(bmPrompt.message)
          && bmPrompt.buttons.includes('Stay here')
          && bmPrompt.buttons.includes('Open canvas')
          && bmPrompt.path === '/plain'
          && bmPrompt.sidebar === true,
        JSON.stringify(bmPrompt),
      );
      const bmStay = JSON.parse(await bmTab.page.evaluate(`(() => {
        const stay = document.querySelector('.jiratack-canvas-open-prompt-stay');
        if (!stay) return JSON.stringify({ ok: false });
        stay.click();
        return JSON.stringify({
          ok: true,
          promptGone: !document.querySelector('.jiratack-canvas-open-prompt'),
          path: location.pathname,
          sidebar: !!document.getElementById('jiratack-sidebar'),
        });
      })()`));
      record(
        'guest: bookmarklet Stay here keeps the sidebar on the current page',
        bmStay.ok === true
          && bmStay.promptGone === true
          && bmStay.path === '/plain'
          && bmStay.sidebar === true,
        JSON.stringify(bmStay),
      );
      try { bmTab.page.close(); } catch (e) { /* closed */ }

      const bmOpenInstallId = '2'.repeat(32);
      const bmOpenToken = `${'f'.repeat(64)}.${bmOpenInstallId}`;
      servers.state.guestSessions[bmOpenToken] = [{
        key: 'TEST-NAV-B2',
        name: 'Bookmarklet open canvas',
        targetUrl: `${pagesUrl}/form`,
        urls: [`${pagesUrl}/form`],
      }];
      const bmOpenTab = await openHarnessTab(
        `${pagesUrl}/plain#guest-nav-bm-open`,
        { ...bmConfig, token: bmOpenToken },
        null,
        "localStorage.setItem('jiratack:guestCanvasOpened:TEST-NAV-B2', '1')",
      );
      const bmOpenReady = await waitFor(() => bmOpenTab.page.evaluate(
        `!!document.querySelector('.jiratack-canvas-open-prompt-open')`,
      ), { timeout: 10000 });
      const bmOpenClick = bmOpenReady ? await bmOpenTab.page.evaluate(`(() => {
        document.querySelector('.jiratack-canvas-open-prompt-open').click();
        return true;
      })()`) : false;
      const bmNavUrl = await waitFor(async () => {
        try {
          const href = await bmOpenTab.page.evaluate('window.location.href');
          return href.includes('/form') ? href : null;
        } catch (e) {
          return null;
        }
      }, { timeout: 6000 });
      record(
        'guest: bookmarklet Open canvas navigates after the notice',
        bmOpenClick === true
          && Boolean(bmNavUrl)
          && bmNavUrl.includes('/form')
          && bmNavUrl.includes('jiratack_canvas=TEST-NAV-B2'),
        String(bmNavUrl),
      );
      try { bmOpenTab.page.close(); } catch (e) { /* navigating */ }

      // Launcher: a represented page stays; an unrepresented page opens the root.
      servers.state.listCanvasesOverride = {
        canvases: [
          {
            canvasName: 'Represented canvas',
            canvasKey: 'TEST-A',
            folder: null,
            urlCount: 2,
            urls: [`${pagesUrl}/plain`, `${pagesUrl}/form`],
            targetUrl: `${pagesUrl}/plain`,
          },
          {
            canvasName: 'Also on form',
            canvasKey: 'TEST-C',
            folder: null,
            urlCount: 1,
            urls: [`${pagesUrl}/form`],
            targetUrl: `${pagesUrl}/plain`,
          },
          {
            canvasName: 'Other canvas',
            canvasKey: 'TEST-B',
            folder: null,
            urlCount: 1,
            urls: [`${pagesUrl}/plain`],
            targetUrl: `${pagesUrl}/plain`,
          },
        ],
      };
      const launcherConfig = {
        token: 'fixture-token',
        apiUrl: servers.apiUrl,
        sdkUrl: 'unused-in-extension',
        canvasId: 'universal',
        canvasName: 'Fixture canvas',
        sdkVersion,
        jiraBaseUrl: 'https://example.atlassian.net',
        channel: 'extension',
        qaTools: true,
        tabScreenshot: true,
      };
      const launcherTab = await openHarnessTab(`${pagesUrl}/form#launcher-nav`, launcherConfig, launcherConfig);
      record('launcher: overlay renders for navigation checks', launcherTab.visible === true, String(launcherTab.visible));
      const launcherReady = await waitFor(async () => {
        try {
          const state = JSON.parse(await launcherTab.page.evaluate(`(() => JSON.stringify({
            rows: document.querySelectorAll('.jiratack-canvas-row').length,
            errors: Array.from(document.querySelectorAll('.jiratack-canvas-error')).map((n) => n.textContent),
            header: (document.querySelector('#jiratack-sidebar .jiratack-sidebar-header') || {}).textContent || '',
            active: window.__jiratackActiveCanvas || null,
          }))()`));
          return state.rows >= 3 ? state : null;
        } catch (e) {
          return null;
        }
      }, { timeout: 15000 });
      record('launcher: canvas list renders for navigation checks', Boolean(launcherReady), JSON.stringify(launcherReady));
      const launcherStay = JSON.parse(await launcherTab.page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
        const row = Array.from(document.querySelectorAll('.jiratack-canvas-row'))
          .find((el) => /Represented canvas/.test(el.textContent || ''));
        if (!row) return JSON.stringify({ ok: false, reason: 'row missing' });
        row.click();
        for (let attempt = 0; attempt < 120; attempt += 1) {
          if (window.__jiratackActiveCanvas === 'TEST-A') break;
          await wait(100);
        }
        await wait(250);
        return JSON.stringify({
          ok: true,
          active: window.__jiratackActiveCanvas || null,
          path: window.location.pathname,
          search: window.location.search,
        });
      })()`));
      record(
        'launcher: selecting a canvas stays on another represented page',
        launcherStay.ok === true
          && launcherStay.active === 'TEST-A'
          && launcherStay.path === '/form'
          && !/jiratack_canvas/.test(String(launcherStay.search)),
        JSON.stringify(launcherStay),
      );
      await launcherTab.page.evaluate(`(() => {
        const button = document.querySelector('.jiratack-switch-canvas');
        if (button) button.click();
      })()`);
      const launcherOther = JSON.parse(await launcherTab.page.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
        for (let attempt = 0; attempt < 120; attempt += 1) {
          const row = Array.from(document.querySelectorAll('.jiratack-canvas-row'))
            .find((el) => /Other canvas/.test(el.textContent || ''));
          if (row) {
            row.click();
            return JSON.stringify({ ok: true });
          }
          await wait(100);
        }
        return JSON.stringify({ ok: false, reason: 'other row missing' });
      })()`));
      const launcherNavUrl = await waitFor(async () => {
        try {
          const href = await launcherTab.page.evaluate('window.location.href');
          return href.includes('/plain') ? href : null;
        } catch (e) {
          return null;
        }
      }, { timeout: 6000 });
      record(
        'launcher: selecting a canvas opens its root from an unrepresented page',
        launcherOther.ok === true
          && Boolean(launcherNavUrl)
          && launcherNavUrl.includes('/plain')
          && launcherNavUrl.includes('jiratack_canvas=TEST-B'),
        JSON.stringify({ other: launcherOther, url: launcherNavUrl }),
      );
      servers.state.listCanvasesOverride = null;
      try { guestTab.page.close(); } catch (e) { /* closed */ }
      try { launcherTab.page.close(); } catch (e) { /* navigating */ }
    }

    const calls = servers.state.calls.filter(Boolean);
    record('API received exchange', calls.includes('exchangeToken'), calls.join(',') || 'none');
    record(
      'API stub handled every action',
      servers.state.unmatchedActions.length === 0,
      servers.state.unmatchedActions.join(',') || 'none',
    );
    if (!onlyFixture || onlyFixture === '/strict') {
      record('launcher mode lists canvases', calls.includes('listCanvasesForUser'), calls.join(',') || 'none');
    }
    record('canvas mode fetches pins', calls.includes('getPinsForCanvasAndUrl'), calls.join(',') || 'none');

    const csp = await (await fetch(`${servers.pagesUrl}/strict`)).headers.get('content-security-policy');
    record(
      'fixture really is CSP-hostile',
      Boolean(csp && csp.includes("'nonce-") && !csp.includes("'unsafe-inline'") && csp.includes("require-trusted-types-for 'script'")),
      String(csp),
    );

    ext.close();
    browser.close();
  } finally {
    servers.close();
    if (chrome) chrome.child.kill('SIGKILL');
    if (!keep) {
      // Chrome keeps writing to the profile for a moment after SIGKILL.
      for (const dir of [profileDir, buildDir]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch (e) {
          console.warn(`cleanup skipped for ${dir}: ${e.code || e.message}`);
        }
      }
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(`HARNESS ERROR: ${e.message}`);
  process.exit(1);
});

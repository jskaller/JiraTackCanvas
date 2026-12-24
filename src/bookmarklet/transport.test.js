import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { postDictRequest, postJson, postToSelf, bridgeTimeoutFor } from './transport.js';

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

// A QA submit can create/update up to 30 ticket groups; give it the create budget.
assert.equal(bridgeTimeoutFor('qaSubmit'), 60000);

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

/**
 * D112: same-window bridge messages are origin-addressed, and request ids are
 * 96 random bits instead of a timestamp + counter.
 *
 * A fake page world stands in for the browser: `window.postMessage` records
 * the targetOrigin argument, and the transport's message listener is invoked
 * directly with crafted event objects (source/origin).
 */
const world = {
  posted: [],
  listeners: {},
  location: { origin: 'https://shop.example' },
  setTimeout() { return 1; },
  clearTimeout() {},
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
  postMessage(data, targetOrigin) { this.posted.push({ data, targetOrigin }); },
};

function dispatchMessage(event) {
  for (const listener of world.listeners.message || []) listener(event);
}

const hadWindow = Object.hasOwn(globalThis, 'window');
const previousWindow = globalThis.window;
const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

function setCrypto(value) {
  Object.defineProperty(globalThis, 'crypto', { value, configurable: true, writable: true });
}
function restoreCrypto() {
  if (cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
  else delete globalThis.crypto;
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const apiConfig = { apiUrl: 'https://api.jiratack.example/api', channel: 'extension' };
const dict = {
  kind: 'wordpack',
  id: 'medical',
  version: 'v1',
  action: 'qaWordPacks',
  actionPayload: { op: 'words', id: 'medical' },
};

globalThis.window = world;
try {
  // (a) Target origin: posts are addressed to this document's origin, and the
  // message still carries the credential headers and the request shape.
  world.location.origin = 'https://shop.example';
  world.posted = [];
  postJson(apiConfig, { action: 'createIssue', payload: { summary: 'x' } }, {
    Authorization: 'Bearer secret-token',
  });
  {
    const { data, targetOrigin } = world.posted[world.posted.length - 1];
    assert.equal(targetOrigin, 'https://shop.example');
    assert.notEqual(targetOrigin, '*');
    assert.equal(data.source, 'jiratack');
    assert.equal(data.type, 'api-request');
    assert.match(data.requestId, /^api-[0-9a-f]{24}$/);
    assert.equal(data.apiUrl, apiConfig.apiUrl);
    assert.deepEqual(data.payload, { action: 'createIssue', payload: { summary: 'x' } });
    assert.deepEqual(data.headers, {
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret-token',
    });
  }

  postDictRequest(apiConfig, dict, { Authorization: 'Bearer secret-token' });
  {
    const { data, targetOrigin } = world.posted[world.posted.length - 1];
    assert.equal(targetOrigin, 'https://shop.example');
    assert.notEqual(targetOrigin, '*');
    assert.equal(data.source, 'jiratack');
    assert.equal(data.type, 'dict-request');
    assert.match(data.requestId, /^dict-[0-9a-f]{24}$/);
    assert.equal(data.kind, 'wordpack');
    assert.equal(data.id, 'medical');
    assert.equal(data.version, 'v1');
    assert.deepEqual(data.payload, { action: 'qaWordPacks', payload: { op: 'words', id: 'medical' } });
    assert.deepEqual(data.headers, {
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret-token',
    });
  }
  console.log('PASS  D112 target origin');

  // (b) Opaque origin: 'null' (file:, sandboxed frame) and an absent origin
  // both fall back to '*', and the post still happens without throwing.
  for (const location of [{ origin: 'null' }, {}]) {
    world.location = location;
    world.posted = [];
    postJson(apiConfig, { action: 'getIssueTypes' }, {});
    const entry = world.posted[world.posted.length - 1];
    assert.ok(entry, 'post still happens for an opaque origin');
    assert.equal(entry.targetOrigin, '*');
    world.posted = [];
    postDictRequest(apiConfig, dict, {});
    assert.equal(world.posted[world.posted.length - 1].targetOrigin, '*');
  }
  world.location = { origin: 'https://shop.example' };
  console.log('PASS  D112 opaque origin fallback');

  // (c) Random ids: two requests in the same millisecond differ in 96 random
  // bits; neither carries the base36 timestamp the old scheme embedded.
  const realNow = Date.now;
  const fixedNow = 1765684800000;
  const fixedTs = fixedNow.toString(36);
  Date.now = () => fixedNow;
  try {
    world.posted = [];
    postJson(apiConfig, { action: 'a' }, {});
    postJson(apiConfig, { action: 'b' }, {});
    const apiIds = world.posted.map((entry) => entry.data.requestId);
    assert.equal(apiIds.length, 2);
    for (const id of apiIds) {
      assert.match(id, /^api-[0-9a-f]{24}$/);
      assert.ok(!id.includes(fixedTs), `id must not embed Date.now(): ${id}`);
      assert.ok(!id.startsWith(`api-${fixedTs}-`), `old timestamp scheme leaked: ${id}`);
    }
    assert.notEqual(apiIds[0], apiIds[1]);
    assert.notEqual(apiIds[0].slice('api-'.length), apiIds[1].slice('api-'.length));

    world.posted = [];
    postDictRequest(apiConfig, dict, {});
    postDictRequest(apiConfig, dict, {});
    const dictIds = world.posted.map((entry) => entry.data.requestId);
    for (const id of dictIds) {
      assert.match(id, /^dict-[0-9a-f]{24}$/);
      assert.ok(!id.includes(fixedTs), `dict id must not embed Date.now(): ${id}`);
    }
    assert.notEqual(dictIds[0], dictIds[1]);
  } finally {
    Date.now = realNow;
  }
  console.log('PASS  D112 random request ids');

  // (d) Crypto absent (getRandomValues throwing or crypto undefined): the
  // fallback id is still usable and two calls still differ.
  for (const cryptoValue of [
    undefined,
    { getRandomValues() { throw new Error('no CSPRNG'); } },
  ]) {
    setCrypto(cryptoValue);
    try {
      world.posted = [];
      postJson(apiConfig, { action: 'fallback-a' }, {});
      postJson(apiConfig, { action: 'fallback-b' }, {});
      assert.equal(world.posted.length, 2);
      const ids = world.posted.map((entry) => entry.data.requestId);
      for (const id of ids) {
        assert.match(id, /^api-[0-9a-z]+-[0-9a-z]+$/);
        assert.ok(id.length >= 6, `bridge requires requestId.length >= 6: ${id}`);
      }
      assert.notEqual(ids[0], ids[1]);
    } finally {
      restoreCrypto();
    }
  }
  console.log('PASS  D112 crypto-absent fallback');

  // (e) Listener rejection: a message from another origin (or another window)
  // is ignored; the same message from this window and origin resolves.
  world.location = { origin: 'https://shop.example' };
  world.posted = [];
  {
    const promise = postJson(apiConfig, { action: 'getIssueTypes' }, {});
    const requestId = world.posted[world.posted.length - 1].data.requestId;
    let settled = false;
    let value = null;
    promise.then((res) => { settled = true; value = res; }, () => { settled = true; });
    const result = {
      source: 'jiratack',
      type: 'api-result',
      requestId,
      ok: true,
      status: 200,
      contentType: 'application/json',
      body: { ok: true },
    };
    dispatchMessage({ source: world, origin: 'https://evil.example', data: result });
    dispatchMessage({ source: {}, origin: 'https://shop.example', data: result });
    await tick();
    assert.equal(settled, false, 'wrong-origin / wrong-source api-result must not resolve');
    dispatchMessage({ source: world, origin: 'https://shop.example', data: result });
    await promise;
    assert.equal(settled, true);
    assert.equal(value.status, 200);
    assert.deepEqual(await value.json(), { ok: true });
  }
  world.posted = [];
  {
    const promise = postDictRequest(apiConfig, dict, {});
    const requestId = world.posted[world.posted.length - 1].data.requestId;
    let settled = false;
    let value = null;
    promise.then((res) => { settled = true; value = res; }, () => { settled = true; });
    const result = {
      source: 'jiratack',
      type: 'dict-result',
      requestId,
      ok: true,
      data: { words: ['hello'] },
      cached: true,
    };
    dispatchMessage({ source: world, origin: 'https://evil.example', data: result });
    dispatchMessage({ source: {}, origin: 'https://shop.example', data: result });
    await tick();
    assert.equal(settled, false, 'wrong-origin / wrong-source dict-result must not resolve');
    dispatchMessage({ source: world, origin: 'https://shop.example', data: result });
    await promise;
    assert.equal(settled, true);
    assert.equal(value.ok, true);
    assert.equal(value.cached, true);
  }
  console.log('PASS  D112 listener rejects foreign origin/source');

  // W1: postToSelf is exported so index.js can address `overlay-state` (the
  // one page-world post carrying `config`, including the enrolment token) to
  // this document's origin. Behavioural check of the exported helper and the
  // payload shape notifyOverlayState sends.
  world.location = { origin: 'https://shop.example' };
  world.posted = [];
  {
    const sent = {
      source: 'jiratack',
      type: 'overlay-state',
      open: true,
      config: { token: 'secret-token', canvasId: 'universal' },
      selectedCanvas: 'TEST-1',
      selectedCanvasName: 'Fixture canvas',
    };
    postToSelf(sent);
    const entry = world.posted[world.posted.length - 1];
    assert.equal(entry.targetOrigin, 'https://shop.example');
    assert.notEqual(entry.targetOrigin, '*');
    assert.deepEqual(entry.data, sent);

    world.location = { origin: 'null' };
    world.posted = [];
    postToSelf(sent);
    assert.equal(world.posted[world.posted.length - 1].targetOrigin, '*');
    assert.deepEqual(world.posted[world.posted.length - 1].data, sent);
    world.location = { origin: 'https://shop.example' };
  }
  console.log('PASS  D112 postToSelf exported and origin-addressed');

  // RB-4: a page that relaxes `document.domain` has an effective origin that
  // does not compare equal to the URL origin. Address it as '*' and accept the
  // same-window message on source alone; an unrelaxed document still pins both.
  {
    const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
    world.location = { origin: 'https://shop.example', hostname: 'shop.example' };
    try {
      globalThis.document = { domain: 'shop.example' };
      world.posted = [];
      postJson(apiConfig, { action: 'getIssueTypes' }, {});
      assert.equal(world.posted[world.posted.length - 1].targetOrigin, 'https://shop.example',
        'same-domain document is still origin-addressed');

      globalThis.document = { domain: 'example.com' };
      world.posted = [];
      const promise = postJson(apiConfig, { action: 'getIssueTypes' }, {});
      const entry = world.posted[world.posted.length - 1];
      assert.equal(entry.targetOrigin, '*', 'a relaxed document.domain falls back to *');
      const requestId = entry.data.requestId;

      let settled = false;
      let value = null;
      promise.then((res) => { settled = true; value = res; }, () => { settled = true; });
      const result = {
        source: 'jiratack',
        type: 'api-result',
        requestId,
        ok: true,
        status: 200,
        contentType: 'application/json',
        body: { ok: true, via: 'relaxed-domain' },
      };
      dispatchMessage({ source: world, origin: 'https://other.example', data: result });
      await promise;
      assert.equal(settled, true, 'a same-window message is accepted on source alone when relaxed');
      assert.deepEqual(await value.json(), { ok: true, via: 'relaxed-domain' });
    } finally {
      if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor);
      else delete globalThis.document;
      world.location = { origin: 'https://shop.example' };
    }
  }
  console.log('PASS  RB-4 relaxed document.domain fallback');
} finally {
  if (hadWindow) globalThis.window = previousWindow;
  else delete globalThis.window;
  restoreCrypto();
}

/**
 * (f) bridge.js is a copied content script, not an importable module. This is a
 * STRUCTURAL assertion on its source, not a behavioural one: it proves the
 * wrapper is the only postMessage call, it targets the page origin, and the
 * listener guards source + origin. The extension harness covers the positive
 * path in a real Chrome (same-origin page -> bridge -> worker -> page).
 */
{
  const bridgeSource = fs.readFileSync(new URL('../extension/bridge.js', import.meta.url), 'utf8');

  const postCalls = bridgeSource.match(/\.postMessage\s*\(/g) || [];
  assert.equal(postCalls.length, 1, 'bridge.js must post only through postToPage');
  assert.match(
    bridgeSource,
    /function postToPage\(message\) \{\s*window\.postMessage\(message, bridgeTargetOrigin\(\)\);\s*\}/,
  );
  assert.doesNotMatch(bridgeSource, /postMessage\s*\([^)]*['"]\*['"]/);
  assert.match(
    bridgeSource,
    /function isSelfMessage\(event\) \{\s*if \(event\.source !== window\) return false;/,
  );
  assert.match(
    bridgeSource,
    /window\.addEventListener\('message', function \(event\) \{\s*if \(!isSelfMessage\(event\)\) return;/,
  );
  // Every result posted to the page goes through postToPage.
  const postToPageCalls = bridgeSource.match(/\bpostToPage\(/g) || [];
  assert.ok(postToPageCalls.length >= 18, `expected >= 18 postToPage sites (incl. definition), got ${postToPageCalls.length}`);
  console.log('PASS  D112 bridge.js structural (not behavioural)');
}

/**
 * (g) STRUCTURAL assertions for W1 and the CONTRACTS §5.1b list. Not
 * behavioural: index.js imports `./styles.css?inline` (a Vite-only specifier
 * that Node cannot load) and `notifyOverlayState` is a private function inside
 * the page-world bundle, so it cannot be imported and invoked in this sandbox.
 */
{
  const bookmarkletDir = path.dirname(fileURLToPath(import.meta.url));
  const indexSource = fs.readFileSync(path.join(bookmarkletDir, 'index.js'), 'utf8');

  // notifyOverlayState posts overlay-state through postToSelf, with config.
  assert.match(indexSource, /import \{ postToSelf \} from '\.\/transport\.js';/);
  const fnStart = indexSource.indexOf('function notifyOverlayState(open) {');
  assert.ok(fnStart >= 0, 'notifyOverlayState exists');
  const fnEnd = indexSource.indexOf('\nfunction close()', fnStart);
  assert.ok(fnEnd > fnStart, 'notifyOverlayState body is bounded');
  const notifyBody = indexSource.slice(fnStart, fnEnd);
  assert.match(notifyBody, /postToSelf\(\{/, 'overlay-state uses postToSelf');
  assert.match(notifyBody, /type: 'overlay-state'/);
  assert.match(notifyBody, /config: open \? window\.__jiratackConfig \|\| null : null/);
  assert.doesNotMatch(notifyBody, /window\.postMessage/);
  assert.doesNotMatch(notifyBody, /['"]\*['"]/);
  // No other overlay-state post remains, and none targets '*'.
  assert.doesNotMatch(indexSource, /window\.postMessage\s*\([^;]*overlay-state/);
  assert.doesNotMatch(indexSource, /overlay-state[\s\S]{0,400}?['"]\*['"]/);
  console.log('PASS  W1 overlay-state structural (not behavioural)');

  // Every remaining window.postMessage(..., '*') in the bookmarklet modules
  // must be one of the non-credential types listed in CONTRACTS §5.1b, so a
  // new credential-bearing post cannot silently keep '*'.
  //
  // The list mirrors CONTRACTS §5.1b's enumeration exactly; adding a '*'
  // post without naming it there fails here.
  const EXPECTED_STAR_TYPES = new Set([
    'resize',
    'record-start',
    'record-stop',
    'record-trace',
    'capture-tab',
    'panel-state-request',
    'link-check-request',
    'asset-probe-request',
    'axe-request',
    'spelling-request',
    'dictionary-download-request',
    'projects-request',
    'carry-overlay',
    'open-options',
  ]);

  function postMessageCalls(source) {
    const calls = [];
    let index = 0;
    const marker = 'window.postMessage(';
    while ((index = source.indexOf(marker, index)) !== -1) {
      let depth = 0;
      let quote = null;
      let end = -1;
      for (let i = index + 'window.postMessage'.length; i < source.length; i += 1) {
        const ch = source[i];
        if (quote) {
          if (ch === '\\') { i += 1; continue; }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) { end = i + 1; break; }
        }
      }
      if (end === -1) throw new Error('unbalanced window.postMessage call');
      calls.push({ start: index, text: source.slice(index, end) });
      index = end;
    }
    return calls;
  }

  const files = fs.readdirSync(bookmarkletDir)
    .filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'));
  const starTypes = new Set();
  let starCalls = 0;
  for (const name of files) {
    const full = path.join(bookmarkletDir, name);
    const source = fs.readFileSync(full, 'utf8');
    for (const call of postMessageCalls(source)) {
      const isStar = /,\s*['"]\*['"]\s*\)\s*$/.test(call.text);
      const typeMatch = call.text.match(/type:\s*['"]([^'"]+)['"]/);
      if (isStar) {
        starCalls += 1;
        assert.ok(typeMatch, `${name}: '*' post must name a type: ${call.text.slice(0, 120)}`);
        const type = typeMatch[1];
        assert.ok(
          EXPECTED_STAR_TYPES.has(type),
          `${name}: '${type}' uses '*' but is not in the CONTRACTS §5.1b allow-list`,
        );
        assert.ok(
          type !== 'overlay-state' && type !== 'api-request' && type !== 'dict-request',
          `${name}: credential/result type '${type}' must not use '*'`,
        );
        starTypes.add(type);
      } else {
        // Only transport.js's own wrapper may use a computed origin.
        assert.equal(name, 'transport.js', `${name}: unexpected non-'*' window.postMessage target: ${call.text.slice(0, 120)}`);
        assert.match(call.text, /^window\.postMessage\(message, targetOrigin\(\)\)$/);
      }
    }
  }
  assert.ok(starCalls >= 14, `expected the enumerated '*' posts, saw ${starCalls}`);
  assert.ok(starTypes.has('resize') && starTypes.has('record-start') && starTypes.has('open-options'));
  assert.ok(!starTypes.has('overlay-state'));
  console.log('PASS  W1/CONTRACTS §5.1b structural allow-list (not behavioural)');
}

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, setKvsGetFailure } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi, setWebTriggerUrl } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { handler } from '../install.js';
import { captureConsoleError } from '../../../scripts/test-support/internalErrorHelpers.mjs';

const TOKEN = 'a'.repeat(64);
const INSTALL_ID = 'b'.repeat(32);

beforeEach(() => {
  resetKvs();
  resetApi();
});

test('a code link renders the code entry page', async () => {
  const res = await handler({ queryParameters: { code: 'JT-4F9K-2XQ7' } });

  assert.equal(res.statusCode, 200);
  assert.match(res.body, /JT-4F9K-2XQ7/);
  assert.match(res.body, /exchangeGuestCode/);
  // The code page exchanges the code, so it must not publish a token first.
  assert.doesNotMatch(res.body, /__jiratackConfig/);
});

test('the code page keeps the mode through the redirect', async () => {
  const res = await handler({ queryParameters: { code: 'JT-4F9K-2XQ7', mode: 'extension' } });

  assert.equal(res.statusCode, 200);
  assert.match(res.body, /mode=extension/);
});

test('the bare installer link opens an empty guest code form', async () => {
  const res = await handler({ queryParameters: {} });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /id="jt-code"/);
  assert.match(res.body, /Enter the guest code your sponsor sent you\./);
  assert.match(res.body, /value=""/);
  assert.doesNotMatch(res.body, /__jiratackConfig/);
});

test('a code link exchanges immediately without showing the code form', async () => {
  const res = await handler({ queryParameters: { code: 'JT-4F9K-2XQ7' } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /value="JT-4F9K-2XQ7"/);
  assert.match(res.body, /<form id="jt-code-form"[^>]* hidden>/);
  assert.match(res.body, /Connecting your invite/);
  assert.match(res.body, /if \(true\) \{\s*submit\(null\);/);
  assert.match(res.body, /showForm\(/);
});

test('the bare installer form does not auto-submit', async () => {
  const res = await handler({ queryParameters: {} });
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(res.body, /<form id="jt-code-form"[^>]* hidden>/);
  assert.doesNotMatch(res.body, /if \(true\) \{\s*submit\(null\);/);
  assert.match(res.body, /input\.focus\(\)/);
});

test('a token link still goes through the install phases', async () => {
  const res = await handler({ queryParameters: { token: 'a'.repeat(64) } });

  assert.equal(res.statusCode, 200);
  assert.match(res.body, /installId/);
});

// C-1: reflected XSS in the public installer page. Before the fix, any
// non-empty string was accepted as a token and phase one interpolated it into
// an inline <script> with plain JSON.stringify, so a `</script>` in the token
// closed the script element and let the rest run as markup. Invalid tokens must
// be rejected with 404 before any interpolation or KVS lookup.
test('a token carrying a reflected-XSS payload is rejected before any interpolation', async () => {
  const payloads = [
    '</script><script>alert(1)</script>',
    `${'a'.repeat(64)}<script>alert(1)</script>`, // raw < and >
    `${'a'.repeat(64)}\u2028</script>\u2029`,       // JS line terminators + break-out
    `${'a'.repeat(64)}.${'b'.repeat(32)}<`,         // composite-shaped but not clean hex
  ];

  for (const payload of payloads) {
    const res = await handler({ queryParameters: { token: payload } });

    assert.equal(res.statusCode, 404, `expected 404 for token ${JSON.stringify(payload)}`);
    assert.ok(!res.body.includes(payload), 'the raw token payload must not be reflected');
    assert.doesNotMatch(res.body, /<script[\s>]/, 'no script element may be injected from the token');
    assert.doesNotMatch(res.body, /<script>alert\(1\)<\/script>/, 'no injected script from the token');
    assert.ok(!res.body.includes('\u2028') && !res.body.includes('\u2029'), 'no raw line terminators');
  }
});

// Preserved behaviour: a clean 64-hex token still reaches phase one, which
// embeds the token as a JS string literal and appends installId to the redirect.
test('a valid 64-hex token still renders phase one with a safe token literal', async () => {
  const res = await handler({ queryParameters: { token: TOKEN } });

  assert.equal(res.statusCode, 200);
  assert.match(res.body, /installId/);
  assert.ok(res.body.includes(`var token = ${JSON.stringify(TOKEN)};`), 'token is emitted as a safe JS string literal');
  assert.doesNotMatch(res.body, /<script>alert\(1\)/);
});

// C-1 second layer: jsonForScript must neutralise all five hazards from a
// non-token interpolation, not just </script>. Drive resolveWebtriggerUrls
// through the platform webTrigger URL so the apiUrl baked into the inline
// script carries <, >, &, U+2028, U+2029 and a </script><script> break-out.
// Without the fix this used JSON.stringify, which left every one of them raw.
test('a webtrigger apiUrl escapes all five script hazards inside the inline-script JSON', async () => {
  const LSEP = String.fromCharCode(0x2028);
  const PSEP = String.fromCharCode(0x2029);
  const evilApi = `https://stub.invalid/api?lt=<&gt=>&amp=&sep=${LSEP}${PSEP}&x=</script><script>alert(1)</script>`;
  const escapedForms = ['\\u003c', '\\u003e', '\\u0026', '\\u2028', '\\u2029'];

  seedKvs({
    [`canvasTokens:${TOKEN}`]: { revoked: false },
  });
  setWebTriggerUrl('jiratack-api', evilApi);

  const res = await handler({ queryParameters: { token: TOKEN, installId: INSTALL_ID } });

  assert.equal(res.statusCode, 200);
  const configStart = res.body.indexOf('window.__jiratackConfig');
  assert.ok(configStart >= 0, 'the valid-page inline config script is rendered');
  const configScript = res.body.slice(configStart, res.body.indexOf('</script>', configStart));

  // (a) All five jsonForScript branches fire: each escape appears as a literal
  //     backslash-u sequence in the inline-script HTML source (and the body).
  for (const seq of escapedForms) {
    assert.ok(configScript.includes(seq), `inline-script JSON contains ${seq}`);
    assert.ok(res.body.includes(seq), `response body contains ${seq}`);
  }
  assert.ok(configScript.includes('\\u003c/script\\u003e'), 'the close tag is escaped as \\u003c/script\\u003e');

  // (b) No raw </script><script> break-out survives anywhere in the document,
  //     and the raw config value is never reflected.
  assert.ok(!res.body.includes('</script><script>'), 'no injected script anywhere in the document');
  assert.ok(!res.body.includes(evilApi), 'the raw config value is not reflected');

  // (c) No raw U+2028/U+2029 inside any <script> element. jsonForScript owns
  //     script contexts; the bookmarklet href is a separate, HTML-escaped
  //     javascript: URL attribute where these are ordinary characters (not
  //     script content), so scope this to <script> blocks across the whole body.
  const scriptBlocks = [...res.body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptBlocks.length >= 1, 'the page renders inline script');
  for (const [, content] of scriptBlocks) {
    assert.ok(!content.includes(LSEP) && !content.includes(PSEP), 'no raw U+2028/U+2029 inside a <script> element');
  }
});

test('a never-written installationConfig.webtriggerUrls value is ignored', async () => {
  const stale = 'https://stale.invalid/api';
  seedKvs({
    installationConfig: { webtriggerUrls: { api: stale } },
    [`canvasTokens:${TOKEN}`]: { revoked: false },
  });

  const res = await handler({ queryParameters: { token: TOKEN, installId: INSTALL_ID } });

  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes(stale), 'the obsolete config field must not override platform discovery');
  assert.ok(res.body.includes('https://stub.invalid/jiratack-api'));
});

// L-1 / D113: `mintedAfterCutover` was deleted from every invitation record and
// the expired page always says 90 days. A record with no flag (as every record
// now is) must still show the complete sentence; HEAD rendered "Invites expire."
// when the flag was absent.
test('an expired invite with no mintedAfterCutover says after 90 days (L-1)', async () => {
  const invite = {
    revoked: false,
    state: 'active',
    linkExpiresAt: Date.now() - 1000,
  };
  assert.equal('mintedAfterCutover' in invite, false, 'fixture really has no flag');
  seedKvs({ [`canvasTokens:${TOKEN}`]: invite });

  const res = await handler({ queryParameters: { token: TOKEN, installId: INSTALL_ID } });

  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Invites expire after 90 days\./);
});

// L-7: a KVS read failure used to reject out of the handler and become a bare
// platform 500. The handler now catches it, logs, and renders an actionable page.
test('a KVS read failure renders a handled 500 page instead of rejecting (L-7)', async () => {
  seedKvs({
    [`canvasTokens:${TOKEN}`]: {
      revoked: false,
      state: 'active',
      linkExpiresAt: Date.now() + 60000,
    },
  });
  setKvsGetFailure(['canvasTokens:']);

  const cap = captureConsoleError();
  let res;
  try {
    await assert.doesNotReject(async () => {
      res = await handler({ queryParameters: { token: TOKEN, installId: INSTALL_ID } });
    });
  } finally {
    cap.restore();
  }

  assert.equal(res.statusCode, 500);
  assert.match(res.body, /could not load this link/i);
  assert.ok(cap.calls.some((args) => String(args[0]).startsWith('[JiraTack] Installer page failed:')),
    'the raw failure is logged server-side');
});

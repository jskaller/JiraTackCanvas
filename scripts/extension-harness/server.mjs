import http from 'node:http';

/**
 * Fixture pages and a stub API for the extension harness.
 *
 * The pages exist because the interesting failures are CSP-shaped: a page with
 * a nonce and no 'unsafe-inline' is exactly where a bookmarklet dies and the
 * extension must still work. The stub answers the SDK's web-trigger calls so a
 * test needs no real token and no Jira. Every fixture page also enforces
 * `require-trusted-types-for 'script'`, so the whole suite runs in the world
 * where `innerHTML` throws — the Google-shaped world. `/plain` additionally
 * forbids policy creation, and `/fallback` is the one non-TT control page.
 */

const PAGE = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body>
  <h1>${title}</h1>
  <div id="target" class="card" style="padding:24px;border:1px solid #ccc">
    <p id="copy">Original headline text for the text-edit fixture.</p>
    <p id="copy2">Secondary line for the diff fixture.</p>
    <p id="copy3">First line alpha. Second line beta. Third line gamma.</p>
  </div>
  <button id="action">Do the thing</button>
  <p id="links"><a href="/plain">ok link</a> <a href="/broken-link">broken link</a></p>
  <p id="copy-typos">Please recieve the accomodation details seperately.</p>
  <p id="pack-word">Paclitaxel is used in chemotherapy.</p>
  <div style="display:none"><p id="hidden-copy">Original headline text for the text-edit fixture.</p></div>
  ${body || ''}
  <script nonce="abc" src="/page.js"></script>
</body></html>`;

const PAGE_JS = `
document.getElementById('action').addEventListener('click', function () {
  console.log('fixture-action-clicked');
});
console.log('fixture-page-loaded');
`;

/**
 * A valid uncompressed 24-bit BMP. Uniform pixels compress to nothing in a PNG
 * or SVG, but here the file is deliberately heavy for its pixel count so the
 * Large assets fixture can exercise the "heavy image file" rule.
 */
function fixtureBmp(width, height) {
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const pixelSize = rowSize * height;
  const body = Buffer.alloc(54 + pixelSize);
  body.write('BM', 0);
  body.writeUInt32LE(54 + pixelSize, 2);
  body.writeUInt32LE(54, 10);
  body.writeUInt32LE(40, 14);
  body.writeInt32LE(width, 18);
  body.writeInt32LE(height, 22);
  body.writeUInt16LE(1, 26);
  body.writeUInt16LE(24, 28);
  body.writeUInt32LE(pixelSize, 34);
  return body;
}

function pageServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/page.js') {
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Security-Policy': "script-src 'self' 'nonce-abc'",
      });
      res.end(PAGE_JS);
      return;
    }

    if (url.pathname === '/strict') {
      // nonce, no 'unsafe-inline', no 'unsafe-eval' — the bookmarklet-dead shape
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "script-src 'self' 'nonce-abc'; object-src 'none'; require-trusted-types-for 'script'",
      });
      // A long page: the paragraph that matches a reference document can sit
      // well past the first sixty blocks, which is exactly what a block cap
      // silently hides.
      const filler = Array.from({ length: 70 }, (_, index) => (
        `<p>Filler paragraph ${index} about unrelated matters and nothing in particular.</p>`
      )).join('');
      res.end(PAGE('Strict CSP fixture', `<div id="deep">${filler}<p id="deep-target">Deep paragraph about transdisciplinary accelerator mechanisms and shared resources programming.</p></div>`));
      return;
    }

    if (url.pathname === '/long') {
      // The old 60-block cap checked only the top of a page and reported a
      // result as if the whole page had been read. The typo is deliberately
      // past block 60, so finding it proves the page was scanned to the end.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      const filler = Array.from({ length: 600 }, (_, index) => (
        `<p>Filler paragraph ${index} about unrelated matters and nothing in particular.</p>`
      )).join('');
      res.end(PAGE('Long fixture', `<div id="long">${filler}<p id="long-target">This sentense sits near the end of a long page.</p><a id="long-link" href="/plain">A long headline link near the bottom of the page carries a misspelled wrod inside it.</a></div>`));
      return;
    }

    if (url.pathname === '/fr') {
      // Every word here is in the fixture French pack below, so a finding other
      // than "bonjor" means the English words were used instead. "Bart De
      // Wever" is mid-sentence: names are reported as skipped, not flagged.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Bonjour</title></head>
        <body>
          <h1>Bonjour</h1>
          <p id="fr-copy">bonjour, les informations que le patient a sont justes et claires; tandis que bonjor arrive chez Bart De Wever. l'une des informations n'est pas juste, France-Turquie arrive.</p>
          <script nonce="abc" src="/page.js"></script>
        </body></html>`);
      return;
    }

    if (url.pathname === '/it') {
      // Same words as /fr, but the pack declares ISO8859-1: a legacy upload
      // whose accented words may have been corrupted at upload time.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(`<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Legacy</title></head>
        <body>
          <h1>Legacy</h1>
          <p id="it-copy">che di la per una con non sono più anche come questo.</p>
          <script nonce="abc" src="/page.js"></script>
        </body></html>`);
      return;
    }

    if (url.pathname === '/many') {
      // 320 distinct misspellings: more than the preview's old hidden 300 cap,
      // so every one must still be marked and numbered.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      const lines = Array.from({ length: 320 }, (_, index) => {
        const word = `wrod${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}`;
        return `<p>The quick brown fox ${word} jumps over the lazy dog.</p>`;
      }).join('');
      res.end(PAGE('Many fixture', `<div id="many">${lines}</div>`));
      return;
    }

    if (url.pathname === '/split') {
      // One word, two text nodes: a mark has to span inline elements.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(PAGE('Split fixture', '<p id="split">Le mot reci<span>eve</span> est coupé par une balise.</p>'));
      return;
    }

    if (url.pathname === '/pt') {
      // A pair that parses but is not Portuguese: the run must refuse it.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(`<!doctype html><html lang="pt"><head><meta charset="utf-8"><title>Não</title></head>
        <body>
          <h1>Teste</h1>
          <p id="pt-copy">Este texto existe apenas para pedir uma verificacao.</p>
          <script nonce="abc" src="/page.js"></script>
        </body></html>`);
      return;
    }

    if (url.pathname === '/mismatch') {
      // French prose on a page that declares English. A dictionary that cannot
      // match the page must say so, not flag every word.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mismatch</title></head>
        <body>
          <h1>Mismatch</h1>
          <p id="mismatch-copy">Les informations sur le traitement sont claires et le patient va bien, tandis que les resultats arrivent demain matin avec les documents signes par le medecin du service.</p>
          <p>Le personnel du service confirme que les horaires restent les memes pour toute la semaine et que les rendez vous sont deja pris par les equipes.</p>
          <p>Nous avons recu les nouvelles listes de medicaments et les consignes pour chaque patient, avec les numeros de telephone et les adresses des centres.</p>
          <script nonce="abc" src="/page.js"></script>
        </body></html>`);
      return;
    }

    if (url.pathname === '/de') {
      // A language with no pack: the run must say so, not check it in English.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(`<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Deutsch</title></head>
        <body>
          <h1>Deutsch</h1>
          <p id="de-copy">Der Bericht ist klar und die Ergebnisse sind gut.</p>
          <script nonce="abc" src="/page.js"></script>
        </body></html>`);
      return;
    }

    if (url.pathname === '/es') {
      // Spanish page: the canvas is auto, so the language comes from `lang`.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Tratamiento</title></head>
        <body>
          <h1>Tratamiento</h1>
          <p id="es-copy">La informacion sobre el tratamiento en España es clara y el niño está bien.</p>
            <script nonce="abc" src="/page.js"></script>
        </body></html>`);
      return;
    }

    if (url.pathname === '/en-gb') {
      // British English: en-GB is a different dictionary from en-US, and both
      // share the supplement for modern vocabulary.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><title>Orthopaedic clinic</title></head>
        <body>
          <h1>Orthopaedic clinic</h1>
          <p id="en-gb-copy">We prioritise transformative care for every paediatric patient; please recieve the details.</p>
          <script nonce="abc" src="/page.js"></script>
        </body></html>`);
      return;
    }

    if (url.pathname === '/inline') {
      // montefiore shape: inline allowed, no nonce, no default-src
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "script-src 'self' 'nonce-abc' 'unsafe-inline'; require-trusted-types-for 'script'",
      });
      res.end(PAGE('Inline-allowed fixture', ''));
      return;
    }

    if (url.pathname === '/plain') {
      // The overlay must render where Trusted Types is enforced and no policy
      // can be created. This is the regression sentinel for the blank sidebar.
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "require-trusted-types-for 'script'; trusted-types 'none'",
      });
      // The deep link exists only here, so finding it proves the crawl parsed
      // this page rather than reusing the depth-0 list.
      res.end(PAGE('Plain fixture', '<a href="/only-on-plain">deep broken</a>'));
      return;
    }

    if (url.pathname === '/fallback') {
      // Control page: tab capture fails in the harness, so the SDK must fall
      // back to html2canvas. No Trusted Types enforcement on purpose.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGE('Capture fallback fixture', ''));
      return;
    }

    if (url.pathname === '/form') {
      // Same page, used to drive pin mode and the new-ticket form.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(PAGE('Form fixture', ''));
      return;
    }

    if (url.pathname === '/repeat') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(PAGE('Repeat fixture', `
  <div id="news-heading"><h2>News</h2></div>
  <p id="news-body">The News desk publishes News every day.</p>
  <footer>News</footer>`));
      return;
    }

    if (url.pathname === '/text') {
      // Same page, used to drive the text-change selection and preview.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(PAGE('Text fixture', ''));
      return;
    }

    if (url.pathname === '/grammar') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(PAGE('Grammar fixture', '<p id="grammar-copy">Their going home, and we dont know. Its a great day, and we have to much to do. Ulrich Steidl, M.D., Ph.D., Named Director, according to U.S.News.</p>'));
      return;
    }

    if (url.pathname === '/diff') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(PAGE('Diff fixture', '<p id="diff-copy">The quick brown fox jumps over the lazy dog.</p>'));
      return;
    }

    if (url.pathname === '/large-over.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="800" viewBox="0 0 1600 800"><rect width="1600" height="800" fill="#4472c4"/></svg>');
      return;
    }

    if (url.pathname === '/large-heavy.bmp') {
      const body = fixtureBmp(400, 400);
      res.writeHead(200, {
        'Content-Type': 'image/bmp',
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (url.pathname === '/large-assets') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      res.end(PAGE('Large assets fixture', '<img id="large-over" src="/large-over.svg" alt="Oversized fixture" style="width:300px;height:150px"><img id="large-heavy" src="/large-heavy.bmp" alt="Heavy fixture" width="400" height="400">'));
      return;
    }

    if (url.pathname === '/qa-500' || url.pathname === '/qa-image-500.png') {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Fixture server error');
      return;
    }

    if (url.pathname === '/all-qa') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "require-trusted-types-for 'script'" });
      const body = `
  <style>
    :root { --brand-color: #123456; --brand-font: Georgia, serif; --font-size-body: 16px; --brand-background: #ffffff; }
    body { color: #123456; background-color: #ffffff; font-family: Georgia, serif; font-size: 16px; }
    button, input, select, textarea, a { color: #123456; background-color: #ffffff; font-family: Georgia, serif; font-size: 16px; }
  </style>
  <h3 id="skip-heading">Skipped heading fixture</h3>
  <div id="dup-id">Duplicate one</div>
  <span id="dup-id">Duplicate two</span>
  <p id="off-guide" style="color:#ff0000;font-family:Arial;font-size:13px">Off-guide colour and font fixture.</p>
  <p id="dense-copy">Notwithstanding the aforementioned considerations, the implementation of comprehensive organisational restructuring initiatives necessitates considerable administrative deliberation and substantial interdisciplinary collaboration.</p>
  <button type="button" onclick="void 0">Inline handler fixture</button>
  <a id="js-link" href="javascript:void(0)">Script link fixture</a>
  <a id="broken-anchor" href="#nowhere-target">Broken anchor fixture</a>
  <input id="unlabelled-field" type="text">
  <center>Deprecated centre fixture</center>
  <img id="missing-image" src="/missing-image.png" alt="Missing image fixture">
  <img id="server-error-image" src="/qa-image-500.png" alt="Server error fixture">
  <a href="/broken-link">Broken link fixture</a>
  <a href="/qa-500">Server error link fixture</a>`;
      res.end(PAGE('All QA tools fixture', body));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
}

function apiServer(state) {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
  return http.createServer((req, res) => {
    // The SDK fetches from a page origin, so Content-Type: application/json
    // triggers a preflight. Answer it or the exchange never leaves the browser.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch (e) {
        res.writeHead(400, cors).end('{}');
        return;
      }
      const action = body.action;
      state.calls.push(action);

      const send = (payload) => {
        res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
        res.end(JSON.stringify(payload));
      };

      if (action === 'exchangeToken') {
        const canvasToken = (body.payload && body.payload.canvasToken) || '';
        if (state.guestSessions && Object.prototype.hasOwnProperty.call(state.guestSessions, canvasToken)) {
          const canvasAccess = state.guestSessions[canvasToken];
          send({
            ok: true,
            data: {
              sessionJwt: 'fixture.guest.jwt',
              expiresAt: Date.now() + 3600000,
              canvasId: null,
              canvasName: null,
              scope: 'guest_create',
              issuer: 'fixture-sponsor',
              guestId: 'fixture-guest',
              permittedCanvasKeys: canvasAccess.map((item) => item.key),
              canvasAccess,
              permittedProjects: ['TEST'],
              isAdmin: false,
              displayName: 'Fixture sponsor',
              accountId: 'fixture-sponsor',
              guestName: 'Guest Reviewer',
              guestEmail: 'guest@example.com',
              issuerName: 'Fixture sponsor',
              issuerEmail: 'sponsor@example.com',
              qaAvailable: false,
              apiUrl: state.apiUrl,
              sdkUrl: state.sdkUrl,
              installUrl: null,
              currentSdkVersion: state.sdkVersion,
              jiraBaseUrl: 'https://example.atlassian.net',
              configVersion: 1,
            },
          });
          return;
        }
        send({
          ok: true,
          data: {
            sessionJwt: 'fixture.jwt',
            expiresAt: Date.now() + 3600000,
            canvasId: 'universal',
            canvasName: 'Fixture canvas',
            scope: 'create',
            permittedProjects: ['TEST'],
            isAdmin: true,
            displayName: 'Fixture user',
            accountId: 'fixture-account-1',
            qaAvailable: true,
            apiUrl: state.apiUrl,
            sdkUrl: state.sdkUrl,
            installUrl: null,
            currentSdkVersion: state.sdkVersion,
            jiraBaseUrl: 'https://example.atlassian.net',
            configVersion: 1,
          },
        });
        return;
      }

      if (action === 'exchangeGuestCode') {
        const payload = body.payload || {};
        const compact = String(payload.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const bodyCode = compact.startsWith('JT') ? compact.slice(2) : compact;
        const expected = String(state.guestCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^JT/, '');
        if (!state.guestCode || bodyCode !== expected) {
          send({ ok: false, error: { code: 'TOKEN_INVALID', message: 'That guest code is not valid.' } });
          return;
        }
        const token = state.guestNextToken || `${'e'.repeat(64)}.${payload.installId || ''}`;
        if (state.guestNextCanvasAccess) {
          if (!state.guestSessions) state.guestSessions = {};
          state.guestSessions[token] = state.guestNextCanvasAccess;
        }
        const access = state.guestNextCanvasAccess || [];
        send({
          ok: true,
          data: {
            token,
            inviteToken: token.split('.')[0],
            installId: payload.installId || '',
            scope: 'guest_create',
            guestName: 'Guest Reviewer',
            guestEmail: 'guest@example.com',
            issuer: 'fixture-sponsor',
            issuerName: 'Fixture sponsor',
            issuerEmail: 'sponsor@example.com',
            permittedCanvasKeys: access.map((item) => item.key),
            canvasAccess: access,
            expiresAt: Date.now() + 90 * 24 * 60 * 60 * 1000,
            apiUrl: state.apiUrl,
            sdkUrl: state.sdkUrl,
            installUrl: null,
            sdkVersion: state.sdkVersion,
            currentSdkVersion: state.sdkVersion,
            canvasId: 'guest',
            canvasName: 'Guest canvases',
          },
        });
        return;
      }

      if (action === 'exchangeLoginCode') {
        const code = (body.payload || {}).code;
        if (state.loginCodeUsed || code !== state.loginCode) {
          send({ ok: false, error: { code: 'TOKEN_INVALID', message: 'This login code has expired or was already used.' } });
          return;
        }
        state.loginCodeUsed = true;
        send({
          ok: true,
          data: {
            token: 'd'.repeat(64),
            accountId: 'fixture-account-1',
            isAdmin: true,
            permittedProjects: ['TEST'],
            permittedCanvases: 'all',
            displayName: 'Fixture user',
            expiresAt: Date.now() + 90 * 24 * 60 * 60 * 1000,
            apiUrl: state.apiUrl,
            sdkUrl: state.sdkUrl,
            currentSdkVersion: state.sdkVersion,
            jiraBaseUrl: 'https://example.atlassian.net',
          },
        });
        return;
      }

      if (action === 'getPinsForCanvasAndUrl') {
        // Sticky partial flag for the truncated-notice assertion: set
        // state.forceTruncated and refreshes carry truncated:true until the
        // test clears it (a hydration fetch may consume a one-shot first).
        send({
          ok: true,
          data: {
            pins: state.pins,
            canvasName: 'Fixture canvas',
            configVersion: 1,
            truncated: state.forceTruncated === true,
          },
        });
        return;
      }

      if (action === 'getIssueTypes') {
        send({ ok: true, data: { issueTypes: [{ id: '10001', name: 'Task' }], projects: [{ key: 'TEST', name: 'Test' }] } });
        return;
      }

      // Jira's per-file ceiling, as the real action reads it (plan 6.2). Served
      // so the form's MB line is exercised instead of skipped as "advisory".
      if (action === 'attachmentLimits') {
        send({ ok: true, data: { enabled: true, uploadLimit: 10 * 1024 * 1024 } });
        return;
      }

      if (action === 'listCanvasesForUser') {
        if (state.listCanvasesOverride) {
          send({ ok: true, data: state.listCanvasesOverride });
          return;
        }
        send({
          ok: true,
          data: {
            canvases: [{
              canvasName: 'Fixture canvas',
              canvasKey: 'TEST-1',
              folder: 'Production -Nero',
              urlCount: 1,
              urls: [],
            }, {
              canvasName: 'Second canvas',
              canvasKey: 'TEST-2',
              folder: 'Zeta',
              urlCount: 0,
              urls: [],
              // Launcher switching opens the canvas's default page; /plain is
              // a plain fixture so the resumed overlay is easy to assert.
              targetUrl: state.pagesUrl ? state.pagesUrl + '/plain' : null,
            }],
          },
        });
        return;
      }

      if (action === 'qaCreateMeta') {
        const payload = body.payload || {};
        const projectKey = String(payload.projectKey || 'TEST').toUpperCase();
        state.qaMetaCalls.push({ projectKey, issueTypeId: payload.issueTypeId || null });
        const issueTypes = [
          { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1, isEpic: true },
          { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0, isEpic: false },
          { id: '10002', name: 'Bug', subtask: false, hierarchyLevel: 0, isEpic: false },
          { id: '10003', name: 'Sub-task', subtask: true, hierarchyLevel: -1, isEpic: false },
        ];
        const fieldsFor = (typeId) => {
          if (typeId === '10000') {
            return [
              { id: 'summary', name: 'Summary', required: true, kind: 'text', schemaType: 'string', system: 'summary', allowedValues: [] },
              { id: 'description', name: 'Description', required: true, kind: 'description', schemaType: 'string', system: 'description', allowedValues: [] },
              { id: 'assignee', name: 'Assignee', required: false, kind: 'user', schemaType: 'user', system: 'assignee', allowedValues: [] },
            ];
          }
          if (typeId === '10002') {
            return [
              { id: 'summary', name: 'Summary', required: true, kind: 'text', schemaType: 'string', system: 'summary', allowedValues: [] },
              { id: 'description', name: 'Description', required: true, kind: 'description', schemaType: 'string', system: 'description', allowedValues: [] },
              { id: 'customfield_10010', name: 'QA area', required: true, kind: 'select', schemaType: 'option', system: '', allowedValues: [
                { id: 'area-a', value: 'Area A', name: 'Area A' },
                { id: 'area-b', value: 'Area B', name: 'Area B' },
              ] },
              { id: 'customfield_10011', name: 'Release train', required: true, kind: 'unsupported', schemaType: 'option-with-child', system: '', allowedValues: [] },
              { id: 'assignee', name: 'Assignee', required: false, kind: 'user', schemaType: 'user', system: 'assignee', allowedValues: [] },
            ];
          }
          return [
            { id: 'summary', name: 'Summary', required: true, kind: 'text', schemaType: 'string', system: 'summary', allowedValues: [] },
            { id: 'description', name: 'Description', required: true, kind: 'description', schemaType: 'string', system: 'description', allowedValues: [] },
            { id: 'priority', name: 'Priority', required: true, kind: 'select', schemaType: 'priority', system: 'priority', allowedValues: [
              { id: '2', value: 'High', name: 'High' },
              { id: '3', value: 'Medium', name: 'Medium' },
              { id: '4', value: 'Low', name: 'Low' },
            ] },
            { id: 'assignee', name: 'Assignee', required: false, kind: 'user', schemaType: 'user', system: 'assignee', allowedValues: [] },
            { id: 'labels', name: 'Labels', required: false, kind: 'labels', schemaType: 'array', system: 'labels', allowedValues: [] },
            { id: 'duedate', name: 'Due date', required: false, kind: 'date', schemaType: 'date', system: 'duedate', allowedValues: [] },
          ];
        };
        if (payload.issueTypeId) {
          send({
            ok: true,
            data: {
              projectKey,
              issueTypeId: String(payload.issueTypeId),
              fields: fieldsFor(String(payload.issueTypeId)),
            },
          });
          return;
        }
        send({
          ok: true,
          data: {
            projectKey,
            issueTypes,
            epicType: { id: '10000', name: 'Epic', safe: true, blockedFields: [] },
          },
        });
        return;
      }

      if (action === 'qaDraft') {
        const payload = body.payload || {};
        state.qaDraftCalls += 1;
        const tool = String(payload.tool || '');
        const op = payload.op === 'get' ? 'get' : (payload.op === 'clear' ? 'clear' : 'save');
        if (op === 'get') {
          send({ ok: true, data: { draft: state.qaDrafts[tool] || null } });
          return;
        }
        if (op === 'clear') {
          delete state.qaDrafts[tool];
          send({ ok: true, data: { cleared: true } });
          return;
        }
        const incoming = payload.draft || {};
        const stored = {
          tool,
          ticket: incoming.ticket || null,
          staged: Array.isArray(incoming.staged) ? incoming.staged : [],
          skippedWords: Array.isArray(incoming.skippedWords) ? incoming.skippedWords : [],
          descriptionText: typeof incoming.descriptionText === 'string' ? incoming.descriptionText : '',
          descriptionEdited: incoming.descriptionEdited === true,
          scanAt: incoming.scanAt || null,
          cycleAt: incoming.cycleAt || null,
          updatedAt: new Date().toISOString(),
        };
        state.qaDrafts[tool] = stored;
        state.lastQaDraft = stored;
        send({ ok: true, data: { saved: true, updatedAt: stored.updatedAt, draft: stored } });
        return;
      }

      if (action === 'qaSubmit') {
        const payload = body.payload || {};
        state.qaSubmitCalls += 1;
        state.lastQaSubmit = payload;
        const tool = String(payload.tool || 'qa');
        const toolKey = tool.toUpperCase().replace(/[^A-Z0-9]/g, '-');
        const staged = Array.isArray(payload.staged) ? payload.staged : [];
        const groups = new Map();
        if (tool === 'copy-diff') {
          staged.forEach((item) => {
            const label = (item && item.label) || '';
            if (!groups.has(label)) groups.set(label, []);
            groups.get(label).push(item);
          });
        }
        if (groups.size === 0) groups.set('', tool === 'copy-diff' ? [] : staged);
        const results = [];
        const now = new Date().toISOString();
        groups.forEach((entries, label) => {
          const slot = `${tool}|${label}`;
          const existing = state.qaSubmitted[slot];
          let key = existing && existing.key;
          let created = false;
          if (!key) {
            if (label && tool === 'copy-diff') {
              state.qaTicketSeq = (state.qaTicketSeq || 0) + 1;
              key = `TEST-QA-${toolKey}-${state.qaTicketSeq}`;
            } else {
              key = `TEST-QA-${toolKey}`;
            }
            created = true;
          }
          const record = {
            key,
            tool,
            label,
            ticket: payload.ticket || {},
            staged: entries.map((item) => ({ label, finding: item && item.finding })),
            skippedWords: Array.isArray(payload.skippedWords) ? payload.skippedWords : [],
            descriptionText: payload.description && typeof payload.description.text === 'string'
              ? payload.description.text
              : '',
            descriptionEdited: Boolean(payload.description && payload.description.edited),
            scanAt: payload.scanAt || null,
            cycleAt: payload.cycleAt || null,
            submittedAt: existing && existing.submittedAt ? existing.submittedAt : now,
            updatedAt: now,
          };
          state.qaSubmitted[slot] = record;
          delete state.qaDrafts[tool];
          results.push({
            key,
            label,
            url: `https://example.atlassian.net/browse/${key}`,
            created,
            updated: !created,
          });
        });
        send({
          ok: true,
          data: {
            key: results[0] ? results[0].key : null,
            tickets: results,
            created: results.some((item) => item.created),
            updated: results.some((item) => item.updated),
            count: staged.length,
            ticket: payload.ticket || null,
          },
        });
        return;
      }

      if (action === 'qaAttach') {
        const payload = body.payload || {};
        if (state.qaAttachFailuresLeft > 0) {
          state.qaAttachFailuresLeft -= 1;
          send({ ok: false, error: { code: 'INTERNAL', message: 'Simulated attachment failure' } });
          return;
        }
        const key = String(payload.ticketKey || '');
        const record = Object.values(state.qaSubmitted || {}).find((item) => item && item.key === key);
        if (!record) {
          send({ ok: false, error: { code: 'NOT_FOUND', message: 'That ticket is not part of this page\u2019s QA work.' } });
          return;
        }
        const upload = state.uploads.get(payload.uploadId);
        state.qaAttachCalls.push({
          ticketKey: key,
          uploadId: payload.uploadId,
          filename: upload && upload.filename ? upload.filename : '',
          mimeType: upload && upload.mimeType ? upload.mimeType : '',
        });
        send({ ok: true, data: { ticketKey: key, attached: true, filename: upload && upload.filename } });
        return;
      }

      if (action === 'getPriorities') {
        send({
          ok: true,
          data: {
            priorities: [
              { id: '3', name: 'Medium' },
              { id: '2', name: 'High' },
              { id: '4', name: 'Low' },
            ],
          },
        });
        return;
      }

      if (action === 'getTransitions') {
        send({
          ok: true,
          data: {
            transitions: [{
              id: '31',
              name: 'In Progress',
              to: { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            }],
            descriptionText: null,
          },
        });
        return;
      }

      if (action === 'getStyleGuide') {
        send({ ok: true, data: { colours: [], fonts: [] } });
        return;
      }

      if (action === 'qaGetIgnore') {
        send({ ok: true, data: { terms: [] } });
        return;
      }

      if (action === 'qaGetDecisions') {
        const payload = body.payload || {};
        const key = `${payload.canvasId}:${payload.pageUrl}:${payload.tool}`;
        state.qaKeysSeen.push(key);
        send({
          ok: true,
          data: {
            decisions: (state.qaDecisions && state.qaDecisions[key]) || {},
            suppressedRules: {},
            updatedAt: null,
          },
        });
        return;
      }

      if (action === 'qaSaveDecisions') {
        const payload = body.payload || {};
        const key = `${payload.canvasId}:${payload.pageUrl}:${payload.tool}`;
        state.qaDecisions = state.qaDecisions || {};
        state.qaDecisions[key] = payload.decisions || {};
        state.lastQaSave = { key, decisions: payload.decisions || {} };
        send({
          ok: true,
          data: {
            saved: Object.keys(payload.decisions || {}).length,
            suppressed: 0,
            updatedAt: new Date().toISOString(),
          },
        });
        return;
      }

      if (action === 'qaRaise') {
        const payload = body.payload || {};
        state.lastQaRaise = payload;
        state.qaRaiseCount = (state.qaRaiseCount || 0) + 1;
        const work = Array.isArray(payload.work) ? payload.work : [];
        const tasks = work.map((item) => {
          const key = item.updateKey || `TEST-QA-${item.workRef}`;
          return {
            workRef: item.workRef,
            tool: item.tool,
            label: item.label,
            key,
            url: null,
            created: !item.updateKey,
            updated: Boolean(item.updateKey),
            emptied: (item.raised || 0) === 0,
            skipped: false,
          };
        });
        state.lastQaRaiseTasks = tasks;
        send({
          ok: true,
          data: {
            epic: { key: 'TEST-EPIC', url: null, created: state.qaRaiseCount === 1 },
            tasks,
            failed: [],
            degraded: false,
            cycleId: 'qa-test',
          },
        });
        return;
      }

      if (action === 'searchUsers') {
        // Assignable users for the project, as Jira would answer.
        const query = String((body.payload && body.payload.query) || '').toLowerCase();
        const users = [
          { accountId: 'acc-josh', displayName: 'Josh Reviewer' },
          { accountId: 'acc-sam', displayName: 'Sam Tester' },
        ].filter((user) => !query || user.displayName.toLowerCase().includes(query));
        send({ ok: true, data: { users } });
        return;
      }

      if (action === 'qaLangPack') {
        const payload = body.payload || {};
        if (payload.op === 'get') {
          // One installed upload, so the dictionary transport and the "which
          // dictionary ran" chip can be exercised. Every word in the /fr
          // fixture is here; "bonjor" deliberately is not.
          if (payload.id === 'pt') {
            send({
              ok: true,
              data: {
                id: 'pt',
                name: 'Portuguese',
                version: 1,
                aff: 'SET UTF-8\n',
                dic: '2\nola\nmundo\n',
              },
            });
            return;
          }
          if (payload.id === 'it') {
            send({
              ok: true,
              data: {
                id: 'it',
                name: 'Legacy Italian',
                version: 1,
                aff: 'SET ISO8859-1\n',
                dic: '12\nche\ndi\nla\nper\nuna\ncon\nnon\nsono\npiù\nanche\ncome\nquesto\n',
              },
            });
            return;
          }
          if (payload.id === 'fr') {
            send({
              ok: true,
              data: {
                id: 'fr',
                name: 'French',
                version: 1,
                aff: 'SET UTF-8\n',
                dic: '27\nbonjour\nles\ninformations\nque\nle\npatient\na\nsont\njustes\net\nclaires\ntandis\narrive\nchez\nune\ndes\nest\npas\njuste\nFrance\nTurquie\npour\ndans\navec\nplus\nsur\npar\n',
              },
            });
            return;
          }
          send({
            ok: false,
            error: { code: 'NOT_FOUND', message: `No ${payload.id || 'such'} dictionary is installed.` },
          });
          return;
        }
        send({
          ok: true,
          data: {
            languages: [
              { id: 'en', name: 'English', version: 4, bundled: true },
              { id: 'es', name: 'Spanish', version: 4, bundled: true },
            ],
          },
        });
        return;
      }

      if (action === 'qaWordPacks') {
        const payload = body.payload || {};
        state.qaPacks = state.qaPacks || [];
        if (payload.op === 'words') {
          send({
            ok: true,
            data: {
              id: payload.id || 'medical',
              name: 'Medical',
              version: 1,
              words: ['paclitaxel', 't-cell', 'immunotherapy'],
            },
          });
          return;
        }
        if (payload.op === 'set') {
          state.qaPacks = Array.isArray(payload.packs) ? payload.packs : [];
          send({ ok: true, data: { packs: state.qaPacks } });
          return;
        }
        send({
          ok: true,
          data: {
            packs: [
              {
                id: 'medical',
                name: 'Medical',
                sector: 'Healthcare',
                description: 'Clinical terminology.',
                version: 1,
                wordCount: 3,
                sample: true,
                enabled: state.qaPacks.includes('medical'),
              },
              {
                id: 'legal',
                name: 'Legal',
                sector: 'Legal',
                description: 'Contract terminology.',
                version: 1,
                wordCount: 3,
                sample: true,
                enabled: state.qaPacks.includes('legal'),
              },
            ],
          },
        });
        return;
      }

      if (action === 'qaDictionary') {
        const payload = body.payload || {};
        state.qaDictionary = state.qaDictionary || [];
        const word = String(payload.word || '').trim().toLowerCase();
        const has = () => state.qaDictionary.some((entry) => (entry.word || entry) === word);
        if (payload.op === 'add' && word && !has()) {
          state.qaDictionary.push({
            word,
            addedBy: 'fixture-account-1',
            addedAt: new Date().toISOString(),
          });
        }
        if (payload.op === 'remove') {
          state.qaDictionary = state.qaDictionary.filter((entry) => (entry.word || entry) !== word);
        }
        if (payload.op === 'setEnabled') {
          state.qaCustomTerms = payload.enabled !== false;
          send({ ok: true, data: { enabled: state.qaCustomTerms } });
          return;
        }
        send({
          ok: true,
          data: { words: state.qaDictionary, enabled: state.qaCustomTerms !== false },
        });
        return;
      }

      if (action === 'qaContainer') {
        const payload = body.payload || {};
        if (payload.op === 'list') {
          send({
            ok: true,
            data: {
              projectKey: payload.projectKey,
              epics: [
                { key: 'TEST-EPIC', summary: 'Round 1 QA', status: 'In progress', statusCategory: 'In Progress', assigneeId: null },
                { key: 'TEST-OLD', summary: 'Round 0 QA', status: 'Done', statusCategory: 'Done', assigneeId: null },
              ],
            },
          });
          return;
        }
        const mode = payload.mode === 'project' ? 'project' : 'epic';
        const container = {
          mode,
          epicKey: mode === 'epic' ? (payload.epicKey || 'TEST-EPIC') : null,
          projectKey: payload.projectKey || 'TEST',
          assigneeId: payload.assigneeId || null,
          assigneeName: payload.assigneeName || null,
          roundId: mode === 'epic' ? `epic:${payload.epicKey || 'TEST-EPIC'}` : `project:${payload.projectKey || 'TEST'}`,
          startedAt: new Date().toISOString(),
        };
        state.qaContainer = container;
        state.lastQaContainer = payload;
        send({ ok: true, data: { container } });
        return;
      }

      if (action === 'qaToggleFinding') {
        const payload = body.payload || {};
        state.lastQaToggle = payload;
        if (!state.qaContainer) {
          send({ ok: false, error: { code: 'NO_CONTAINER', message: 'Choose a project or an epic before filing tickets.' } });
          return;
        }
        if (payload.roundId && payload.roundId !== state.qaContainer.roundId) {
          send({ ok: false, error: { code: 'CONTAINER_MISMATCH', message: 'That ticket belongs to an earlier round.' } });
          return;
        }
        state.qaWork = state.qaWork || {};
        const label = typeof payload.label === 'string' ? payload.label : '';
        const workKey = label ? `${payload.tool}|${label}` : payload.tool;
        const current = state.qaWork[workKey] || {
          tool: payload.tool,
          label,
          key: null,
          findings: [],
        };
        const next = current.findings.filter((finding) => (
          (typeof finding === 'string' ? finding : finding && finding.key) !== (payload.finding && payload.finding.key)
        ));
        if (payload.onTicket !== false) next.push(payload.finding);
        const first = !current.key && next.length > 0;
        if (first) {
          state.qaTicketSuffix = (state.qaTicketSuffix || 0) + 1;
          current.key = label
            ? `TEST-QA-${String(payload.tool || 'x').toUpperCase()}-${state.qaTicketSuffix}`
            : `TEST-QA-${String(payload.tool || 'x').toUpperCase()}`;
        }
        current.tool = payload.tool;
        current.label = label;
        current.findings = next;
        state.qaWork[workKey] = current;
        state.qaTicketCount = (state.qaTicketCount || 0) + (first ? 1 : 0);
        send({
          ok: true,
          data: {
            key: current.key,
            action: first ? 'created' : (next.length === 0 ? 'emptied' : 'updated'),
            count: next.length,
          },
        });
        return;
      }

      if (action === 'qaDictionaries') {
        send({
          ok: true,
          data: {
            bundled: [
              { id: 'en', name: 'English' },
              { id: 'en-GB', name: 'English (UK)' },
              { id: 'es', name: 'Spanish' },
            ],
            installed: [],
            available: [{
              id: 'de',
              name: 'German',
              nativeName: 'Deutsch',
              version: '3.0.0',
              licence: 'GPL-2.0 OR GPL-3.0',
              affUrl: 'https://cdn.jsdelivr.net/npm/dictionary-de@3.0.0/index.aff',
              dicUrl: 'https://cdn.jsdelivr.net/npm/dictionary-de@3.0.0/index.dic',
              affBytes: 19199,
              dicBytes: 1118194,
              affSha256: '57fdd1b16aac2131003c91e0cf2a488becb970382a402a9ce089307301cb3ef0',
              dicSha256: 'b5c781a0cf6f285fb6b9b8ab02fbea104b987104a1efdda8a835837e89e3ec77',
            }],
          },
        });
        return;
      }

      if (action === 'qaGetTicket') {
        const payload = body.payload || {};
        const key = typeof payload.ticketKey === 'string' ? payload.ticketKey : '';
        const submitted = Object.values(state.qaSubmitted || {}).find((item) => item && item.key === key);
        const workEntry = Object.values(state.qaWork || {}).find((item) => item && item.key === key);
        if (!submitted && !workEntry) {
          send({ ok: false, error: { code: 'NOT_FOUND', message: 'That ticket is not part of this page\u2019s QA work.' } });
          return;
        }
        const record = submitted || null;
        const ticketDef = record ? record.ticket || {} : {};
        const values = ticketDef.values && typeof ticketDef.values === 'object' ? ticketDef.values : {};
        const priorityNames = { '2': 'High', '3': 'Medium', '4': 'Low' };
        const priorityValue = values.priority != null ? String(values.priority) : '';
        const priorityName = priorityNames[priorityValue] || priorityValue || (record ? 'Medium' : 'High');
        const assigneeName = values.assignee && typeof values.assignee === 'object'
          ? values.assignee.displayName || values.assignee.accountId || ''
          : (typeof values.assignee === 'string' ? values.assignee : '');
        const toolName = record
          ? ({ accessibility: 'Accessibility (WCAG 2.2)', 'style-guide': 'Style guide', spelling: 'Spelling' }[record.tool] || String(record.tool || 'QA'))
          : (workEntry.tool === 'accessibility' ? 'Accessibility (WCAG 2.2)' : String(workEntry.tool || 'QA'));
        const findings = record
          ? (record.staged || []).map((item) => item && item.finding).filter(Boolean)
          : (Array.isArray(workEntry.findings) ? workEntry.findings : []);
        const lines = findings
          .map((finding) => (typeof finding === 'string' ? finding : (finding && finding.message) || (finding && finding.key) || ''))
          .filter(Boolean);
        const container = state.qaContainer || {};
        const descriptionText = record && record.descriptionText
          ? record.descriptionText
          : [`Reviewed by Fixture user`, `[JiraTack] QA ticket ${key}`, ...lines.map((line) => `- ${line}`)].join('\n');
        send({
          ok: true,
          data: {
            ticket: {
              key,
              summary: (record && ticketDef.summary) || `[JiraTack] ${toolName}: fixture ticket`,
              status: { name: 'To Do', category: 'new' },
              priority: priorityName,
              issueType: (record && ticketDef.issueTypeName) || 'Task',
              assignee: assigneeName || container.assigneeName || '',
              reporter: 'Fixture user',
              project: { key: (record && ticketDef.projectKey) || container.projectKey || 'TEST', name: 'Test Project' },
              labels: ['jiratack', 'jiratack-qa'],
              parentKey: (record && ticketDef.parent && ticketDef.parent.epicKey) || container.epicKey || '',
              updated: (record && record.updatedAt) || '2026-12-18T12:00:00.000Z',
              descriptionText,
            },
          },
        });
        return;
      }

      if (action === 'qaGetTickets') {
        const work = Object.entries(state.qaWork || {}).map(([key, item]) => ({
          tool: item.tool || key,
          label: item.label || '',
          key: item.key,
          findings: (item.findings || []).map((finding) => (
            typeof finding === 'string' ? finding : finding && finding.key
          )),
        }));
        const tickets = work
          .filter((item) => item.key)
          .map((item) => ({
            key: item.key,
            url: null,
            tool: item.tool,
            label: item.label || '',
            roundId: state.qaContainer ? state.qaContainer.roundId : null,
            updatedAt: null,
          }));
        send({
          ok: true,
          data: {
            epic: state.qaContainer && state.qaContainer.epicKey
              ? { key: state.qaContainer.epicKey, url: null }
              : null,
            container: state.qaContainer || null,
            tickets,
            earlier: [],
            work,
            wizard: {
              drafts: Object.values(state.qaDrafts || {}),
              submitted: Object.values(state.qaSubmitted || {}),
            },
          },
        });
        return;
      }

      if (action === 'createIssue') {
        const payload = body.payload || {};
        state.lastCreateAttempt = payload;

        const respond = () => {
        if (state.createFailuresLeft > 0) {
          state.createFailuresLeft -= 1;
          send({ ok: false, error: { code: 'INTERNAL', message: 'Simulated Jira outage' } });
          return;
        }

        state.lastCreate = payload;
        state.pins = [
          ...state.pins,
          {
            key: 'TEST-9',
            summary: payload.summary || '[JiraTack] Created',
            url: payload.url,
            selector: payload.selector || null,
            pinPosition: payload.pinPosition,
            status: { name: 'To Do', category: 'new' },
            projectKey: payload.projectKey || null,
            issueTypeId: payload.issueTypeId || null,
            priorityId: payload.priorityId || null,
            parentKey: payload.parentKey || null,
            assignee: payload.assigneeAccountId
              ? { accountId: payload.assigneeAccountId, displayName: 'Assigned user' }
              : null,
            textChange: payload.textChange || null,
            createdAt: new Date().toISOString(),
          },
        ];
        send({ ok: true, data: { key: 'TEST-9', url: 'https://example.atlassian.net/browse/TEST-9' } });
        };

        if (state.createDelayMs > 0) setTimeout(respond, state.createDelayMs);
        else respond();
        return;
      }

      if (action === 'beginScreenshotUpload') {
        state.uploadSeq += 1;
        const uploadId = state.uploadSeq.toString(16).padStart(32, '0');
        state.uploads.set(uploadId, {
          chunks: [],
          mimeType: body.payload && body.payload.mimeType,
          filename: body.payload && body.payload.filename ? body.payload.filename : '',
        });
        send({ ok: true, data: { uploadId, chunkSize: 200 * 1024 } });
        return;
      }

      if (action === 'uploadScreenshotChunk') {
        const upload = state.uploads.get(body.payload && body.payload.uploadId);
        if (upload) upload.chunks.push(body.payload.data);
        send({ ok: true, data: { received: body.payload && body.payload.index } });
        return;
      }

      // The move contract the SDK must honour (D33). The real action lives in
      // Forge; here the stub only records what the client sent, so the harness
      // can prove the drag produced a selector, a position, a screenshot id and
      // a measured distance.
      if (action === 'updatePinPosition') {
        state.lastPinMove = body.payload || null;
        const upload = state.uploads.get(body.payload && body.payload.screenshotUploadId);
        state.lastPinMoveUploadBytes = upload ? upload.chunks.join('').length : 0;
        send({
          ok: true,
          data: {
            configVersion: 1,
            pin: {
              position: body.payload && body.payload.pinPosition,
              selector: body.payload && body.payload.selector,
            },
            screenshotVersion: 1,
            screenshotAttached: Boolean(upload),
            commented: true,
            warnings: [],
          },
        });
        return;
      }

      state.unmatchedActions.push(action);
      send({
        ok: false,
        error: { code: 'STUB_NO_HANDLER', message: `No harness stub exists for ${action}.` },
      });
    });
  });
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

export async function startServers({ sdkVersion, sdkUrl }) {
  const state = {
    calls: [],
    unmatchedActions: [],
    pins: [],
    sdkVersion,
    sdkUrl: sdkUrl || null,
    apiUrl: null,
    pagesUrl: null,
    uploadSeq: 0,
    uploads: new Map(),
    lastPinMove: null,
    lastPinMoveUploadBytes: 0,
    lastCreate: null,
    // Flow 1 (D46): the one-time code the dashboard would mint. Single use, so
    // a second exchange in the same run is refused.
    loginCode: 'c'.repeat(64),
    loginCodeUsed: false,
    // Simulate a slow or failing Jira so the optimistic save can be observed.
    createDelayMs: 0,
    createFailuresLeft: 0,
    // Q7 decisions: the store is per reviewer, but the harness serves one
    // reviewer, so a flat map keyed by canvas:page:tool is enough.
    qaDecisions: {},
    qaKeysSeen: [],
    lastQaSave: null,
    lastQaRaise: null,
    // D125 wizard state: drafts per tool, submitted tickets per tool/label.
    qaDrafts: {},
    qaSubmitted: {},
    lastQaDraft: null,
    lastQaSubmit: null,
    qaMetaCalls: [],
    qaDraftCalls: 0,
    qaSubmitCalls: 0,
    qaAttachCalls: [],
    qaAttachFailuresLeft: 0,
    qaTicketSeq: 0,
    // The QA fixture has the Medical pack on, so a pack word is suppressed.
    qaPacks: ['medical'],
    // Guest flows (D126): token -> permitted canvasAccess; set by a test.
    guestSessions: {},
    guestCode: null,
    guestNextToken: null,
    guestNextCanvasAccess: null,
    listCanvasesOverride: null,
  };

  const api = apiServer(state);
  state.apiUrl = await listen(api);

  const pages = pageServer();
  const pagesUrl = await listen(pages);
  state.pagesUrl = pagesUrl;

  return {
    pagesUrl,
    apiUrl: state.apiUrl,
    state,
    close: () => {
      api.close();
      pages.close();
    },
  };
}

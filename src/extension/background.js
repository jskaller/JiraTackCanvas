/**
 * JiraTack extension shell (D32).
 *
 * The SDK is injected on demand rather than declared as a content script: the
 * bundle is ~290 KB and every open tab would pay for it while idle. A toolbar
 * click injects it into the tab's isolated world, which the page's CSP does not
 * govern — that exemption is the entire reason this channel exists (D22).
 *
 * `chrome.*` with callbacks is used deliberately: Chrome, Firefox and Safari
 * all accept it, whereas the promise form is uneven across Firefox MV3 and
 * older Safari.
 */
var CONFIG_KEY = 'jiratackConfig';

// Prefixes for the versioned word-list cache (revised data flow doc §3).
// Kept at top level so enrolment changes can drop the cache: pack ids and
// small integer versions collide across installations.
var DICT_KEY_PREFIX = 'jiratack:wordlist:';

function clearDictCache(done) {
  chrome.storage.local.get(null, function (all) {
    if (chrome.runtime.lastError) {
      if (done) done();
      return;
    }
    var ours = Object.keys(all || {}).filter(function (k) {
      return k.indexOf(DICT_KEY_PREFIX) === 0;
    });
    if (ours.length === 0) {
      if (done) done();
      return;
    }
    chrome.storage.local.remove(ours, function () { if (done) done(); });
  });
}

function withConfig(cb) {
  chrome.storage.local.get([CONFIG_KEY], function (result) {
    cb((result && result[CONFIG_KEY]) || null);
  });
}

// A page running the bookmarklet exposes the same config it bootstrapped with
// (src/bookmarklet/index.js picks a safe, token-bearing view). The extension
// enrolls itself from it — no bookmark paste — and it also repairs a stale
// stored config: whichever source still exchanges successfully wins (D39).

function pickEnrollConfig(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  var out = {};
  // A page-supplied jiraBaseUrl is deliberately not read: the exchange response
  // is the authority on which Jira host the projects are fetched from (RB-1).
  var keys = ['token', 'apiUrl', 'sdkUrl', 'canvasId', 'canvasName', 'sdkVersion',
    'resumeCanvasId', 'resumeCanvasName'];
  for (var i = 0; i < keys.length; i++) {
    if (typeof candidate[keys[i]] === 'string') out[keys[i]] = candidate[keys[i]];
  }
  if (!out.token || !out.apiUrl || !/^https:\/\//i.test(out.apiUrl)) return null;
  return out;
}

// The one trusted source for the Jira base URL: the server's exchangeToken
// answer. Stored on every enrollment path, so a project fetch can only reach
// the host that issued the token, and the installer/bookmarklet paths (which
// never carried the field) get it too (RB-1, RB-2).
function serverJiraBaseUrl(data) {
  var value = data && typeof data.jiraBaseUrl === 'string' ? data.jiraBaseUrl.trim() : '';
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/i.test(value)) return '';
  return value.replace(/\/+$/, '');
}

function configWithServerBase(candidate, data) {
  var out = {};
  for (var key in candidate) {
    if (Object.prototype.hasOwnProperty.call(candidate, key) && key !== 'jiraBaseUrl') {
      out[key] = candidate[key];
    }
  }
  var base = serverJiraBaseUrl(data);
  if (base) out.jiraBaseUrl = base;
  return out;
}

function configDiffers(a, b) {
  if (!a || !b) return true;
  return a.apiUrl !== b.apiUrl || a.token !== b.token;
}

// When a config is already stored, a candidate from another origin cannot
// replace it — an attacker page could otherwise appoint its own canvas to the
// extension. A moved JiraTack webtrigger stays on the same host, so legitimate
// repairs still pass (D39).
function sameOrigin(a, b) {
  if (!a || !b) return true;
  try {
    return new URL(a.apiUrl).origin === new URL(b.apiUrl).origin;
  } catch (e) {
    return false;
  }
}

// The webtrigger host is shared by every Jira site using this app, so same
// origin alone does not identify an installation. The server-supplied
// jiraBaseUrl does: a candidate for another Jira site is a different
// installation and needs confirmation.
function sameJiraSite(a, b) {
  var aBase = serverJiraBaseUrl(a);
  var bBase = serverJiraBaseUrl(b);
  if (!aBase || !bBase) return false;
  try {
    return new URL(aBase).origin === new URL(bBase).origin;
  } catch (e) {
    return false;
  }
}

function pageSiteOrigin(sender) {
  if (!sender || !sender.tab) return null;
  var raw = sender.url || (sender.tab && sender.tab.url) || '';
  try {
    var url = new URL(String(raw));
    return url.protocol === 'https:' ? url.origin : null;
  } catch (e) {
    return null;
  }
}

function externalPageOrigin(sender) {
  if (!sender) return null;
  var raw = sender.origin || sender.url || '';
  try {
    var url = new URL(String(raw));
    return url.protocol === 'https:' ? url.origin : null;
  } catch (e) {
    return null;
  }
}

function isExtensionPage(sender) {
  var url = sender && sender.url ? String(sender.url) : '';
  return /^(chrome-extension|moz-extension):\/\//i.test(url);
}

// A config that passed an exchange may replace the stored one only when it is
// the same Jira site and webtrigger host. Anything else is staged for explicit
// confirmation on the options page; no web page or frame can silently replace
// or establish the connection (S1-01/S5-01).
function applyVerifiedConfig(config, options, cb) {
  var opts = options || {};
  withConfig(function (stored) {
    var same = stored && sameOrigin(config, stored) && sameJiraSite(config, stored);
    var direct = same
      || (!stored && opts.allowFreshStore)
      || (stored && opts.allowReplace);
    if (!opts.requireConfirmation && direct) {
      chrome.storage.local.set({ jiratackConfig: config }, function () {
        chrome.storage.local.remove(['jiratackPendingConfig'], function () {
          clearDictCache();
          if (cb) cb({ ok: true, stored: true, config: config });
        });
      });
      return;
    }
    chrome.storage.local.set({ jiratackPendingConfig: config }, function () {
      chrome.runtime.openOptionsPage();
      if (cb) cb({ ok: false, pending: true, hadStored: Boolean(stored) });
    });
  });
}

// Supplied configs are only trusted after the real API accepts the token: an
// exchange against the submitted apiUrl either succeeds for the whole config
// or the config is rejected. This is what makes the page-supplied path safe.
function validateEnrollConfig(config, cb) {
  fetch(config.apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'exchangeToken', payload: { canvasToken: config.token } }),
  }).then(function (response) {
    return response.json().then(function (body) {
      if (body && body.ok === true) {
        cb(true, null, body.data || {});
      } else {
        cb(false, (body && body.error && body.error.message) || 'The API rejected this token.');
      }
    }, function () {
      cb(false, 'The endpoint answered with something other than the JiraTack API.');
    });
  }, function () {
    cb(false, 'The endpoint could not be reached.');
  });
}

function readPageEnroll(tabId, cb) {
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    world: 'MAIN',
    func: function () {
      // D43: the guest invite page publishes the config itself, so enrollment no
      // longer needs a live overlay on the page. The candidate still has to win
      // a real exchange before it is stored.
      if (!window.__jiratackConfig) return null;
      return {
        config: window.__jiratackConfig,
        overlayLive: Boolean(window.__jiratackActiveCanvas),
      };
    },
  }, function (results) {
    if (chrome.runtime.lastError) { cb(null); return; }
    cb(results && results[0] ? results[0].result : null);
  });
}

// Flow 1 (D46). Only the Jira pages the relay runs on, plus the extension's own
// pages (the options page may reconnect), may ask for a sign-in exchange.
function trustedSender(sender) {
  var url = sender && sender.url ? String(sender.url) : '';
  if (/^(chrome-extension|moz-extension):\/\//i.test(url)) return true;
  return /^https:\/\/([a-z0-9-]+\.)*(atlassian\.net|atlassian\.com|atlassian-dev\.net)(\/|$)/i.test(url);
}

// Trade the dashboard's one-time code for the credential the SDK already knows
// how to use. The layout is identical to a pasted canvas link, so nothing
// downstream changes — only how the credential arrives.
function connectExtension(message, sendResponse, sender) {
  var apiUrl = typeof message.apiUrl === 'string' ? message.apiUrl : '';
  var code = typeof message.code === 'string' ? message.code : '';
  // Production endpoints are HTTPS. Loopback HTTP exists only so the extension
  // harness can drive this path without a certificate.
  var acceptable = /^https:\/\//i.test(apiUrl)
    || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(apiUrl);

  if (!acceptable || !/^[a-f0-9]{64}$/.test(code)) {
    sendResponse({ ok: false, reason: 'That connection request was not valid.' });
    return;
  }

  // A web page sender must be the Jira site the exchange response names. The
  // dashboard always runs on the site it is connecting, so a mismatch is a
  // stop rather than a fallthrough (S1-01). Extension pages (options, harness)
  // are internal and have no Jira tab site.
  var internal = isExtensionPage(sender);
  var siteOrigin = internal ? null : pageSiteOrigin(sender);
  if (!internal && sender && sender.tab && !siteOrigin) {
    sendResponse({ ok: false, reason: 'Untrusted origin.' });
    return;
  }
  // Web-origin connect must carry either proof that connect.js matched the
  // JiraTack Forge dashboard iframe, or the user's confirmation from the
  // in-page prompt. A bare message from any Atlassian frame is refused.
  if (!internal && !(message.verifiedDashboard === true || message.userConfirmed === true)) {
    sendResponse({ ok: false, reason: 'Untrusted origin.' });
    return;
  }

  fetch(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'exchangeLoginCode', payload: { code: code } }),
  }).then(function (response) {
    return response.json().then(function (body) { return body; }, function () { return null; });
  }).then(function (body) {
    if (!body || body.ok !== true) {
      sendResponse({
        ok: false,
        reason: (body && body.error && body.error.message) || 'JiraTack rejected the sign-in.',
      });
      return;
    }
    var data = body.data || {};
    if (!data.token) {
      sendResponse({ ok: false, reason: 'JiraTack did not return a credential.' });
      return;
    }
    var base = serverJiraBaseUrl(data);
    if (siteOrigin) {
      var baseOrigin = '';
      try {
        baseOrigin = base ? new URL(base).origin : '';
      } catch (e) {
        baseOrigin = '';
      }
      if (!baseOrigin || baseOrigin !== siteOrigin) {
        sendResponse({ ok: false, reason: 'The sign-in response did not match this Jira site.' });
        return;
      }
    }
    var config = {
      token: data.token,
      apiUrl: data.apiUrl || apiUrl,
      sdkUrl: data.sdkUrl || '',
      // The launcher: the signed-in user may reach every canvas the server
      // permits, so the extension is not bound to one canvas.
      canvasId: 'universal',
      canvasName: 'JiraTack',
      sdkVersion: data.currentSdkVersion || '',
      jiraBaseUrl: base,
      accountId: data.accountId || null,
      displayName: data.displayName || null,
      connectedVia: 'extension_login',
    };
    applyVerifiedConfig(config, {
      allowFreshStore: true,
      allowReplace: true,
    }, function (outcome) {
      if (!outcome.ok) {
        sendResponse({
          ok: false,
          reason: outcome.hadStored
            ? 'A different JiraTack installation is asking to connect. Confirm it in the extension settings tab.'
            : 'Confirm this connection in the JiraTack extension settings tab.',
        });
        return;
      }
      sendResponse({ ok: true, displayName: config.displayName, accountId: config.accountId });
    });
  }, function () {
    sendResponse({ ok: false, reason: 'The JiraTack API could not be reached.' });
  });
}

// A declared content script is not added to pages that were already open when
// the extension was installed. The user is asked to return to the JiraTack tab
// after installing, so inject the relay there now rather than making them
// reload and wonder why nothing happened.
// QA link checker (D51). The page cannot read cross-origin statuses, so the
// service worker probes them. HEAD first; GET only where HEAD is refused, with
// the body cancelled immediately so a link never downloads a file.
var LINK_CONCURRENCY = 5;
var LINK_TIMEOUT_MS = 5000;
var LINK_LIMIT = 300;

function classifyLinkStatus(status) {
  if (status >= 200 && status < 300) return 'ok';
  if (status >= 300 && status < 400) return 'redirect';
  if (status === 401 || status === 403) return 'unverified';
  if (status === 404 || status === 410) return 'broken';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'server-error';
  if (status >= 400) return 'broken';
  return 'unreachable';
}

function probeOnce(url, method) {
  return new Promise(function (resolve) {
    var controller = new AbortController();
    var timer = setTimeout(function () {
      try { controller.abort(); } catch (e) { /* ignore */ }
    }, LINK_TIMEOUT_MS);

    fetch(url, {
      method: method,
      redirect: 'follow',
      credentials: 'omit',
      signal: controller.signal,
    }).then(function (response) {
      clearTimeout(timer);
      // A ranged or plain GET stays a status check: never keep the body.
      if (method === 'GET') {
        try { if (response.body && response.body.cancel) response.body.cancel(); } catch (e) { /* ignore */ }
      }
      resolve({ status: response.status || 0, aborted: false });
    }, function (error) {
      clearTimeout(timer);
      resolve({ status: 0, aborted: Boolean(error && error.name === 'AbortError') });
    });
  });
}

async function probeLink(url) {
  var head = await probeOnce(url, 'HEAD');
  if (!head.aborted && (head.status === 405 || head.status === 501)) {
    var get = await probeOnce(url, 'GET');
    if (get.status) return get;
  }
  return head;
}

// --- Recursion (depth 1-2) -------------------------------------------------
// A linked page must be fetched to see its links. The service worker has no
// DOM, so parsing happens in the offscreen document on Chrome and inline on
// Firefox, whose background is a page.

function stripWww(host) {
  return String(host || '').toLowerCase().replace(/^www\./, '');
}

function sameSite(url, baseHost) {
  try {
    var host = stripWww(new URL(url).hostname);
    var base = stripWww(baseHost);
    if (!host || !base) return false;
    return host === base || host.indexOf('.' + base) === host.length - ('.' + base).length
      || base.indexOf('.' + host) === base.length - ('.' + host).length;
  } catch (e) {
    return false;
  }
}

function extractLinksFromHtml(html, baseUrl) {
  var doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  var seen = {};
  var links = [];
  var anchors = doc.querySelectorAll('a[href]');
  for (var index = 0; index < anchors.length; index += 1) {
    var raw = anchors[index].getAttribute('href') || '';
    if (!raw) continue;
    var absolute;
    try {
      absolute = new URL(raw, baseUrl).toString().split('#')[0];
    } catch (e) {
      continue;
    }
    if (!/^https?:\/\//i.test(absolute) || seen[absolute]) continue;
    seen[absolute] = true;
    links.push(absolute);
  }
  return { ok: true, links: links.slice(0, 500) };
}

function parseLinks(html, baseUrl) {
  if (typeof DOMParser !== 'undefined') {
    try {
      return Promise.resolve(extractLinksFromHtml(html, baseUrl));
    } catch (e) {
      return Promise.resolve({ ok: false, error: String((e && e.message) || e) });
    }
  }
  return new Promise(function (resolve) {
    ensureOffscreen(function (ok) {
      if (!ok) {
        resolve({ ok: false, error: 'The HTML parser is unavailable.' });
        return;
      }
      try {
        chrome.runtime.sendMessage({
          type: 'jiratack-parse-links',
          html: html,
          baseUrl: baseUrl,
        }, function (response) {
          void chrome.runtime.lastError;
          resolve(response || { ok: false, error: 'No parser response.' });
        });
      } catch (e) {
        resolve({ ok: false, error: String((e && e.message) || e) });
      }
    });
  });
}

async function fetchPage(url) {
  var controller = new AbortController();
  var timer = setTimeout(function () {
    try { controller.abort(); } catch (e) { /* ignore */ }
  }, LINK_TIMEOUT_MS);
  try {
    var response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      credentials: 'omit',
      signal: controller.signal,
    });
    clearTimeout(timer);
    var type = String(response.headers.get('content-type') || '').toLowerCase();
    var length = Number(response.headers.get('content-length') || 0);
    if (!response.ok || type.indexOf('text/html') === -1 || length > 2000000) {
      try { if (response.body && response.body.cancel) response.body.cancel(); } catch (e) { /* ignore */ }
      return { ok: false, status: response.status || 0 };
    }
    var html = await response.text();
    return { ok: true, status: response.status, html: html.slice(0, 500000) };
  } catch (error) {
    clearTimeout(timer);
    return { ok: false, status: 0, aborted: Boolean(error && error.name === 'AbortError') };
  }
}

async function crawlSite(startLinks, baseHost, depth, pageCap) {
  var visited = {};
  var pages = [];
  var discovered = [];
  var queue = startLinks
    .filter(function (url) { return sameSite(url, baseHost); })
    .map(function (url) { return { url: url, level: 1 }; });

  while (queue.length > 0 && pages.length < pageCap) {
    var next = queue.shift();
    if (visited[next.url]) continue;
    visited[next.url] = true;

    var page = await fetchPage(next.url);
    pages.push({
      url: next.url,
      status: page.status,
      classification: page.status === 0
        ? (page.aborted ? 'timeout' : 'unreachable')
        : classifyLinkStatus(page.status),
    });

    if (!page.ok || next.level >= depth) continue;

    var parsed = await parseLinks(page.html, next.url);
    if (!parsed || parsed.ok !== true) continue;

    parsed.links.forEach(function (link) {
      discovered.push(link);
      if (sameSite(link, baseHost) && !visited[link]) {
        queue.push({ url: link, level: next.level + 1 });
      }
    });
  }

  return { pages: pages, discovered: discovered };
}

// --- Accessibility (D51) ---------------------------------------------------
// axe-core needs a live DOM with computed styles, so it runs in the isolated
// world: injected from the package on first use, then asked for a scan.
function runAxe(tabId, sendResponse) {
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    files: ['axe.js'],
  }, function () {
    if (chrome.runtime.lastError) {
      sendResponse({ ok: false, error: chrome.runtime.lastError.message });
      return;
    }
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: function () {
        if (typeof axe === 'undefined') return { ok: false, error: 'axe did not load' };
        var tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
        function trimData(data) {
          if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
          var out = {};
          Object.keys(data).slice(0, 30).forEach(function (key) {
            var value = data[key];
            if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
              if (String(key).length <= 40) {
                out[key] = typeof value === 'string' ? value.slice(0, 200) : value;
              }
            } else if (Array.isArray(value)) {
              out[key] = value.slice(0, 8).filter(function (item) {
                return typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean';
              }).map(function (item) {
                return typeof item === 'string' ? item.slice(0, 120) : item;
              });
            }
          });
          return out;
        }
        function checks(list) {
          return (Array.isArray(list) ? list : []).slice(0, 8).map(function (check) {
            return {
              id: check.id || '',
              impact: check.impact || '',
              message: String(check.message || '').slice(0, 300),
              data: trimData(check.data),
            };
          });
        }
        function targetOf(target) {
          if (Array.isArray(target)) {
            return target.map(function (part) {
              return Array.isArray(part) ? part.join(' ') : String(part || '');
            }).join(' ').trim();
          }
          return String(target || '').trim();
        }
        function ruleSummary(violation) {
          return {
            id: violation.id,
            impact: violation.impact || 'minor',
            help: violation.help || violation.id,
            description: violation.description || '',
            helpUrl: violation.helpUrl || '',
            tags: Array.isArray(violation.tags) ? violation.tags : [],
          };
        }
        function normalizeText(value, max) {
          var text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
          return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + '\u2026';
        }
        function elementForTarget(target) {
          var selector = '';
          if (Array.isArray(target)) {
            if (target.length === 1) {
              var first = target[0];
              if (typeof first === 'string') selector = first;
              else if (Array.isArray(first) && first.length === 1 && typeof first[0] === 'string') selector = first[0];
            }
          } else if (typeof target === 'string') {
            selector = target;
          }
          if (!selector) return null;
          try {
            return document.querySelector(selector);
          } catch (e) {
            return null;
          }
        }
        function nodeText(element, html) {
          try {
            if (element) {
              return normalizeText(
                element.innerText != null && element.innerText !== '' ? element.innerText : element.textContent,
                200,
              );
            }
          } catch (e) {
            // Fall through to the serialized markup.
          }
          var raw = String(html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ');
          return normalizeText(raw, 200);
        }
        function nodeAccessibleName(element) {
          if (!element) return '';
          try {
            var labelledby = element.getAttribute('aria-labelledby');
            if (labelledby) {
              var named = labelledby.split(/\s+/).map(function (id) {
                var ref = document.getElementById(id);
                return ref ? String(ref.textContent || '') : '';
              }).join(' ');
              if (named.trim()) return normalizeText(named, 200);
            }
            var aria = element.getAttribute('aria-label');
            if (aria && aria.trim()) return normalizeText(aria, 200);
            if (axe.commons && axe.commons.text && typeof axe.commons.text.accessibleText === 'function') {
              var computed = axe.commons.text.accessibleText(element);
              if (computed && String(computed).trim()) return normalizeText(computed, 200);
            }
            var title = element.getAttribute('title');
            if (title && title.trim()) return normalizeText(title, 200);
          } catch (e) {
            // Fall back to markup-derived identity on the page side.
          }
          return '';
        }
        return axe.run(document, {
          runOnly: {
            type: 'tag',
            values: tags,
          },
        }).then(function (results) {
          var allRules = (results.passes || []).length + (results.violations || []).length
            + (results.incomplete || []).length + (results.inapplicable || []).length;
          return {
            ok: true,
            axeVersion: (axe && axe.version) || '',
            tags: tags,
            rulesRun: allRules,
            totalNodes: (results.violations || []).reduce(function (sum, violation) {
              return sum + (violation.nodes || []).length;
            }, 0),
            violations: (results.violations || []).map(function (violation) {
              var base = ruleSummary(violation);
              base.totalNodes = (violation.nodes || []).length;
              base.nodes = (violation.nodes || []).slice(0, 20).map(function (node) {
                var element = elementForTarget(node.target);
                return {
                  target: targetOf(node.target),
                  html: String(node.html || '').slice(0, 300),
                  text: nodeText(element, node.html),
                  accessibleName: nodeAccessibleName(element),
                  summary: String(node.failureSummary || ''),
                  any: checks(node.any),
                  all: checks(node.all),
                  none: checks(node.none),
                };
              });
              return base;
            }),
            incomplete: (results.incomplete || []).map(function (violation) {
              var base = ruleSummary(violation);
              base.totalNodes = (violation.nodes || []).length;
              return base;
            }),
          };
        });
      },
    }, function (results) {
      var error = chrome.runtime.lastError;
      if (error) {
        sendResponse({ ok: false, error: error.message });
        return;
      }
      sendResponse((results && results[0] && results[0].result) || { ok: false, error: 'No result' });
    });
  });
}

// --- Large assets (D51) ----------------------------------------------------
// Size is not readable from the page for cross-origin images, so the worker
// asks for headers only. A ranged GET fills in servers that omit Content-Length.

async function probeAsset(url) {
  var controller = new AbortController();
  var timer = setTimeout(function () {
    try { controller.abort(); } catch (e) { /* ignore */ }
  }, LINK_TIMEOUT_MS);
  try {
    var head = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      credentials: 'omit',
      signal: controller.signal,
    });
    clearTimeout(timer);
    var type = String(head.headers.get('content-type') || '').toLowerCase();
    var bytes = Number(head.headers.get('content-length') || 0);

    if (!bytes) {
      var rangeController = new AbortController();
      var rangeTimer = setTimeout(function () {
        try { rangeController.abort(); } catch (e) { /* ignore */ }
      }, LINK_TIMEOUT_MS);
      try {
        var ranged = await fetch(url, {
          method: 'GET',
          headers: { Range: 'bytes=0-0' },
          redirect: 'follow',
          credentials: 'omit',
          signal: rangeController.signal,
        });
        clearTimeout(rangeTimer);
        var contentRange = String(ranged.headers.get('content-range') || '');
        var match = /\/(\d+)\s*$/.exec(contentRange);
        if (match) bytes = Number(match[1]);
        try { if (ranged.body && ranged.body.cancel) ranged.body.cancel(); } catch (e) { /* ignore */ }
      } catch (e) {
        clearTimeout(rangeTimer);
      }
    }

    return { url: url, status: head.status || 0, bytes: bytes || 0, type: type };
  } catch (error) {
    clearTimeout(timer);
    return { url: url, status: 0, bytes: 0, type: '', aborted: Boolean(error && error.name === 'AbortError') };
  }
}

async function checkAssets(urls, sendResponse) {
  var list = (Array.isArray(urls) ? urls : [])
    .filter(function (url) { return typeof url === 'string' && /^https?:\/\//i.test(url); })
    .slice(0, 60);

  var results = new Array(list.length);
  var next = 0;
  async function worker() {
    for (;;) {
      var index = next;
      next += 1;
      if (index >= list.length) return;
      results[index] = await probeAsset(list[index]);
    }
  }
  var lanes = Math.min(LINK_CONCURRENCY, list.length);
  var workers = [];
  for (var lane = 0; lane < lanes; lane += 1) workers.push(worker());
  await Promise.all(workers);

  sendResponse({ ok: true, assets: results });
}

// --- Spelling (D51, D79) ---------------------------------------------------
// The engine runs in the offscreen document, which has its own thread: parsing
// a megabyte-scale dictionary on the page's main thread freezes the tab. The
// build ships every dictionary it supports, so a scan carries only a language
// id — there is nothing to register, fetch or re-prime (D79).
function runSpelling(tabId, blocks, packs, language, sendResponse) {
  var languageId = typeof language === 'string' && language ? language : 'en';

  if (!chrome.offscreen) {
    runSpellingInTab(tabId, blocks, packs, languageId, sendResponse);
    return;
  }

  ensureOffscreen(function (ready) {
    if (!ready) {
      runSpellingInTab(tabId, blocks, packs, languageId, sendResponse);
      return;
    }
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-offscreen-spelling',
        blocks: blocks,
        packs: packs,
        language: languageId,
      }, function (response) {
        void chrome.runtime.lastError;
        sendResponse(response || { ok: false, error: 'No result from the spelling engine.' });
      });
    } catch (e) {
      sendResponse({ ok: false, error: (e && e.message) || 'The spelling engine failed.' });
    }
  });
}

function runSpellingInTab(tabId, blocks, packs, language, sendResponse) {
  var packWords = Array.isArray(packs) ? packs : [];
  var lang = typeof language === 'string' ? language : 'en';
  function call() {
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: function (input, words, languageId) {
        if (typeof window.__jiratackSpelling !== 'function') {
          return { ok: false, error: 'The spelling engine did not load.' };
        }
        var answer = window.__jiratackSpelling(input, words, languageId);
        return {
          ok: true,
          blocks: answer.blocks,
          checked: answer.checked,
          unknown: answer.unknown,
          names: answer.names,
        };
      },
      args: [blocks, packWords, lang],
    }, function (results) {
      var error = chrome.runtime.lastError;
      if (error) { sendResponse({ ok: false, error: error.message }); return; }
      sendResponse((results && results[0] && results[0].result) || { ok: false, error: 'No result' });
    });
  }

  chrome.scripting.executeScript({
    target: { tabId: tabId },
    func: function () { return Boolean(window.__jiratackSpellingLoaded); },
  }, function (probe) {
    void chrome.runtime.lastError;
    var loaded = probe && probe[0] && probe[0].result === true;
    if (loaded) { call(); return; }
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      files: ['spelling.js'],
    }, function () {
      if (chrome.runtime.lastError) {
        sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      call();
    });
  });
}
// --- On-demand dictionaries (D94) ------------------------------------------
// The page asks for a catalogue entry; the worker fetches the pinned pair,
// checks its size and digest, and registers it with the spelling engine. The
// bytes never enter the page, and a page CSP cannot block the download.
var DICT_AFF_MAX = 2 * 1024 * 1024;
var DICT_DIC_MAX = 10 * 1024 * 1024;
var DICT_TOTAL_MAX = 10 * 1024 * 1024;

function dictionaryUrlOk(url, kind, code) {
  if (typeof url !== 'string' || typeof code !== 'string') return false;
  var match = url.match(/^https:\/\/cdn\.jsdelivr\.net\/npm\/(dictionary-[a-z-]+)@([0-9][^/]*)\/index\.(aff|dic)$/);
  if (!match || match[3] !== kind) return false;
  return match[1] === 'dictionary-' + code;
}

function sha256Hex(buffer) {
  if (!crypto || !crypto.subtle) return Promise.reject(new Error('The integrity check is unavailable in this browser.'));
  return crypto.subtle.digest('SHA-256', buffer).then(function (digest) {
    return Array.prototype.map.call(new Uint8Array(digest), function (byte) {
      return byte.toString(16).padStart(2, '0');
    }).join('');
  });
}

function fetchDictionaryPart(url, maxBytes, timeoutMs) {
  return new Promise(function (resolve) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () {
      if (controller) controller.abort();
      resolve({ ok: false, error: 'The dictionary download timed out.' });
    }, timeoutMs);
    fetch(url, { cache: 'no-store', signal: controller ? controller.signal : undefined })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.arrayBuffer();
      })
      .then(function (buffer) {
        clearTimeout(timer);
        if (!buffer || buffer.byteLength === 0) throw new Error('The file was empty.');
        if (buffer.byteLength > maxBytes) throw new Error('The file is larger than expected.');
        resolve({ ok: true, buffer: buffer });
      })
      .catch(function (error) {
        clearTimeout(timer);
        resolve({ ok: false, error: (error && error.message) || 'The dictionary could not be downloaded.' });
      });
  });
}

function dictionaryLoadedInOffscreen(code, cb) {
  ensureOffscreen(function (ready) {
    if (!ready) { cb(false); return; }
    try {
      chrome.runtime.sendMessage({ type: 'jiratack-offscreen-dictionary-status', code: code }, function (response) {
        void chrome.runtime.lastError;
        cb(Boolean(response && response.loaded));
      });
    } catch (e) {
      cb(false);
    }
  });
}

function registerDictionaryInOffscreen(code, aff, dic, cb) {
  ensureOffscreen(function (ready) {
    if (!ready) {
      cb({ ok: false, error: 'The spelling engine is not available in this browser.' });
      return;
    }
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-offscreen-dictionary-register',
        code: code,
        aff: aff,
        dic: dic,
      }, function (response) {
        void chrome.runtime.lastError;
        cb(response || { ok: false, error: 'No answer from the spelling engine.' });
      });
    } catch (e) {
      cb({ ok: false, error: (e && e.message) || 'The spelling engine failed.' });
    }
  });
}

function ensureSpellingInTab(tabId, cb) {
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    func: function () { return Boolean(window.__jiratackSpellingLoaded); },
  }, function (probe) {
    void chrome.runtime.lastError;
    if (probe && probe[0] && probe[0].result === true) { cb(true); return; }
    chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['spelling.js'] }, function () {
      if (chrome.runtime.lastError) { cb(false); return; }
      cb(true);
    });
  });
}

function dictionaryLoadedInTab(tabId, code, cb) {
  ensureSpellingInTab(tabId, function (ready) {
    if (!ready) { cb(false); return; }
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: function (language) {
        return typeof window.__jiratackHasDictionary === 'function'
          ? window.__jiratackHasDictionary(language) === true
          : false;
      },
      args: [code],
    }, function (result) {
      void chrome.runtime.lastError;
      cb(Boolean(result && result[0] && result[0].result === true));
    });
  });
}

function registerDictionaryInTab(tabId, code, aff, dic, cb) {
  ensureSpellingInTab(tabId, function (ready) {
    if (!ready) {
      cb({ ok: false, error: 'The spelling engine could not load on this page.' });
      return;
    }
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: function (language, affText, dicText) {
        if (typeof window.__jiratackRegisterDictionary !== 'function') {
          return { ok: false, error: 'The spelling engine did not load.' };
        }
        return window.__jiratackRegisterDictionary(language, affText, dicText);
      },
      args: [code, aff, dic],
    }, function (result) {
      var error = chrome.runtime.lastError;
      if (error) { cb({ ok: false, error: error.message }); return; }
      cb((result && result[0] && result[0].result) || { ok: false, error: 'No result' });
    });
  });
}

function downloadDictionary(message, tabId, sendResponse) {
  var code = typeof message.code === 'string' ? message.code.trim().toLowerCase() : '';
  if (!/^[a-z]{2,3}$/.test(code)) {
    sendResponse({ ok: false, error: 'That language code is not valid.' });
    return;
  }
  if (code === 'en' || code === 'es') {
    sendResponse({ ok: false, error: 'That dictionary is bundled and cannot be replaced.' });
    return;
  }
  if (!dictionaryUrlOk(message.affUrl, 'aff', code) || !dictionaryUrlOk(message.dicUrl, 'dic', code)) {
    sendResponse({ ok: false, error: 'That dictionary source is not allowed.' });
    return;
  }
  var affBytes = Number(message.affBytes) || 0;
  var dicBytes = Number(message.dicBytes) || 0;
  if (affBytes > DICT_AFF_MAX || dicBytes > DICT_DIC_MAX || affBytes + dicBytes > DICT_TOTAL_MAX) {
    sendResponse({ ok: false, error: 'That dictionary is larger than the supported limit.' });
    return;
  }

  var inOffscreen = Boolean(chrome.offscreen);
  var done = function (result) {
    sendResponse(result);
  };
  var loaded = function (isLoaded) {
    if (isLoaded) {
      sendResponse({ ok: true, code: code, cached: true });
      return;
    }
    Promise.all([
      fetchDictionaryPart(message.affUrl, DICT_AFF_MAX, 30000),
      fetchDictionaryPart(message.dicUrl, DICT_DIC_MAX, 30000),
    ]).then(function (parts) {
      if (!parts[0].ok) { done({ ok: false, error: parts[0].error || 'The .aff file could not be downloaded.' }); return; }
      if (!parts[1].ok) { done({ ok: false, error: parts[1].error || 'The .dic file could not be downloaded.' }); return; }
      var affBuffer = parts[0].buffer;
      var dicBuffer = parts[1].buffer;
      if (affBytes && affBuffer.byteLength !== affBytes) {
        done({ ok: false, error: 'The .aff file did not match its expected size.' });
        return;
      }
      if (dicBytes && dicBuffer.byteLength !== dicBytes) {
        done({ ok: false, error: 'The .dic file did not match its expected size.' });
        return;
      }
      var decoder = new TextDecoder('utf-8');
      var aff = decoder.decode(affBuffer);
      var dic = decoder.decode(dicBuffer);
      var checks = [];
      if (message.affSha256) {
        checks.push(sha256Hex(affBuffer).then(function (digest) {
          if (digest !== String(message.affSha256).toLowerCase()) throw new Error('The .aff file failed its integrity check.');
        }));
      }
      if (message.dicSha256) {
        checks.push(sha256Hex(dicBuffer).then(function (digest) {
          if (digest !== String(message.dicSha256).toLowerCase()) throw new Error('The .dic file failed its integrity check.');
        }));
      }
      Promise.all(checks).then(function () {
        if (inOffscreen) registerDictionaryInOffscreen(code, aff, dic, done);
        else registerDictionaryInTab(tabId, code, aff, dic, done);
      }).catch(function (error) {
        done({ ok: false, error: (error && error.message) || 'The dictionary failed its integrity check.' });
      });
    });
  };

  if (inOffscreen) dictionaryLoadedInOffscreen(code, loaded);
  else dictionaryLoadedInTab(tabId, code, loaded);
}

async function checkLinks(payload, sendResponse) {
  var urls = (payload && Array.isArray(payload.urls) ? payload.urls : [])
    .filter(function (url) { return typeof url === 'string' && /^https?:\/\//i.test(url); })
    .slice(0, LINK_LIMIT);

  var baseHost = (payload && typeof payload.baseHost === 'string') ? payload.baseHost : '';
  var depth = Math.min(Math.max(Number(payload && payload.depth) || 0, 0), 2);
  var pageCap = Math.min(Math.max(Number(payload && payload.pageCap) || 20, 0), 50);

  var crawled = { pages: [], discovered: [] };
  if (depth > 0 && baseHost && urls.length > 0) {
    crawled = await crawlSite(urls, baseHost, depth, pageCap);
  }

  var known = {};
  crawled.pages.forEach(function (page) { known[page.url] = page; });

  var pending = [];
  var queued = {};
  function queue(url) {
    if (!url || known[url] || queued[url]) return;
    queued[url] = true;
    pending.push(url);
  }
  urls.forEach(queue);
  crawled.discovered.forEach(queue);
  pending = pending.slice(0, Math.max(0, LINK_LIMIT - crawled.pages.length));

  var probed = new Array(pending.length);
  var next = 0;
  async function worker() {
    for (;;) {
      var index = next;
      next += 1;
      if (index >= pending.length) return;
      var outcome = await probeLink(pending[index]);
      probed[index] = {
        url: pending[index],
        status: outcome.status,
        classification: outcome.status === 0
          ? (outcome.aborted ? 'timeout' : 'unreachable')
          : classifyLinkStatus(outcome.status),
      };
    }
  }

  var lanes = Math.min(LINK_CONCURRENCY, pending.length);
  var workers = [];
  for (var lane = 0; lane < lanes; lane += 1) workers.push(worker());
  await Promise.all(workers);

  var results = crawled.pages.concat(probed);
  var counts = {};
  results.forEach(function (row) {
    counts[row.classification] = (counts[row.classification] || 0) + 1;
  });

  sendResponse({
    ok: true,
    checked: results.length,
    pagesCrawled: crawled.pages.length,
    counts: counts,
    results: results,
  });
}



function installRelayIntoOpenTabs() {
  if (!chrome.scripting || !chrome.tabs) return;
  chrome.tabs.query({
    url: ['https://*.atlassian.net/*', 'https://*.hello.atlassian-dev.net/*'],
  }, function (tabs) {
    void chrome.runtime.lastError;
    (tabs || []).forEach(function (tab) {
      if (!tab || !tab.id) return;
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['connect.js'],
      }, function () {
        void chrome.runtime.lastError;
      });
    });
  });
}

chrome.runtime.onInstalled.addListener(function () {
  installRelayIntoOpenTabs();
});

function isActive(tabId, cb) {
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    world: 'MAIN',
    func: function () { return window.__jiratackActiveCanvas || null; },
  }, function (results) {
    if (chrome.runtime.lastError) { cb(null, chrome.runtime.lastError.message); return; }
    cb(results && results[0] ? results[0].result : null, null);
  });
}

function closeOverlay(tabId) {
  delete carryOverlay[tabId];
  clearProbeToken(tabId);
  setOverlayOpen(tabId, false);
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    world: 'MAIN',
    func: function () {
      if (typeof window.__jiratackClose === 'function') window.__jiratackClose();
    },
  }, function () {
    void chrome.runtime.lastError;
  });
}

function sendToTab(tabId, payload) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, payload, function () {
    void chrome.runtime.lastError;
  });
}

// A record start that never answers must not hang the page until its own
// timeout, nor wedge the offscreen document: if nothing comes back, fail
// the tab explicitly and release any pending start (D64).
var RECORD_START_TIMEOUT_MS = 12000;
var pendingRecordStarts = {};

/**
 * Crash-surviving breadcrumb (D65). A dying service worker takes its console
 * with it, which is why a recording crash produced no evidence. chrome.storage
 * outlives the worker: each step writes here before it runs, so after a crash
 * the last row names the call that killed it.
 */
function recordBreadcrumb(step, detail) {
  try {
    chrome.storage.local.set({
      jiratackRecordTrace: { step: String(step), detail: detail ? String(detail) : '', at: Date.now() },
    }, function () {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    // Storage may be unavailable during teardown; the step is still in memory.
  }
}

/** Breadcrumb for API relay legs; chunk traffic is skipped (D68). */
function apiBreadcrumb(action, outcome) {
  if (action === 'uploadScreenshotChunk' || action === 'beginScreenshotUpload') return;
  recordBreadcrumb('api:' + action, String(outcome));
}

function clearPendingRecordStart(requestId) {
  var pending = requestId && pendingRecordStarts[requestId];
  if (pending) {
    try { clearTimeout(pending.timer); } catch (e) { /* ignore */ }
    delete pendingRecordStarts[requestId];
  }
}

function watchPendingRecordStart(requestId, tabId) {
  clearPendingRecordStart(requestId);
  var timer = setTimeout(function () {
    delete pendingRecordStarts[requestId];
    sendToTab(tabId, {
      type: 'jiratack-record-error',
      requestId: requestId,
      message: 'The recording did not start in time. Try again.',
    });
    try {
      chrome.runtime.sendMessage({ type: 'jiratack-offscreen-stop', requestId: requestId, tabId: tabId }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // The offscreen document is gone; there is nothing to release.
    }
  }, RECORD_START_TIMEOUT_MS);
  pendingRecordStarts[requestId] = { tabId: tabId, timer: timer };
}

function reportResize(tabId, ok, width, message) {
  sendToTab(tabId, {
    type: 'jiratack-resize-result',
    ok: ok === true,
    width: width === null || width === undefined ? null : Number(width),
    message: message || '',
  });
}

function ensureOffscreen(cb) {
  if (!chrome.offscreen) {
    cb(false);
    return;
  }
  chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA', 'DOM_PARSER'],
    justification: 'Record the current tab as ticket evidence, and parse fetched HTML for the QA link checker.',
  }, function () {
    var error = chrome.runtime.lastError;
    // A second start reuses the existing document. Any other failure is real.
    if (error && !/single offscreen/i.test(error.message || '')) {
      cb(false);
      return;
    }
    cb(true);
  });
}

// D51: the QA tools are a licensed extra, but the extension ships one package.
// Both gates must be open: the server said this installation has the pack, and
// the user turned it on for this browser.
/**
 * Open a page in a new tab and start JiraTack on the requested canvas.
 *
 * The dashboard cannot touch chrome.tabs, and the bookmarklet cannot be
 * clicked for the reviewer; this is the one path where "open canvas" arrives
 * with the overlay already running.
 */
function openCanvasTab(message, sendResponse, sender) {
  var url = typeof message.url === 'string' ? message.url : '';
  if (!/^https?:\/\//i.test(url)) {
    sendResponse({ ok: false, reason: 'That page cannot be opened.' });
    return;
  }
  withConfig(function (stored) {
    if (!stored) {
      sendResponse({ ok: false, reason: 'not-connected' });
      return;
    }
    // Only the connected Jira site may drive this tab-opening relay (S1-01).
    if (sender && sender.tab && !isExtensionPage(sender)) {
      var siteOrigin = pageSiteOrigin(sender);
      var storedOrigin = '';
      try {
        storedOrigin = new URL(serverJiraBaseUrl(stored)).origin;
      } catch (e) {
        storedOrigin = '';
      }
      if (!siteOrigin || !storedOrigin || siteOrigin !== storedOrigin) {
        sendResponse({ ok: false, reason: 'Untrusted origin.' });
        return;
      }
    }
    chrome.tabs.create({ url: url }, function (tab) {
      if (chrome.runtime.lastError || !tab || !tab.id) {
        sendResponse({ ok: false, reason: 'The tab could not be opened.' });
        return;
      }
      var tabId = tab.id;
      var settled = false;
      var timer = null;
      function finish() {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        startOverlay(tabId, Object.assign({}, stored, {
          canvasId: message.canvasId || null,
          canvasName: message.canvasName || null,
        }), true);
        sendResponse({ ok: true });
      }
      function listener(id, info) {
        if (id === tabId && info && info.status === 'complete') finish();
      }
      chrome.tabs.onUpdated.addListener(listener);
      // A page that never fires "complete" (a slow SPA, a hung request) must
      // not leave the dashboard waiting; inject anyway and let the SDK cope.
      timer = setTimeout(finish, 8000);
    });
  });
}

function startOverlay(tabId, config, resume) {
  chrome.storage.local.get(['jiratackQaTools'], function (pref) {
    void chrome.runtime.lastError;
    var withQa = Object.assign({}, config, {
      // D144: an admin-allocated user sees QA tools by default; the options
      // checkbox only hides them for this browser when explicitly unchecked.
      qaTools: !(pref && pref.jiratackQaTools === false),
    });
    startOverlayWithConfig(tabId, withQa, resume);
  });
}

/**
 * Inject the bridge and prove it is running.
 *
 * The SDK is useless without it: the overlay renders and then every request
 * that needs the extension hangs until its timeout. An injection can be lost
 * while a page is still navigating, so verify the marker and retry once
 * rather than injecting a half-working overlay.
 */
function injectBridge(tabId, cb) {
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    files: ['bridge.js'],
  }, function () {
    void chrome.runtime.lastError;
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: function () { return Boolean(window.__jiratackBridgeReady); },
    }, function (probe) {
      var ready = !chrome.runtime.lastError && probe && probe[0] && probe[0].result === true;
      cb(ready);
    });
  });
}

function startOverlayWithConfig(tabId, config, resume) {
  // Mint a per-overlay token before the bridge can relay any probe. It lives
  // only in the isolated world, so a page script cannot authorise itself.
  var token = makeProbeToken();
  setProbeToken(tabId, token, function () {
    injectBridge(tabId, function (ready) {
      if (!ready) {
        // One retry covers the page replacing its document mid-injection. If
        // even that fails, say so: an overlay without a bridge looks fine and
        // then hangs every request that needs the extension.
        setTimeout(function () {
          injectBridge(tabId, function (retried) {
            if (retried) {
              authorizeBridge(tabId, token, function () {
                setOverlayOpen(tabId, true, function () {
                  injectOverlaySdk(tabId, config, resume);
                });
              });
              return;
            }
            console.warn('[JiraTack] overlay not injected: the bridge could not be placed in tab', tabId);
          });
        }, 250);
        return;
      }
      authorizeBridge(tabId, token, function () {
        setOverlayOpen(tabId, true, function () {
          injectOverlaySdk(tabId, config, resume);
        });
      });
    });
  });
}

function injectOverlaySdk(tabId, config, resume) {
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    world: 'MAIN',
    files: ['sdk.js'],
  }, function () {
    if (chrome.runtime.lastError) return;
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      world: 'MAIN',
      func: function (cfg, resuming) {
        if (typeof window.__jiratackInit !== 'function') return { ok: false, reason: 'sdk-missing' };
        if (window.__jiratackActiveCanvas) {
          // A resume (re-injection after a navigation) must never close the
          // overlay it is trying to restore. Only an explicit toolbar click
          // toggles it off.
          if (resuming === true) return { ok: true, present: true };
          window.__jiratackClose();
          return { ok: true, closed: true };
        }
        window.__jiratackInit(Object.assign({}, cfg, {
          channel: 'extension',
          resumed: resuming === true,
        }));
        return { ok: true };
      },
      args: [config, resume === true],
    }, function () {
      void chrome.runtime.lastError;
    });
  });
}

// Enrollment from an allowed web origin (D43). The page still has to present a
// config the real API accepts, the page origin must match the API's webtrigger
// origin, and the user must confirm it on the extension's options page — a
// fresh install is never silently enrolled by an Atlassian page (S5-01).
chrome.runtime.onMessageExternal.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== 'jiratack-enroll') return false;
  var candidate = pickEnrollConfig(message.config);
  if (!candidate) { sendResponse({ ok: false, reason: 'invalid' }); return false; }
  var senderOrigin = externalPageOrigin(sender);
  var apiOrigin = '';
  try {
    apiOrigin = new URL(candidate.apiUrl).origin;
  } catch (e) {
    apiOrigin = '';
  }
  if (!senderOrigin || !apiOrigin || senderOrigin !== apiOrigin) {
    sendResponse({ ok: false, reason: 'origin-mismatch' });
    return false;
  }
  validateEnrollConfig(candidate, function (ok, reason, data) {
    if (!ok) { sendResponse({ ok: false, reason: 'rejected' }); return; }
    var config = configWithServerBase(candidate, data);
    applyVerifiedConfig(config, { requireConfirmation: true }, function (outcome) {
      if (!outcome.ok) {
        sendResponse({ ok: false, reason: 'confirmation-required' });
        return;
      }
      sendResponse({ ok: true });
    });
  });
  return true;
});

// Remember each window's original width so "Fit" can put it back.
var previousWidths = {};

// Tabs where the reviewer asked the overlay to survive one navigation (D40):
// a ticket click from a closed overlay. Cleared as soon as it is used.
var carryOverlay = {};

// Tabs where the reviewer has the overlay open. Unlike the one-shot carry
// above, this is a statement of intent: after every navigation the overlay is
// put back, until it is closed. A flag set during `pagehide` raced the
// document teardown and was consumed by the first redirect.
//
// It is kept in session storage, not in this worker: MV3 terminates the worker
// after half a minute idle, and an in-memory flag would silently forget that
// the reviewer was mid-review.

function overlayKey(tabId) {
  return 'overlay:' + tabId;
}

function tabConfigKey(tabId) {
  return 'tabCfg:' + tabId;
}

/**
 * The config the overlay on this tab was actually running with.
 *
 * The stored config is the extension's enrolment (often the universal
 * launcher). A canvas link carries its own canvas; re-injecting with the
 * stored config silently moves the reviewer off their canvas, and the ticket
 * sidebar then looks empty. The page's config is the truth for this tab.
 */
function sanitizeTabConfig(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  var out = {};
  var keys = ['token', 'apiUrl', 'sdkUrl', 'canvasId', 'canvasName', 'sdkVersion',
    'jiraBaseUrl', 'resumeCanvasId', 'resumeCanvasName'];
  for (var i = 0; i < keys.length; i++) {
    if (typeof candidate[keys[i]] === 'string') out[keys[i]] = candidate[keys[i]];
  }
  // The page's own config, produced by our SDK: it may point at a development
  // origin over http, which `pickEnrollConfig` rightly refuses for enrollment
  // but which is exactly what this tab is already running.
  if (!out.token || !out.apiUrl || !out.canvasId) return null;
  return out;
}

function rememberTabConfig(tabId, config, selectedCanvas, selectedCanvasName) {
  if (!chrome.storage || !chrome.storage.session) return;
  var key = tabConfigKey(tabId);
  var candidate = sanitizeTabConfig(config);
  if (candidate && candidate.canvasId === 'universal') {
    // Launcher mode must survive navigation: replacing canvasId with the
    // selected canvas turned the next page into a canvas-only overlay and lost
    // Switch Canvas. Keep the launcher and remember the choice separately.
    if (typeof selectedCanvas === 'string' && selectedCanvas.length > 0) {
      candidate.resumeCanvasId = selectedCanvas;
      if (typeof selectedCanvasName === 'string' && selectedCanvasName.length > 0) {
        candidate.resumeCanvasName = selectedCanvasName;
      }
    } else {
      delete candidate.resumeCanvasId;
      delete candidate.resumeCanvasName;
    }
  } else if (candidate && typeof selectedCanvas === 'string' && selectedCanvas.length > 0) {
    candidate.canvasId = selectedCanvas;
  }
  if (candidate) {
    var payload = {};
    payload[key] = candidate;
    chrome.storage.session.set(payload, function () { void chrome.runtime.lastError; });
  } else {
    chrome.storage.session.remove(key, function () { void chrome.runtime.lastError; });
  }
}

function setOverlayOpen(tabId, open, cb) {
  if (!chrome.storage || !chrome.storage.session) {
    if (cb) cb();
    return;
  }
  var key = overlayKey(tabId);
  var done = function () { void chrome.runtime.lastError; if (cb) cb(); };
  if (open) {
    var payload = {};
    payload[key] = true;
    chrome.storage.session.set(payload, done);
  } else {
    chrome.storage.session.remove(key, done);
  }
}

function probeTokenKey(tabId) {
  return 'probeToken:' + tabId;
}

function makeProbeToken() {
  var bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  var out = '';
  for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return 'probe-' + out;
}

function setProbeToken(tabId, token, cb) {
  if (!chrome.storage || !chrome.storage.session) {
    if (cb) cb();
    return;
  }
  var key = probeTokenKey(tabId);
  var done = function () { void chrome.runtime.lastError; if (cb) cb(); };
  if (token) {
    var payload = {};
    payload[key] = token;
    chrome.storage.session.set(payload, done);
  } else {
    chrome.storage.session.remove(key, done);
  }
}

function clearProbeToken(tabId, cb) {
  if (chrome.scripting && chrome.scripting.executeScript) {
    try {
      chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: function () { delete window.__jiratackProbeToken; },
      }, function () { void chrome.runtime.lastError; });
    } catch (e) {
      // The tab may already be gone.
    }
  }
  setProbeToken(tabId, null, cb);
}

function authorizeBridge(tabId, token, cb) {
  if (!chrome.scripting || !chrome.scripting.executeScript) {
    if (cb) cb();
    return;
  }
  try {
    chrome.scripting.executeScript({
      target: { tabId: tabId },
      // Isolated world: page scripts cannot read or set this token. Only the
      // worker can authorise the bridge to relay probe requests.
      func: function (value) { window.__jiratackProbeToken = value; },
      args: [token],
    }, function () { void chrome.runtime.lastError; if (cb) cb(); });
  } catch (e) {
    if (cb) cb();
  }
}

function probeTokenMatches(tabId, token, cb) {
  if (!chrome.storage || !chrome.storage.session || !token) {
    cb(false);
    return;
  }
  chrome.storage.session.get([probeTokenKey(tabId)], function (stored) {
    void chrome.runtime.lastError;
    cb(Boolean(stored && stored[probeTokenKey(tabId)] === token));
  });
}

function withProbeToken(sender, message, sendResponse, run) {
  if (!sender || !sender.tab || typeof sender.tab.id !== 'number') {
    sendResponse({ ok: false, error: 'No active JiraTack overlay in this tab.' });
    return;
  }
  probeTokenMatches(sender.tab.id, message.probeToken, function (tokenOk) {
    if (!tokenOk) {
      sendResponse({ ok: false, error: 'No active JiraTack overlay in this tab.' });
      return;
    }
    run();
  });
}

function withProbeGate(sender, message, sendResponse, run) {
  withProbeToken(sender, message, sendResponse, function () {
    isOverlayOpen(sender.tab.id, function (open) {
      if (!open) {
        sendResponse({ ok: false, error: 'No active JiraTack overlay in this tab.' });
        return;
      }
      run();
    });
  });
}

function isOverlayOpen(tabId, cb) {
  if (!chrome.storage || !chrome.storage.session) {
    cb(false);
    return;
  }
  chrome.storage.session.get([overlayKey(tabId)], function (stored) {
    void chrome.runtime.lastError;
    cb(Boolean(stored && stored[overlayKey(tabId)]));
  });
}

chrome.tabs.onRemoved.addListener(function (tabId) {
  delete carryOverlay[tabId];
  delete previousWidths[tabId];
  if (chrome.storage && chrome.storage.session) {
    chrome.storage.session.remove(
      ['qaPanel:' + tabId, overlayKey(tabId), tabConfigKey(tabId), probeTokenKey(tabId)],
      function () { void chrome.runtime.lastError; },
    );
  }
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  if (!changeInfo || changeInfo.status !== 'complete') return;
  var carried = Boolean(carryOverlay[tabId]);
  if (carried) delete carryOverlay[tabId];

  isOverlayOpen(tabId, function (open) {
    if (!open && !carried) return;
    chrome.tabs.get(tabId, function (tab) {
      if (chrome.runtime.lastError || !tab) return;
      var url = String(tab.url || '');
      if (!/^https?:\/\//i.test(url)) return;
      // A page the extension cannot touch (chrome://, the Web Store, a PDF).
      if (/^(chrome|edge|about|view-source|devtools):/i.test(url) || url.indexOf('chrome-extension://') === 0) return;

      withConfig(function (stored) {
        if (!stored) return;
        // The tab's own config wins: it is the canvas the reviewer was on.
        if (!chrome.storage || !chrome.storage.session) {
          startOverlay(tabId, stored, true);
          return;
        }
        chrome.storage.session.get([tabConfigKey(tabId)], function (saved) {
          void chrome.runtime.lastError;
          var tabConfig = sanitizeTabConfig(saved && saved[tabConfigKey(tabId)]);
          startOverlay(tabId, tabConfig || stored, true);
        });
      });
    });
  });
});

/**
 * The projects this browser's Jira user can raise into.
 *
 * Read with the user's own Jira session, because a web trigger has no user
 * identity and the token's project list is a snapshot from connection time.
 * `action=create` is the set Jira itself would offer when creating an issue.
 */
function loadProjects(sendResponse) {
  withConfig(function (stored) {
    var base = stored && typeof stored.jiraBaseUrl === 'string'
      ? stored.jiraBaseUrl.replace(/\/+$/, '')
      : '';
    if (!/^https:\/\/[a-z0-9.-]+/i.test(base)) {
      sendResponse({ ok: false, reason: 'No Jira base URL.' });
      return;
    }
    var url = base + '/rest/api/3/project/search?action=create&maxResults=1000';
    fetch(url, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      })
      .then(function (data) {
        var values = (data && data.values) || [];
        var projects = values
          .map(function (project) { return project && project.key; })
          .filter(function (key) { return typeof key === 'string' && key.length > 0; });
        sendResponse({ ok: true, projects: projects });
      })
      .catch(function (error) {
        sendResponse({ ok: false, reason: error && error.message ? error.message : 'Project list failed.' });
      });
  });
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message) return;

  // Flow 1 (D46): the Jira relay asks the background to sign this browser in.
  // Returning true keeps the channel open for the async reply.
  if (message.type === 'jiratack-connect') {
    if (!trustedSender(sender)) {
      sendResponse({ ok: false, reason: 'Untrusted origin.' });
      return false;
    }
    connectExtension(message, sendResponse, sender);
    return true;
  }

  if (message.type === 'jiratack-open-canvas') {
    if (!trustedSender(sender)) {
      sendResponse({ ok: false, reason: 'Untrusted origin.' });
      return false;
    }
    openCanvasTab(message, sendResponse, sender);
    return true;
  }

  if (message.type === 'jiratack-projects') {
    withProbeGate(sender, message, sendResponse, function () {
      loadProjects(sendResponse);
    });
    return true;
  }

  if (message.type === 'jiratack-link-check') {
    withProbeGate(sender, message, sendResponse, function () {
      checkLinks(message, sendResponse);
    });
    return true;
  }

  if (message.type === 'jiratack-spelling-run' && sender && sender.tab) {
    runSpelling(sender.tab.id, message.blocks, message.packs, message.language, sendResponse);
    return true;
  }

  if (message.type === 'jiratack-dictionary-download' && sender && sender.tab) {
    downloadDictionary(message, sender.tab.id, sendResponse);
    return true;
  }

  if (message.type === 'jiratack-carry-overlay' && sender && sender.tab) {
    withProbeGate(sender, message, sendResponse, function () {
      carryOverlay[sender.tab.id] = { url: message.url || '' };
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'jiratack-guest-config' && sender && sender.tab) {
    withProbeToken(sender, message, sendResponse, function () {
      var incoming = message.config && typeof message.config === 'object' ? message.config : null;
      if (!incoming || typeof incoming.token !== 'string' || !incoming.token) {
        sendResponse({ ok: false, error: 'Invalid guest code configuration.' });
        return;
      }
      withConfig(function (stored) {
        if (!stored || !stored.apiUrl) {
          sendResponse({ ok: false, error: 'JiraTack is not connected.' });
          return;
        }
        var storedToken = typeof stored.token === 'string' ? stored.token : '';
        // D126: only an existing guest connection can be moved to another guest
        // code, and only to a composite guest credential.
        var guestToken = /^[a-f0-9]{64}\.[a-f0-9]{32}$/;
        if (!guestToken.test(storedToken) || !guestToken.test(incoming.token)) {
          sendResponse({ ok: false, error: 'Not a guest connection.' });
          return;
        }
        var candidate = Object.assign({}, stored, {
          token: incoming.token,
          canvasId: 'guest',
          canvasName: 'Guest canvases',
        });
        validateEnrollConfig({ token: candidate.token, apiUrl: candidate.apiUrl }, function (ok, reason, data) {
          if (!ok) {
            sendResponse({ ok: false, error: reason || 'The guest code could not be verified.' });
            return;
          }
          chrome.storage.local.set({ jiratackConfig: configWithServerBase(candidate, data) }, function () {
            clearDictCache();
            sendResponse({ ok: true });
          });
        });
      });
    });
    return true;
  }

  if (message.type === 'jiratack-overlay-state' && sender && sender.tab) {
    if (message.open === true) {
      withProbeToken(sender, message, sendResponse, function () {
        rememberTabConfig(sender.tab.id, message.config, message.selectedCanvas, message.selectedCanvasName);
        setOverlayOpen(sender.tab.id, true, function () {
          sendResponse({ ok: true });
        });
      });
      return true;
    }
    // A close ends the probe capability: the isolated-world token is cleared,
    // so a page script cannot re-open the gate by posting overlay-state
    // open:true after the reviewer closed the overlay (RB-5). Re-opening goes
    // through the toolbar, which mints a fresh token. Any pending carry is
    // dropped too (S5-02).
    delete carryOverlay[sender.tab.id];
    rememberTabConfig(sender.tab.id, null);
    clearProbeToken(sender.tab.id, function () {
      setOverlayOpen(sender.tab.id, false, function () {
        sendResponse({ ok: true });
      });
    });
    return true;
  }

  if (message.type === 'jiratack-panel-state' && sender && sender.tab) {
    // Keyed by the sender's tab, which the page cannot name itself. Session
    // storage is per browser session and survives navigations and origins.
    var panelKey = 'qaPanel:' + sender.tab.id;
    if (!chrome.storage || !chrome.storage.session) {
      sendResponse({ ok: false, value: null });
      return false;
    }
    if (message.op === 'set') {
      var payload = {};
      payload[panelKey] = message.value && typeof message.value === 'object'
        ? message.value
        : null;
      chrome.storage.session.set(payload, function () {
        void chrome.runtime.lastError;
        sendResponse({ ok: true, value: null });
      });
      return true;
    }
    chrome.storage.session.get([panelKey], function (stored) {
      void chrome.runtime.lastError;
      sendResponse({ ok: true, value: (stored && stored[panelKey]) || null });
    });
    return true;
  }

  if (message.type === 'jiratack-asset-check') {
    withProbeGate(sender, message, sendResponse, function () {
      checkAssets(message.urls, sendResponse);
    });
    return true;
  }

  if (message.type === 'jiratack-axe-run' && sender && sender.tab) {
    runAxe(sender.tab.id, sendResponse);
    return true;
  }

  if (message.type === 'jiratack-open-options') {
    // Opened by the reviewer from the dock's gate hint (D77). The extension's
    // ID is per install, so a URL cannot be handed out; the browser opens the
    // page by itself.
    try {
      chrome.runtime.openOptionsPage(function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // Older engines without openOptionsPage: nothing more we can do here.
    }
    return;
  }

  if (message.type === 'jiratack-capture-tab' && sender && sender.tab) {
    // captureVisibleTab always captures the active tab; make sure it is the
    // tab that owns this overlay, even if the reviewer switched away.
    var captureTabId = sender.tab.id;
    var captureRequestId = message.requestId;
    // The first capture commonly loses the race against the tab/window
    // activation just requested (the log showed it failing after ~600 ms and
    // falling back to a 5.5 s in-page raster). Retry once after the frame
    // lands; the page keeps its own timeout either way.
    function captureAttempt(remaining) {
      chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' }, function (dataUrl) {
        var error = chrome.runtime.lastError;
        if (!error && dataUrl) {
          sendToTab(captureTabId, {
            type: 'jiratack-capture-tab-result',
            requestId: captureRequestId,
            dataUrl: dataUrl,
          });
          return;
        }
        if (remaining > 0) {
          setTimeout(function () { captureAttempt(remaining - 1); }, 150);
          return;
        }
        sendToTab(captureTabId, {
          type: 'jiratack-capture-tab-result',
          requestId: captureRequestId,
          dataUrl: null,
        });
      });
    }
    chrome.tabs.update(captureTabId, { active: true }, function () {
      void chrome.runtime.lastError;
      chrome.windows.update(sender.tab.windowId, { focused: true }, function () {
        void chrome.runtime.lastError;
        captureAttempt(3);
      });
    });
    return;
  }

  if (message.type === 'jiratack-record-start' && sender && sender.tab) {
    var tabId = sender.tab.id;
    var requestId = message.requestId;
    recordBreadcrumb('received', 'tab ' + tabId);
    ensureOffscreen(function (ok) {
      recordBreadcrumb(ok ? 'offscreen-ready' : 'offscreen-failed');
      if (!ok) {
        sendToTab(tabId, {
          type: 'jiratack-record-error',
          requestId: requestId,
          message: 'Current-tab recording is not available in this browser.',
        });
        return;
      }
      if (!chrome.tabCapture) {
        recordBreadcrumb('no-tabcapture-api');
        sendToTab(tabId, {
          type: 'jiratack-record-error',
          requestId: requestId,
          message: 'Current-tab recording is not available in this browser.',
        });
        return;
      }
      // Mint here as well: the worker-minted id is the one that works (D66
      // proved the offscreen document cannot mint in Brave), and the
      // document's own attempt is only a fallback.
      recordBreadcrumb('getMediaStreamId-calling');
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, function (streamId) {
        var error = chrome.runtime.lastError;
        if (error || !streamId) {
          recordBreadcrumb('getMediaStreamId-failed', error ? error.message : 'no stream id');
          sendToTab(tabId, {
            type: 'jiratack-record-error',
            requestId: requestId,
            message: error ? error.message : 'The current tab could not be captured.',
          });
          return;
        }
        recordBreadcrumb('getMediaStreamId-ok');
        watchPendingRecordStart(requestId, tabId);
        chrome.runtime.sendMessage({
          type: 'jiratack-offscreen-start',
          streamId: streamId,
          requestId: requestId,
          tabId: tabId,
          mode: message.mode || null,
        }, function () {
          void chrome.runtime.lastError;
        });
        recordBreadcrumb('offscreen-start-sent');
      });
    });
    return;
  }

  if (message.type === 'jiratack-record-stop' && sender && sender.tab) {
    // The stop supersedes any pending start for this request: disarm the
    // watchdog so it cannot kill a successor's live recorder (D64).
    clearPendingRecordStart(message.requestId);
    chrome.runtime.sendMessage({
      type: 'jiratack-offscreen-stop',
      requestId: message.requestId,
      tabId: sender.tab.id,
    }, function () {
      void chrome.runtime.lastError;
    });
    return;
  }

  if (message.type === 'jiratack-record-trace' && sender && sender.tab) {
    // The previous attempt's last breadcrumb survives a worker crash, so the
    // page can report where a crashed attempt died (D65).
    chrome.storage.local.get(['jiratackRecordTrace'], function (result) {
      void chrome.runtime.lastError;
      var trace = result && result.jiratackRecordTrace ? result.jiratackRecordTrace : null;
      sendToTab(sender.tab.id, {
        type: 'jiratack-record-trace-result',
        requestId: message.requestId,
        trace: trace,
      });
    });
    return;
  }

  if (message.type === 'jiratack-offscreen-started'
    || message.type === 'jiratack-offscreen-result'
    || message.type === 'jiratack-offscreen-result-chunk'
    || message.type === 'jiratack-offscreen-error') {
    clearPendingRecordStart(message.requestId);
    recordBreadcrumb(message.type.replace('jiratack-offscreen-', 'offscreen-'), message.message || '');
    sendToTab(message.tabId, {
      type: message.type.replace('jiratack-offscreen-', 'jiratack-record-'),
      requestId: message.requestId,
      dataUrl: message.dataUrl,
      index: message.index,
      total: message.total,
      data: message.data,
      message: message.message,
    });
    return;
  }

  if (message.type === 'jiratack-connect-config') {
    if (!isExtensionPage(sender)) {
      sendResponse({ ok: false, reason: 'Untrusted origin.' });
      return false;
    }
    var connectCandidate = pickEnrollConfig(message.config);
    if (!connectCandidate) { sendResponse({ ok: false, reason: 'That link is not a JiraTack canvas link.' }); return true; }
    validateEnrollConfig(connectCandidate, function (ok, reason, data) {
      if (!ok) { sendResponse({ ok: false, reason: reason || 'That token was rejected.' }); return; }
      chrome.storage.local.set({ jiratackConfig: configWithServerBase(connectCandidate, data) }, function () {
        chrome.storage.local.remove(['jiratackPendingConfig'], function () {
          clearDictCache();
          sendResponse({ ok: true });
        });
      });
    });
    return true;
  }

  if (message.type === 'jiratack-replace-config') {
    if (!isExtensionPage(sender)) {
      sendResponse({ ok: false, reason: 'Untrusted origin.' });
      return false;
    }
    chrome.storage.local.get(['jiratackPendingConfig'], function (result) {
      var candidate = result && result.jiratackPendingConfig;
      if (!candidate || typeof candidate !== 'object') {
        sendResponse({ ok: false, reason: 'There is no pending connection to confirm.' });
        return;
      }
      if (typeof candidate.apiUrl !== 'string' || typeof candidate.token !== 'string'
        || !candidate.apiUrl || !candidate.token) {
        sendResponse({ ok: false, reason: 'That connection request was not valid.' });
        return;
      }
      validateEnrollConfig(candidate, function (ok, reason, data) {
        if (!ok) {
          sendResponse({ ok: false, reason: reason || 'That connection could not be verified.' });
          return;
        }
        chrome.storage.local.set({ jiratackConfig: configWithServerBase(candidate, data) }, function () {
          chrome.storage.local.remove(['jiratackPendingConfig'], function () {
            clearDictCache();
            sendResponse({ ok: true });
          });
        });
      });
    });
    return true;
  }

  if (message.type === 'jiratack-api' && sender && sender.tab) {
    var apiTabId = sender.tab.id;
    var apiRequestId = message.requestId;
    var apiUrl = typeof message.apiUrl === 'string' ? message.apiUrl : '';
    var action = (message.payload && message.payload.action) || 'unknown';
    // Chunk traffic is frequent and already bounded; everything else is
    // breadcrumbed so a worker death during a save names the call (D68).
    var isChunk = action === 'uploadScreenshotChunk' || action === 'beginScreenshotUpload';
    if (!isChunk) recordBreadcrumb('api:' + action, 'sent');
    withConfig(function (stored) {
      // Only the configured endpoint: a page cannot use this as an open proxy.
      if (!stored || !stored.apiUrl || apiUrl !== stored.apiUrl) {
        sendToTab(apiTabId, {
          type: 'jiratack-api-result',
          requestId: apiRequestId,
          error: 'That endpoint is not the configured JiraTack API.',
        });
        return;
      }
      fetch(apiUrl, {
        method: 'POST',
        headers: message.headers && typeof message.headers === 'object' ? message.headers : { 'Content-Type': 'application/json' },
        body: JSON.stringify(message.payload || {}),
      }).then(function (response) {
        return response.text().then(function (text) {
          var body = null;
          try { body = JSON.parse(text); } catch (e) { body = null; }
          apiBreadcrumb(action, response.status);
          sendToTab(apiTabId, {
            type: 'jiratack-api-result',
            requestId: apiRequestId,
            ok: response.ok,
            status: response.status,
            body: body,
            text: text,
            contentType: (response.headers && response.headers.get('content-type')) || '',
          });
        }, function (error) {
          // Reading the body can fail on its own; unhandled, it terminates the
          // worker mid-request (D68). Report it like any other failure.
          apiBreadcrumb(action, 'body-failed');
          sendToTab(apiTabId, {
            type: 'jiratack-api-result',
            requestId: apiRequestId,
            error: (error && error.message) || 'The response could not be read.',
          });
        });
      }, function (error) {
        apiBreadcrumb(action, 'fetch-failed');
        sendToTab(apiTabId, {
          type: 'jiratack-api-result',
          requestId: apiRequestId,
          error: (error && error.message) || 'The request failed.',
        });
      });
    });
    return;
  }

  // Versioned dictionary cache (revised data flow doc §3). Uploaded packs are
  // the largest thing the API serves and the page re-fetched them on every
  // load. One copy per pack lives in chrome.storage.local under a byte budget
  // with oldest-first eviction; hits never touch the network or Forge.
  // DICT_KEY_PREFIX lives at top level (enrolment switches clear the cache).
  var DICT_BUDGET_BYTES = 8 * 1024 * 1024;

  function dictCacheKey(kind, id) {
    return DICT_KEY_PREFIX + String(kind || '') + ':' + String(id || '');
  }

  function dictEntryBytes(entry) {
    try {
      var text = JSON.stringify(entry && entry.data);
      if (typeof Buffer !== 'undefined' && Buffer.byteLength) return Buffer.byteLength(text, 'utf8');
      return text.length;
    } catch (e) {
      return 0;
    }
  }

  function storeDictEntry(kind, id, entry, done) {
    var key = dictCacheKey(kind, id);
    var size = dictEntryBytes(entry);
    chrome.storage.local.get(null, function (all) {
      if (chrome.runtime.lastError) {
        done(false);
        return;
      }
      var ours = [];
      var used = 0;
      Object.keys(all || {}).forEach(function (k) {
        if (k === key || k.indexOf(DICT_KEY_PREFIX) !== 0) return;
        var entryBytes = dictEntryBytes(all[k]);
        used += entryBytes;
        ours.push({ key: k, at: (all[k] && all[k].storedAt) || 0, bytes: entryBytes });
      });
      ours.sort(function (a, b) { return a.at - b.at; });
      var remove = [];
      while (used + size > DICT_BUDGET_BYTES && ours.length > 0) {
        var victim = ours.shift();
        used -= victim.bytes;
        remove.push(victim.key);
      }
      entry.storedAt = Date.now();
      var save = {};
      save[key] = entry;
      var apply = function () {
        chrome.storage.local.set(save, function () {
          done(!chrome.runtime.lastError);
        });
      };
      if (remove.length > 0) {
        chrome.storage.local.remove(remove, function () { apply(); });
      } else {
        apply();
      }
    });
  }

  if (message.type === 'jiratack-dict' && sender && sender.tab) {
    (function handleDict() {
      var dictTabId = sender.tab.id;
      var dictRequestId = message.requestId;
      var dictKind = typeof message.kind === 'string' && message.kind ? message.kind : '';
      var dictId = typeof message.id === 'string' ? message.id : '';
      var dictVersion = message.version;
      var dictUrl = typeof message.apiUrl === 'string' ? message.apiUrl : '';
      var cacheKey = dictCacheKey(dictKind, dictId);
      var reply = function (payload) {
        payload.type = 'jiratack-dict-result';
        payload.requestId = dictRequestId;
        sendToTab(dictTabId, payload);
      };
      withConfig(function (stored) {
        // Only the configured endpoint and a named list: same proxy guard as
        // jiratack-api, plus the kind and id the page asked about.
        if (!stored || !stored.apiUrl || dictUrl !== stored.apiUrl || !dictKind || !dictId) {
          reply({ error: 'That endpoint is not the configured JiraTack API.' });
          return;
        }
        chrome.storage.local.get([cacheKey], function (found) {
          var hit = !chrome.runtime.lastError && found ? found[cacheKey] : null;
          if (hit && hit.version && String(hit.version) === String(dictVersion) && hit.data) {
            hit.storedAt = Date.now();
            var touch = {};
            touch[cacheKey] = hit;
            chrome.storage.local.set(touch, function () { void chrome.runtime.lastError; });
            reply({ ok: true, cached: true, data: hit.data });
            return;
          }
          fetch(dictUrl, {
            method: 'POST',
            headers: message.headers && typeof message.headers === 'object' ? message.headers : { 'Content-Type': 'application/json' },
            body: JSON.stringify(message.payload || {}),
          }).then(function (response) {
            return response.text().then(function (text) {
              var body = null;
              try { body = JSON.parse(text); } catch (e) { body = null; }
              var data = body && body.ok === true ? body.data : null;
              // Cacheable means versioned: a falsy version is "no record",
              // and caching that would pin a transient empty read forever.
              if (data && data.version) {
                storeDictEntry(dictKind, dictId, {
                  version: data.version,
                  data: data,
                }, function () { void chrome.runtime.lastError; });
                reply({ ok: true, cached: false, data: data });
                return;
              }
              // Errors and unversioned answers pass through uncached — except a
              // NOT_FOUND, which means the pack was deleted server-side and
              // the cached copy must go with it rather than serve stale words.
              if (!data && body && body.error && body.error.code === 'NOT_FOUND') {
                chrome.storage.local.remove([cacheKey], function () { void chrome.runtime.lastError; });
              }
              reply({ ok: !!data, data: data, error: (body && body.error && body.error.message) || undefined });
            });
          }, function (error) {
            reply({ error: (error && error.message) || 'The request failed.' });
          });
        });
      });
    }());
    return;
  }

  if (message.type !== 'jiratack-resize' || !sender || !sender.tab) return;
  withProbeGate(sender, message, sendResponse, function () {
  sendResponse({ ok: true });
  var windowId = sender.tab.windowId;

  if (message.width === null) {
    var restore = previousWidths[windowId];
    if (restore) {
      // Fit must undo both things a preset can change: the width and the
      // window state (a preset normalises a maximised/full-screen window).
      chrome.windows.update(windowId, { state: 'normal', width: restore.width }, function () {
        void chrome.runtime.lastError;
        if (restore.state && restore.state !== 'normal') {
          chrome.windows.update(windowId, { state: restore.state }, function () {
            void chrome.runtime.lastError;
          });
        }
      });
      delete previousWidths[windowId];
    }
    return;
  }

  var width = Number(message.width);
  if (!isFinite(width) || width < 320 || width > 2560) return;
  var chromeWidth = Number(message.chromeWidth) || 0;
  var sidebarWidth = Number(message.sidebarWidth) || 0;
  var reportTabId = sender.tab.id;

  chrome.windows.get(windowId, function (current) {
    if (chrome.runtime.lastError || !current) {
      reportResize(reportTabId, false, null, 'The browser window could not be read.');
      return;
    }
    if (!previousWidths[windowId]) {
      previousWidths[windowId] = { width: current.width, state: current.state || 'normal' };
    }
    var target = Math.round(width + chromeWidth + sidebarWidth);

    function apply() {
      chrome.windows.update(windowId, { width: target }, function () {
        var updateError = chrome.runtime.lastError;
        // Chrome ignores `width` on a maximised or full-screen window, and it
        // says nothing when it does. Re-read the window and tell the page, so a
        // preset that cannot apply is visible instead of silently dead.
        chrome.windows.get(windowId, function (after) {
          var refused = Boolean(updateError) || !after
            || Math.abs(Number(after.width) - target) > 4;
          if (refused) {
            reportResize(
              reportTabId,
              false,
              after ? after.width : null,
              'Chrome refused the window size — the window may be maximised or full-screen.',
            );
          } else {
            reportResize(reportTabId, true, after.width, '');
          }
        });
      });
    }

    // A maximised/full-screen window ignores width changes, so normalise the
    // state first. The original state is remembered and Fit puts it back.
    if (current.state && current.state !== 'normal') {
      chrome.windows.update(windowId, { state: 'normal' }, function () {
        void chrome.runtime.lastError;
        apply();
      });
      return;
    }
    apply();
  });
  });
  return true;
});

chrome.action.onClicked.addListener(function (tab) {
  if (!tab || !tab.id) return;
  isActive(tab.id, function (active, error) {
    // Restricted pages (chrome://, the Web Store, PDF viewer) refuse injection.
    if (error) return;
    if (active) { closeOverlay(tab.id); return; }

    withConfig(function (stored) {
      readPageEnroll(tab.id, function (page) {
        var candidate = page && pickEnrollConfig(page.config);

        // Page config wins when it differs from what is stored: the overlay on
        // this page is demonstrably working, so a diverging stored config is
        // the stale one (a moved webtrigger URL, an old canvas link).
        if (candidate && configDiffers(candidate, stored)) {
          validateEnrollConfig(candidate, function (ok, reason, data) {
            if (!ok) {
              // Keep the stored config; the page's copy could not be verified.
              if (stored) { startOverlay(tab.id, stored); return; }
              chrome.runtime.openOptionsPage();
              return;
            }
            var enrolled = configWithServerBase(candidate, data);
            applyVerifiedConfig(enrolled, { allowFreshStore: true }, function (outcome) {
              if (outcome.ok) {
                startOverlay(tab.id, outcome.config);
                return;
              }
              // A different site/host cannot replace the stored config
              // silently (D39): it waits on the options page for confirmation.
            });
          });
          return;
        }

        if (stored) { startOverlay(tab.id, stored); return; }

        // Nothing stored and no working overlay on the page: give up gracefully.
        if (!candidate) { chrome.runtime.openOptionsPage(); return; }
      });
    });
  });
});

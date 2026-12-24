/**
 * Isolated-world bridge (plan 6.6).
 *
 * The SDK runs in the page's world by requirement, which means it cannot touch
 * extension APIs. Window sizing and current-tab recording are extension APIs, so
 * a request is posted across and relayed here. Payloads are validated on both
 * sides; recording is limited to start/stop and a known request id.
 */
/**
 * Same-window messages are addressed to this document's origin, not `*`: a
 * message queued against the old document can be delivered after a navigation.
 * An opaque origin (file:, a sandboxed frame) cannot be named as a target and the
 * receiver is still this window, so `*` is the only option there (D112).
 */
function documentDomainRelaxed() {
  try {
    return Boolean(typeof document !== 'undefined' && document && typeof document.domain === 'string'
      && document.domain && window.location && document.domain !== window.location.hostname);
  } catch (e) {
    return false;
  }
}

function bridgeTargetOrigin() {
  try {
    // A page that sets document.domain has a relaxed effective origin that the
    // target-origin comparison does not match when addressed as a URL origin;
    // fall back to '*' (the receiver is still this same window). RB-4.
    if (documentDomainRelaxed()) return '*';
    var origin = window.location && window.location.origin;
    return origin && origin !== 'null' ? origin : '*';
  } catch (e) {
    return '*';
  }
}

function postToPage(message) {
  window.postMessage(message, bridgeTargetOrigin());
}

function isSelfMessage(event) {
  if (event.source !== window) return false;
  if (documentDomainRelaxed()) return true;
  try {
    return event.origin === window.location.origin;
  } catch (e) {
    return false;
  }
}

window.addEventListener('message', function (event) {
  if (!isSelfMessage(event)) return;
  var data = event.data;
  if (!data || data.source !== 'jiratack') return;

  if (data.type === 'open-options') {
    // The reviewer asked for the settings; only the extension can open them.
    try {
      chrome.runtime.sendMessage({ type: 'jiratack-open-options' }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // The extension was reloaded; nothing to open.
    }
    return;
  }

  if (data.type === 'record-trace') {    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-record-trace',
        requestId: data.requestId,
      }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // The extension was reloaded; the caller times out.
    }
    return;
  }

  if (data.type === 'record-start' || data.type === 'record-stop' || data.type === 'capture-tab') {
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    var messageType = data.type === 'record-start'
      ? 'jiratack-record-start'
      : (data.type === 'record-stop' ? 'jiratack-record-stop' : 'jiratack-capture-tab');
    try {
      chrome.runtime.sendMessage({
        type: messageType,
        requestId: data.requestId,
        // Diagnostic mode for the silent recorder (D70): only the values the
        // offscreen document understands, never arbitrary page input.
        mode: (data.mode === 'probe' || data.mode === 'videoonly') ? data.mode : null,
      }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // The extension was reloaded; the caller reports its own timeout.
    }
    return;
  }

  if (data.type === 'api-request') {
    // Relayed API call (D43): the SDK runs in the page's world, where a strict
    // connect-src policy can block its fetch. The isolated world is exempt.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    if (typeof data.apiUrl !== 'string') return;
    var headers = {};
    if (data.headers && typeof data.headers === 'object') {
      ['Content-Type', 'Authorization'].forEach(function (name) {
        var value = data.headers[name];
        if (typeof value === 'string' && value.length <= 8000) headers[name] = value;
      });
    }
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-api',
        requestId: data.requestId,
        apiUrl: data.apiUrl,
        payload: data.payload,
        headers: headers,
      }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // The extension was reloaded; the caller times out.
    }
    return;
  }

  if (data.type === 'dict-request') {
    // Versioned dictionary fetch (revised data flow doc §3): the background
    // serves version-hits from local storage and only fetches on a miss.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    if (typeof data.apiUrl !== 'string') return;
    var dictHeaders = {};
    if (data.headers && typeof data.headers === 'object') {
      ['Content-Type', 'Authorization'].forEach(function (name) {
        var value = data.headers[name];
        if (typeof value === 'string' && value.length <= 8000) dictHeaders[name] = value;
      });
    }
    // The SDK posts kind/id/version top-level; older or hand-rolled callers
    // nest them in the action payload. Accept both so the bridge never
    // silently drops the cache key (which reads as a permanent miss).
    var dictInner = (data.payload && typeof data.payload === 'object') ? data.payload : {};
    var dictKind = typeof data.kind === 'string' && data.kind ? data.kind : (typeof dictInner.kind === 'string' ? dictInner.kind : '');
    var dictId = typeof data.id === 'string' && data.id ? data.id : (typeof dictInner.id === 'string' ? dictInner.id : '');
    var dictVersion = (typeof data.version === 'string' || typeof data.version === 'number') && String(data.version) !== ''
      ? data.version
      : dictInner.version;
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-dict',
        requestId: data.requestId,
        apiUrl: data.apiUrl,
        payload: data.payload,
        headers: dictHeaders,
        id: dictId,
        version: dictVersion,
        kind: dictKind,
      }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // The extension was reloaded; the caller reports its own timeout.
    }
    return;
  }

  if (data.type === 'projects-request') {
    // The project picker must show what Jira offers this user now, not what the
    // token recorded when the browser connected.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-projects',
        probeToken: window.__jiratackProbeToken || '',
      }, function (response) {
        void chrome.runtime.lastError;
        postToPage({
          source: 'jiratack',
          type: 'projects-result',
          requestId: data.requestId,
          result: response || { ok: false, reason: 'The extension did not answer.' },
        });
      });
    } catch (e) {
      postToPage({
        source: 'jiratack',
        type: 'projects-result',
        requestId: data.requestId,
        result: { ok: false, reason: 'The extension was reloaded.' },
      });
    }
    return;
  }

  if (data.type === 'link-check-request') {
    // QA link checker: the page cannot read cross-origin statuses, so the
    // service worker does the probing and the answer is posted back here.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    if (!Array.isArray(data.links)) return;
    var urls = data.links.filter(function (url) {
      return typeof url === 'string' && /^https?:\/\//i.test(url) && url.length <= 2000;
    }).slice(0, 300);
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-link-check',
        probeToken: window.__jiratackProbeToken || '',
        urls: urls,
        baseHost: typeof data.baseHost === 'string' ? data.baseHost : '',
        depth: Number(data.depth) || 0,
        pageCap: Number(data.pageCap) || 20,
      }, function (response) {
        void chrome.runtime.lastError;
        postToPage({
          source: 'jiratack',
          type: 'link-check-result',
          requestId: data.requestId,
          result: response || { ok: false, error: 'The extension did not answer.' },
        });
      });
    } catch (e) {
      postToPage({
        source: 'jiratack',
        type: 'link-check-result',
        requestId: data.requestId,
        result: { ok: false, error: 'The extension was reloaded.' },
      });
    }
    return;
  }

  if (data.type === 'axe-request') {
    // Accessibility scan: axe runs in the isolated world, injected from the
    // package by the service worker. The page world never sees it.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    try {
      chrome.runtime.sendMessage({ type: 'jiratack-axe-run' }, function (response) {
        void chrome.runtime.lastError;
        postToPage({
          source: 'jiratack',
          type: 'axe-result',
          requestId: data.requestId,
          result: response || { ok: false, error: 'The extension did not answer.' },
        });
      });
    } catch (e) {
      postToPage({
        source: 'jiratack',
        type: 'axe-result',
        requestId: data.requestId,
        result: { ok: false, error: 'The extension was reloaded.' },
      });
    }
    return;
  }

  if (data.type === 'spelling-request') {
    // Spelling runs in the isolated world from its own bundle (D51). The
    // request carries only a language id; dictionaries are fetched by the
    // worker on demand (D94).
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    if (!Array.isArray(data.blocks)) return;
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-spelling-run',
        blocks: data.blocks,
        // Enabled sector-pack words; capped so a bad sender cannot flood the worker.
        packs: Array.isArray(data.packs) ? data.packs.slice(0, 20000) : [],
        language: typeof data.language === 'string' ? data.language.slice(0, 40) : 'en',
      }, function (response) {
        void chrome.runtime.lastError;
        postToPage({
          source: 'jiratack',
          type: 'spelling-result',
          requestId: data.requestId,
          result: response || { ok: false, error: 'The extension did not answer.' },
        });
      });
    } catch (e) {
      postToPage({
        source: 'jiratack',
        type: 'spelling-result',
        requestId: data.requestId,
        result: { ok: false, error: 'The extension was reloaded.' },
      });
    }
    return;
  }

  if (data.type === 'dictionary-download-request') {
    // A page may ask for a catalogue dictionary. The worker validates the
    // pinned URL, fetches it and registers it in the spelling engine; the page
    // never sees the bytes and its CSP never applies.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-dictionary-download',
        code: typeof data.code === 'string' ? data.code.slice(0, 8) : '',
        affUrl: typeof data.affUrl === 'string' ? data.affUrl.slice(0, 400) : '',
        dicUrl: typeof data.dicUrl === 'string' ? data.dicUrl.slice(0, 400) : '',
        affBytes: Number(data.affBytes) || 0,
        dicBytes: Number(data.dicBytes) || 0,
        affSha256: typeof data.affSha256 === 'string' ? data.affSha256.slice(0, 64) : '',
        dicSha256: typeof data.dicSha256 === 'string' ? data.dicSha256.slice(0, 64) : '',
      }, function (response) {
        void chrome.runtime.lastError;
        postToPage({
          source: 'jiratack',
          type: 'dictionary-download-result',
          requestId: data.requestId,
          result: response || { ok: false, error: 'The extension did not answer.' },
        });
      });
    } catch (e) {
      postToPage({
        source: 'jiratack',
        type: 'dictionary-download-result',
        requestId: data.requestId,
        result: { ok: false, error: 'The extension was reloaded.' },
      });
    }
    return;
  }

  if (data.type === 'asset-probe-request') {
    // Large-asset checker: sizes are hidden from the page for cross-origin
    // images, so the worker fetches headers only.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    if (!Array.isArray(data.urls)) return;
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-asset-check',
        probeToken: window.__jiratackProbeToken || '',
        urls: data.urls,
      }, function (response) {
        void chrome.runtime.lastError;
        postToPage({
          source: 'jiratack',
          type: 'asset-probe-result',
          requestId: data.requestId,
          result: response || { ok: false, error: 'The extension did not answer.' },
        });
      });
    } catch (e) {
      postToPage({
        source: 'jiratack',
        type: 'asset-probe-result',
        requestId: data.requestId,
        result: { ok: false, error: 'The extension was reloaded.' },
      });
    }
    return;
  }

  if (data.type === 'carry-overlay') {
    // One navigation only (D40): the reviewer clicked a ticket that lives on
    // another page, usually after closing the overlay, so the sticky flag
    // alone cannot bring it back. Gated by the per-overlay probe token (S5-02).
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-carry-overlay',
        probeToken: window.__jiratackProbeToken || '',
        url: typeof data.url === 'string' ? data.url : '',
      }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // The extension was reloaded; the page still navigates.
    }
    return;
  }

  if (data.type === 'guest-config') {
    // D126: a guest redeemed a newer code in the sidebar. The worker verifies
    // the new guest token against the API and stores it for future pages.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    if (!data.config || typeof data.config !== 'object') return;
    var finishGuestConfig = function (response) {
      postToPage({
        source: 'jiratack',
        type: 'guest-config-result',
        requestId: data.requestId,
        ok: Boolean(response && response.ok),
        error: (response && response.error) || null,
      });
    };
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-guest-config',
        requestId: data.requestId,
        probeToken: window.__jiratackProbeToken || '',
        config: data.config,
      }, function (response) {
        void chrome.runtime.lastError;
        finishGuestConfig(response);
      });
    } catch (e) {
      finishGuestConfig({ ok: false, error: 'The extension was reloaded.' });
    }
    return;
  }

  if (data.type === 'overlay-state') {
    // A statement about this tab, not a one-shot: the worker re-injects the
    // overlay after every navigation while it is set, and stops when the
    // reviewer closes it.
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-overlay-state',
        probeToken: window.__jiratackProbeToken || '',
        open: data.open === true,
        // The page's own config: the canvas it was opened with, which is the
        // one the reviewer expects to see again after a navigation.
        config: data.config && typeof data.config === 'object' ? data.config : null,
        selectedCanvas: typeof data.selectedCanvas === 'string' ? data.selectedCanvas : null,
      }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      // The extension was reloaded; nothing to remember.
    }
    return;
  }

  if (data.type === 'panel-state-request') {
    // The dock's own state (open, and the last result for this URL) is kept by
    // the worker, keyed by tab, so it survives a page reload.
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
    var operation = data.op === 'set' ? 'set' : 'get';
    try {
      chrome.runtime.sendMessage({
        type: 'jiratack-panel-state',
        op: operation,
        value: operation === 'set' ? data.value || null : null,
      }, function (response) {
        void chrome.runtime.lastError;
        postToPage({
          source: 'jiratack',
          type: 'panel-state-result',
          requestId: data.requestId,
          value: response && response.ok ? response.value : null,
        });
      });
    } catch (e) {
      postToPage({
        source: 'jiratack',
        type: 'panel-state-result',
        requestId: data.requestId,
        value: null,
      });
    }
    return;
  }

  if (data.type !== 'resize') return;

  var width = data.width === null ? null : Number(data.width);
  if (width !== null && (!isFinite(width) || width < 320 || width > 2560)) return;

  var chromeWidth = Number(data.chromeWidth);
  var sidebarWidth = Number(data.sidebarWidth);
  try {
    chrome.runtime.sendMessage({
      type: 'jiratack-resize',
      probeToken: window.__jiratackProbeToken || '',
      width: width,
      chromeWidth: isFinite(chromeWidth) ? chromeWidth : 0,
      sidebarWidth: isFinite(sidebarWidth) ? sidebarWidth : 0,
    });
  } catch (e) {
    // The extension was reloaded; the page keeps working without presets.
  }
});

chrome.runtime.onMessage.addListener(function (message) {
  if (!message || typeof message.type !== 'string') return;
  if (message.type === 'jiratack-api-result') {
    postToPage({
      source: 'jiratack',
      type: 'api-result',
      requestId: message.requestId,
      ok: message.ok === true,
      status: message.status,
      body: message.body,
      text: message.text,
      contentType: message.contentType,
      error: message.error,
    });
    return;
  }
  if (message.type === 'jiratack-dict-result') {
    postToPage({
      source: 'jiratack',
      type: 'dict-result',
      requestId: message.requestId,
      ok: message.ok === true,
      data: message.data,
      cached: message.cached === true,
      error: message.error,
    });
    return;
  }
  if (message.type === 'jiratack-resize-result') {
    postToPage({
      source: 'jiratack',
      type: 'resize-result',
      ok: message.ok === true,
      width: message.width,
      message: message.message,
    });
    return;
  }
  if (message.type.indexOf('jiratack-record-') !== 0
    && message.type !== 'jiratack-capture-tab-result') return;
  postToPage({
    source: 'jiratack',
    type: message.type,
    requestId: message.requestId,
    dataUrl: message.dataUrl,
    index: message.index,
    total: message.total,
    data: message.data,
    trace: message.trace,
    message: message.message,
  });
});

// The worker probes this before injecting the SDK. An overlay without a bridge
// looks fine and then hangs every call that needs the extension: a navigation
// can drop the bridge.js injection while sdk.js still runs.
try {
  window.__jiratackBridgeReady = true;
} catch (e) {
  // ignore
}

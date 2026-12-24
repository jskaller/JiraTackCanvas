/**
 * Jira-origin relay for the extension sign-in (D46).
 *
 * The JiraTack dashboard renders inside a Forge iframe, so it cannot call
 * `chrome.*`. It posts its request to the parent window; this relay forwards it
 * to the background worker — which owns the network call and the storage write —
 * and posts the answer back to the exact frame that asked.
 *
 * Declared for Jira origins only. It is also re-injected by `onInstalled` into
 * tabs that were already open when the extension was installed, because a
 * declared content script is not retroactively added to loaded pages. The guard
 * below makes that second injection a no-op.
 */
(function () {
  if (window.__jiratackConnectRelay) return;
  window.__jiratackConnectRelay = true;

  // The Forge app id in manifest.yml. Custom UI resources are served from
  // https://<app-host>.cdn.prod.atlassian-dev.net/<app-id>/<env>/<deploy>/...
  var JIRATACK_APP_ID = '47873476-1bf1-4291-9178-a65ef01abd46';

  // The dashboard is served from an Atlassian app domain, the page itself is
  // the Jira site. Anything else is not ours to answer.
  function trustedOrigin(origin) {
    if (!origin) return false;
    if (origin === window.location.origin) return true;
    return /^https:\/\/([a-z0-9-]+\.)*(atlassian\.net|atlassian\.com|atlassian-dev\.net)$/i.test(origin);
  }

  function reply(source, origin, payload) {
    try {
      source.postMessage(payload, origin || '*');
    } catch (e) {
      // The frame navigated away; the caller times out and reports that.
    }
  }

  // A message event names its sending window, not the iframe element, so match
  // the source against the page's Forge iframes and require the JiraTack app id
  // in the Atlassian-hosted resource path. An attacker's Atlassian page or
  // Forge app cannot produce this (S1-01).
  function findFrameBySource(root, source) {
    if (!root || !root.querySelectorAll) return null;
    var frames = root.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      if (frames[i] && frames[i].contentWindow === source) return frames[i];
    }
    // Some Jira surfaces wrap apps in a component's open shadow root.
    var nodes = root.querySelectorAll('*');
    for (var j = 0; j < nodes.length; j++) {
      var shadow = nodes[j] && nodes[j].shadowRoot;
      if (!shadow) continue;
      var nested = findFrameBySource(shadow, source);
      if (nested) return nested;
    }
    return null;
  }

  function isDashboardFrame(source, origin) {
    if (!source || !document) return false;
    var frame = findFrameBySource(document, source);
    if (!frame) return false;
    var raw = frame.getAttribute('src') || '';
    if (!raw) return false;
    try {
      var url = new URL(raw, window.location.href);
      if (url.protocol !== 'https:') return false;
      if (url.origin !== origin) return false;
      if (!/(^|\.)atlassian-dev\.net$/i.test(url.hostname)) return false;
      return decodeURIComponent(url.pathname || '').indexOf('/' + JIRATACK_APP_ID + '/') !== -1;
    } catch (e) {
      return false;
    }
  }

  var activeConfirm = null;

  function element(tag, text, className) {
    var node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  // Fallback when the sender cannot be proven to be the Forge dashboard frame.
  // Rendered by this isolated-world content script; the page cannot reach into
  // the closed shadow root or synthetically click its buttons.
  function confirmInPage(siteHost, apiHost, onConfirm, onCancel) {
    if (activeConfirm) return false;
    var host = document.createElement('div');
    host.setAttribute('data-jiratack-confirm', '');
    host.style.position = 'fixed';
    host.style.inset = '0';
    host.style.zIndex = '2147483647';
    var shadow = host.attachShadow({ mode: 'closed' });
    var style = document.createElement('style');
    style.textContent = [
      '.jt-backdrop{position:fixed;inset:0;background:rgba(9,30,66,.54);display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;}',
      '.jt-dialog{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#172b4d;background:#fff;border-radius:10px;box-shadow:0 12px 36px rgba(9,30,66,.35);max-width:460px;width:100%;padding:24px;box-sizing:border-box;}',
      '.jt-title{margin:0 0 10px;font-size:18px;font-weight:600;}',
      '.jt-copy{margin:0 0 8px;}',
      '.jt-detail{margin:0 0 18px;color:#44546f;font-size:13px;word-break:break-word;}',
      '.jt-actions{display:flex;justify-content:flex-end;gap:8px;}',
      '.jt-button{font:inherit;font-weight:600;border-radius:4px;padding:7px 14px;cursor:pointer;border:1px solid #dfe1e6;background:#fff;color:#172b4d;}',
      '.jt-button--primary{background:#0c66e4;border-color:#0c66e4;color:#fff;}',
    ].join('');
    var backdrop = element('div', '', 'jt-backdrop');
    var dialog = element('div', '', 'jt-dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'Confirm JiraTack connection');
    var title = element('h1', 'Connect this browser?', 'jt-title');
    var copy = element('p', 'JiraTack would connect this browser to ' + siteHost + '. Only continue if you clicked Connect this browser in JiraTack.', 'jt-copy');
    var detail = element('p', 'JiraTack API: ' + apiHost, 'jt-detail');
    var actions = element('div', '', 'jt-actions');
    var cancel = element('button', 'Cancel', 'jt-button');
    var confirm = element('button', 'Connect', 'jt-button jt-button--primary');
    cancel.type = 'button';
    confirm.type = 'button';
    actions.appendChild(cancel);
    actions.appendChild(confirm);
    dialog.appendChild(title);
    dialog.appendChild(copy);
    dialog.appendChild(detail);
    dialog.appendChild(actions);
    backdrop.appendChild(dialog);
    shadow.appendChild(style);
    shadow.appendChild(backdrop);

    var previousFocus = document.activeElement;
    var closed = false;
    function close() {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      if (host.parentNode) host.parentNode.removeChild(host);
      activeConfirm = null;
      try { if (previousFocus && previousFocus.focus) previousFocus.focus(); } catch (e) { /* ignore */ }
    }
    function onKey(event) {
      if (!event) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        onCancel();
      }
    }
    cancel.addEventListener('click', function (event) {
      if (event && event.isTrusted === false) return;
      close();
      onCancel();
    });
    confirm.addEventListener('click', function (event) {
      if (event && event.isTrusted === false) return;
      close();
      onConfirm();
    });
    document.addEventListener('keydown', onKey, true);
    document.documentElement.appendChild(host);
    activeConfirm = close;
    try { confirm.focus(); } catch (e) { /* ignore */ }
    return true;
  }

  function hostOf(value) {
    try {
      return new URL(String(value || '')).host || 'the requested JiraTack installation';
    } catch (e) {
      return 'the requested JiraTack installation';
    }
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.source !== 'jiratack') return;
    // Only a child frame may ask; the top page talking to itself is not a
    // dashboard and must not be able to drive the extension.
    if (!event.source || event.source === window) return;
    if (!trustedOrigin(event.origin)) return;

    if (data.type === 'jiratack-extension-ping') {
      reply(event.source, event.origin, {
        source: 'jiratack',
        type: 'jiratack-extension-pong',
        requestId: data.requestId || null,
      });
      return;
    }

    if (data.type === 'jiratack-open-canvas') {
      if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;
      if (typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) return;
      var opened = function (result) {
        reply(event.source, event.origin, {
          source: 'jiratack',
          type: 'jiratack-open-canvas-result',
          requestId: data.requestId,
          ok: Boolean(result && result.ok),
          error: (result && result.reason) || null,
        });
      };
      try {
        chrome.runtime.sendMessage({
          type: 'jiratack-open-canvas',
          url: data.url,
          canvasId: data.canvasId || null,
          canvasName: data.canvasName || null,
        }, function (response) {
          void chrome.runtime.lastError;
          opened(response);
        });
      } catch (e) {
        opened({ ok: false, reason: 'The extension was reloaded. Try again.' });
      }
      return;
    }

    if (data.type !== 'jiratack-extension-connect') return;
    if (typeof data.requestId !== 'string' || data.requestId.length < 6) return;

    var answer = function (result) {
      reply(event.source, event.origin, {
        source: 'jiratack',
        type: 'jiratack-extension-connect-result',
        requestId: data.requestId,
        ok: Boolean(result && result.ok),
        displayName: result && result.displayName ? result.displayName : null,
        error: (result && result.reason) || null,
      });
    };

    var startConnect = function (verified, userConfirmed) {
      try {
        chrome.runtime.sendMessage({
          type: 'jiratack-connect',
          apiUrl: data.apiUrl,
          code: data.code,
          verifiedDashboard: verified === true,
          userConfirmed: userConfirmed === true,
        }, function (response) {
          void chrome.runtime.lastError;
          answer(response);
        });
      } catch (e) {
        // The extension was reloaded under the page.
        answer({ ok: false, reason: 'The extension was reloaded. Try again.' });
      }
    };

    // Normal path: the request really came from the JiraTack Forge dashboard
    // iframe, so one click on the dashboard connects with no extra detour.
    if (isDashboardFrame(event.source, event.origin)) {
      startConnect(true, false);
      return;
    }

    // Unknown Atlassian frame: never silently connect. Ask on the Jira page
    // itself (never a separate options tab) before exchanging the code.
    var shown = confirmInPage(
      window.location.host,
      hostOf(data.apiUrl),
      function () { startConnect(false, true); },
      function () { answer({ ok: false, reason: 'Connection cancelled.' }); },
    );
    if (!shown) answer({ ok: false, reason: 'A connection request is already open.' });
  });
})();

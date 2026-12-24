/**
 * API transport (D43).
 *
 * The extension injects the SDK into the page's MAIN world, where the page's
 * `connect-src` CSP applies to its fetches — a strict site can block every API
 * call while the overlay itself works. The isolated-world bridge is exempt, so
 * the extension channel relays requests through it. The bookmarklet keeps a
 * normal fetch and reports the URL when the network refuses.
 */

const pending = new Map();
let sequence = 0;
let listening = false;

/**
 * Same-window messages are addressed to this document's origin rather than `*`.
 * A message queued against the old document can be delivered after a navigation,
 * and an `api-request` carries the Authorization header. An opaque origin
 * (`file:`, a sandboxed frame) cannot be named as a target, and the receiver is
 * still this window, so `*` is the only option there (D112).
 */
function documentDomainRelaxed() {
  try {
    return Boolean(typeof document !== 'undefined' && document && typeof document.domain === 'string'
      && document.domain && window.location && document.domain !== window.location.hostname);
  } catch (e) {
    return false;
  }
}

function targetOrigin() {
  try {
    // A page that sets document.domain has a relaxed effective origin that the
    // target-origin comparison does not match when addressed as a URL origin;
    // fall back to '*' (the receiver is still this same window). RB-4.
    if (documentDomainRelaxed()) return '*';
    const origin = window.location && window.location.origin;
    return origin && origin !== 'null' ? origin : '*';
  } catch (e) {
    return '*';
  }
}

/** A message from another window or another origin is not ours. */
function isSelfMessage(event) {
  if (event.source !== window) return false;
  if (documentDomainRelaxed()) return true;
  try {
    return event.origin === window.location.origin;
  } catch (e) {
    return false;
  }
}

export function postToSelf(message) {
  window.postMessage(message, targetOrigin());
}

/**
 * 96 random bits from the platform CSPRNG. The id names one in-flight request, so
 * a guessable id (a timestamp and a counter) lets another script answer it. This
 * is defence in depth, not a boundary: the bookmarklet shares the page's world,
 * so a hostile page can read the id off the request it also receives (D112).
 */
function requestIdFor(prefix) {
  try {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
    return `${prefix}-${hex}`;
  } catch (e) {
    sequence += 1;
    return `${prefix}-${Date.now().toString(36)}-${sequence.toString(36)}`;
  }
}

function makeResponse(data) {
  return {
    ok: data.ok === true,
    status: data.status || 0,
    headers: {
      get: (name) => (String(name).toLowerCase() === 'content-type' ? (data.contentType || '') : ''),
    },
    json: async () => data.body,
    text: async () => (typeof data.text === 'string' ? data.text : JSON.stringify(data.body)),
  };
}

function ensureListener() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('message', (event) => {
    if (!isSelfMessage(event)) return;
    const data = event.data;
    if (!data || data.source !== 'jiratack' || data.type !== 'api-result') return;
    const entry = pending.get(data.requestId);
    if (!entry) return;
    pending.delete(data.requestId);
    window.clearTimeout(entry.timer);
    if (data.error) {
      const error = new Error(data.error);
      error.code = 'BRIDGE_FETCH_FAILED';
      entry.reject(error);
      return;
    }
    entry.resolve(makeResponse(data));
  });
}

/**
 * Per-action bridge timeouts (D67). One flat 20 s cap covered every call, but
 * they do very different work: a chunk write is instant, while `createIssue`
 * additionally uploads every attachment to Jira before it can answer. A video
 * attachment therefore timed out the bridge even though the ticket landed.
 */
const BRIDGE_TIMEOUT_MS = {
  createIssue: 60000,
  beginScreenshotUpload: 30000,
  uploadScreenshotChunk: 30000,
  getPinsForCanvasAndUrl: 45000,
  qaRaise: 45000,
  qaSubmit: 60000,
};
const DEFAULT_BRIDGE_TIMEOUT_MS = 20000;

export function bridgeTimeoutFor(action) {
  return BRIDGE_TIMEOUT_MS[action] || DEFAULT_BRIDGE_TIMEOUT_MS;
}

function bridgePost(apiUrl, payload, headers, action) {
  ensureListener();
  const actionName = (payload && payload.action) || action || 'request';
  const timeoutMs = bridgeTimeoutFor(actionName);
  return new Promise((resolve, reject) => {
    const requestId = requestIdFor('api');
    const timer = window.setTimeout(() => {
      pending.delete(requestId);
      // Name the action and the budget: "could not reach" alone gave no clue
      // which call stalled (D67).
      const error = new Error(
        `JiraTack could not reach ${apiUrl} through the extension bridge (${actionName} timed out after ${Math.round(timeoutMs / 1000)}s).`,
      );
      error.code = 'BRIDGE_TIMEOUT';
      error.action = actionName;
      reject(error);
    }, timeoutMs);
    pending.set(requestId, { resolve, reject, timer });
    postToSelf({
      source: 'jiratack',
      type: 'api-request',
      requestId,
      apiUrl,
      payload,
      headers: headers || {},
    });
  });
}

const dictPending = new Map();
let dictListening = false;

function ensureDictListener() {
  if (dictListening || typeof window === 'undefined') return;
  dictListening = true;
  window.addEventListener('message', (event) => {
    if (!isSelfMessage(event)) return;
    const data = event.data;
    if (!data || data.source !== 'jiratack' || data.type !== 'dict-result') return;
    const entry = dictPending.get(data.requestId);
    if (!entry) return;
    dictPending.delete(data.requestId);
    window.clearTimeout(entry.timer);
    if (data.error) {
      const error = new Error(data.error);
      error.code = 'BRIDGE_DICT_FAILED';
      entry.reject(error);
      return;
    }
    entry.resolve(data);
  });
}

/**
 * Dictionary fetch through the extension bridge (revised data flow doc §3).
 * The background serves version-hits from chrome.storage.local and only
 * fetches on a miss. Resolves the result envelope ({ok, data, cached}); a
 * transport failure rejects and the caller falls back to the direct path.
 */
function bridgeDictRequest(apiUrl, dict, headers, timeoutMs) {
  ensureDictListener();
  return new Promise((resolve, reject) => {
    const requestId = requestIdFor('dict');
    const timer = window.setTimeout(() => {
      dictPending.delete(requestId);
      const error = new Error(`JiraTack could not reach ${apiUrl} through the extension bridge.`);
      error.code = 'BRIDGE_TIMEOUT';
      reject(error);
    }, typeof timeoutMs === 'number' ? timeoutMs : 20000);
    dictPending.set(requestId, { resolve, reject, timer });
    postToSelf({
      source: 'jiratack',
      type: 'dict-request',
      requestId,
      apiUrl,
      kind: dict.kind,
      id: dict.id,
      version: dict.version,
      payload: { action: dict.action, payload: dict.actionPayload },
      headers: headers || {},
    });
  });
}

export async function postDictRequest(config, dict, headers) {
  const requestHeaders = { 'Content-Type': 'application/json', ...(headers || {}) };
  return bridgeDictRequest(config.apiUrl, dict, requestHeaders);
}

export async function postJson(config, payload, headers) {
  const requestHeaders = { 'Content-Type': 'application/json', ...(headers || {}) };
  if (config && config.channel === 'extension') {
    return bridgePost(config.apiUrl, payload, requestHeaders);
  }

  try {
    return await fetch(config.apiUrl, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(payload),
    });
  } catch (e) {
    const error = new Error(
      `Could not reach ${config.apiUrl}. This is usually the page's security policy blocking requests to JiraTack, or a network problem. Open a working JiraTack bookmarklet on this page and click the toolbar button to reconnect.`,
    );
    error.code = 'NETWORK_UNREACHABLE';
    throw error;
  }
}

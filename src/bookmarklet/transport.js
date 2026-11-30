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
    if (event.source !== window) return;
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
    sequence += 1;
    const requestId = `api-${Date.now().toString(36)}-${sequence.toString(36)}`;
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
    window.postMessage({
      source: 'jiratack',
      type: 'api-request',
      requestId,
      apiUrl,
      payload,
      headers: headers || {},
    }, '*');
  });
}

const dictPending = new Map();
let dictListening = false;

function ensureDictListener() {
  if (dictListening || typeof window === 'undefined') return;
  dictListening = true;
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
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
    sequence += 1;
    const requestId = `dict-${Date.now().toString(36)}-${sequence.toString(36)}`;
    const timer = window.setTimeout(() => {
      dictPending.delete(requestId);
      const error = new Error(`JiraTack could not reach ${apiUrl} through the extension bridge.`);
      error.code = 'BRIDGE_TIMEOUT';
      reject(error);
    }, typeof timeoutMs === 'number' ? timeoutMs : 20000);
    dictPending.set(requestId, { resolve, reject, timer });
    window.postMessage({
      source: 'jiratack',
      type: 'dict-request',
      requestId,
      apiUrl,
      kind: dict.kind,
      id: dict.id,
      version: dict.version,
      payload: { action: dict.action, payload: dict.actionPayload },
      headers: headers || {},
    }, '*');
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

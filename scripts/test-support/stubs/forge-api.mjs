/**
 * In-memory `@forge/api` for resolver tests.
 *
 * Requests are dispatched to handlers registered per test. Every call is
 * recorded, and a call with no handler answers 404 and is listed by
 * `unmatchedRequests()` so a test can prove its happy path never fell through
 * to a silent default.
 */

const calls = [];
const handlers = [];

// Optional per-test hook. The real @forge/api `route` tagged template
// percent-encodes each interpolation; the default here is raw concatenation so
// existing tests are unaffected. A test can opt in with
// setRouteEncoder(encodeURIComponent) to simulate the real encoding (H-1).
let routeEncoder = null;
const webTriggerUrlOverrides = new Map();

export function setRouteEncoder(fn) {
  routeEncoder = fn;
}

// Optional latency probe, mirroring beginGetConcurrencyProbe in the KVS stub.
// An in-memory response settles before the next call is even made, so a serial
// caller and a concurrent one are indistinguishable from the outside. When
// enabled, every response is held for the number of milliseconds the test's
// function returns: the caller's requests then overlap, and the order in which
// they *settle* can differ from the order they were issued. In-flight and peak
// counts are kept so a test can prove overlap instead of assuming it, and the
// settle order is recorded so "slow item answered last/first" is observable.
// Off by default and cleared by resetApi, so no existing test sees a different
// API.
let responseDelay = null;
let inFlight = 0;
let peakInFlight = 0;
let settled = [];

export function beginRequestProbe(delayFor) {
  responseDelay = typeof delayFor === 'function' ? delayFor : () => 0;
  inFlight = 0;
  peakInFlight = 0;
  settled = [];
}

export function endRequestProbe() {
  responseDelay = null;
}

export function peakRequestsInFlight() {
  return peakInFlight;
}

/** Requests in the order their responses settled, probe mode only. */
export function settledRequests() {
  return settled.map((request) => ({
    method: request.method,
    path: request.path,
    body: request.body,
  }));
}

export function resetApi() {
  calls.length = 0;
  handlers.length = 0;
  routeEncoder = null;
  webTriggerUrlOverrides.clear();
  responseDelay = null;
  inFlight = 0;
  peakInFlight = 0;
  settled = [];
}

export function apiCalls() {
  return calls.map((call) => ({ ...call }));
}

export function unmatchedRequests() {
  return calls.filter((call) => !call.matched).map((call) => `${call.as} ${call.method} ${call.path}`);
}

/**
 * Register a response. `match` receives ({ as, method, path, options, body })
 * and returns true when the handler should answer.
 */
export function onRequest(match, respond) {
  handlers.push({ match, respond });
}

/** Shorthand: "any request whose path contains this text". */
export function onPath(includes, respond, options = {}) {
  onRequest((request) => {
    if (options.method && request.method !== options.method) return false;
    if (options.as && request.as !== options.as) return false;
    return request.path.includes(includes);
  }, respond);
}

export function jsonResponse(status, body, extraHeaders, url) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const extra = extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {};
  const lowered = {};
  Object.keys(extra).forEach((key) => { lowered[String(key).toLowerCase()] = extra[key]; });
  return {
    ok: status >= 200 && status < 300,
    status,
    url: typeof url === 'string' ? url : null,
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        if (key === 'content-type') return 'application/json';
        return Object.prototype.hasOwnProperty.call(lowered, key) ? lowered[key] : null;
      },
    },
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : body;
    },
    async text() {
      return text;
    },
    async arrayBuffer() {
      return new TextEncoder().encode(text).buffer;
    },
  };
}

function pathOf(router) {
  if (typeof router === 'string') return router;
  if (router && typeof router.value === 'string') return router.value;
  return String(router);
}

export function route(strings, ...values) {
  let out = '';
  strings.forEach((chunk, index) => {
    out += chunk;
    if (index < values.length) {
      const raw = String(values[index]);
      out += routeEncoder ? routeEncoder(raw) : raw;
    }
  });
  return out;
}

async function requestJira(as, router, options = {}) {
  const path = pathOf(router);
  const method = (options.method || 'GET').toUpperCase();
  let body = null;
  if (typeof options.body === 'string') {
    try {
      body = JSON.parse(options.body);
    } catch (e) {
      body = options.body;
    }
  }

  const record = { as, method, path, options, body, matched: false };
  calls.push(record);

  const respond = async () => {
    for (const handler of handlers) {
      if (handler.match(record)) {
        record.matched = true;
        return handler.respond(record);
      }
    }
    return jsonResponse(404, { errorMessages: [`No stub for ${method} ${path}`] });
  };

  if (responseDelay === null) return respond();

  inFlight += 1;
  if (inFlight > peakInFlight) peakInFlight = inFlight;
  try {
    const wait = Number(responseDelay(record));
    if (Number.isFinite(wait) && wait > 0) {
      await new Promise((resolve) => { setTimeout(resolve, wait); });
    }
    return await respond();
  } finally {
    inFlight -= 1;
    settled.push({ method, path, body });
  }
}

function requester(as) {
  return {
    requestJira: (router, options) => requestJira(as, router, options),
    async requestConfluence(router) {
      return jsonResponse(404, { errorMessages: [`No stub for Confluence ${pathOf(router)}`] });
    },
  };
}

export const api = {
  asApp: () => requester('app'),
  asUser: () => requester('user'),
  fetch: async (url) => jsonResponse(404, { errorMessages: [`No stub for fetch ${url}`] }),
};

export function getAppContext() {
  return { installContext: 'ari:cloud:ecosystem::installation/stub-installation' };
}

export function setWebTriggerUrl(moduleKey, url) {
  webTriggerUrlOverrides.set(moduleKey, url);
}

export const webTrigger = {
  async getUrl(moduleKey) {
    return webTriggerUrlOverrides.get(moduleKey) || `https://stub.invalid/${moduleKey}`;
  },
};

export default api;

import { postJson } from './transport.js';
const SESSION_KEY_PREFIX = 'jiratack_jwt_';
// Bump whenever the session shape changes. Cached sessions from an older shape
// are re-exchanged instead of being reused with missing fields.
const SESSION_SCHEMA = 7;

/**
 * Sync storage adapter used by the bookmarklet. A Chrome extension can pass
 * its own object with the same shape (getItem/setItem/removeItem/keys), which
 * is the only browser dependency in the auth flow.
 */
export function createBrowserSessionStorage(target) {
  const storage = target
    || (typeof window !== 'undefined' ? window.sessionStorage : null);

  return {
    getItem(key) {
      try {
        return storage ? storage.getItem(key) : null;
      } catch (e) {
        return null;
      }
    },
    setItem(key, value) {
      try {
        if (storage) storage.setItem(key, value);
      } catch (e) {
        // storage may be unavailable; in-memory session still works
      }
    },
    removeItem(key) {
      try {
        if (storage) storage.removeItem(key);
      } catch (e) {
        // ignore
      }
    },
    keys(prefix) {
      const out = [];
      try {
        if (!storage) return out;
        for (let i = 0; i < storage.length; i += 1) {
          const key = storage.key(i);
          if (key && key.startsWith(prefix)) out.push(key);
        }
      } catch (e) {
        // ignore
      }
      return out;
    },
  };
}

/**
 * DOM-free session manager: exchange, cache, refresh, clear.
 * `storage` defaults to sessionStorage but is injectable for the extension.
 */
export function createSessionManager(storage) {
  const store = storage || createBrowserSessionStorage();

  function sessionKey(canvasId) {
    return `${SESSION_KEY_PREFIX}${canvasId}`;
  }

  /**
   * The cache is keyed by canvas, but a guest session also depends on the
   * invitation that minted it. Without this, dragging a bookmarklet from a new
   * invitation reuses the previous invitation's session — which is how a fresh
   * link ended up with empty identity fields.
   */
  function tokenFingerprint(token) {
    const text = String(token || '');
    let hash = 5381;
    for (let i = 0; i < text.length; i += 1) {
      hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    }
    return hash.toString(16);
  }

  function read(canvasId) {
    try {
      const raw = store.getItem(sessionKey(canvasId));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.jwt || !parsed.expiresAt) return null;
      return parsed;
    } catch (e) {
      return null;
    }
  }

  function write(canvasId, session) {
    try {
      store.setItem(sessionKey(canvasId), JSON.stringify(session));
    } catch (e) {
      // in-memory session only
    }
  }

  function clear(canvasId) {
    if (canvasId) {
      store.removeItem(sessionKey(canvasId));
      return;
    }
    store.keys(SESSION_KEY_PREFIX).forEach((key) => store.removeItem(key));
  }

  async function exchange(config, options = {}) {
    const canvasId = config.canvasId;
    const cached = read(canvasId);
    // D51: a session minted before the QA pack was enabled carries
    // `qaAvailable: false` for up to its 8-hour life, which would hide the tools
    // from someone who just enabled them. When this browser wants QA tools, that
    // answer is stale by definition, so exchange again.
    const qaStale = config.qaTools === true && cached && cached.qaAvailable !== true;
    if (!options.force && !qaStale) {
      if (
        cached
        && cached.expiresAt > Date.now()
        && cached.schema === SESSION_SCHEMA
        && cached.tokenKey === tokenFingerprint(config.token)
        // A guest session without identity or sponsor is unusable; re-exchange
        // rather than rendering empty fields.
        && (cached.scope !== 'guest_create'
          || (cached.issuer && cached.guestName && cached.guestEmail))
        && Object.prototype.hasOwnProperty.call(cached, 'displayName')
        && Object.prototype.hasOwnProperty.call(cached, 'isAdmin')
        && Object.prototype.hasOwnProperty.call(cached, 'accountId')
      ) {
        return cached;
      }
    }

    const response = await postJson(config, {
      action: 'exchangeToken',
      payload: { canvasToken: config.token },
    });

    let body;
    try {
      body = await response.json();
    } catch (e) {
      // A non-JSON answer means the URL belongs to something else — usually a
      // stale apiUrl in an extension config after the app moved. Everything the
      // reviewer needs to fix it is in the message (D39).
      const contentType = response.headers
        ? (response.headers.get('content-type') || 'unknown')
        : 'unknown';
      const err = new Error(
        `Token exchange reached ${config.apiUrl}, but it answered ${contentType} — not the JiraTack API. `
        + 'Reconnect: click the JiraTack toolbar button while a working overlay is open, or re-paste the canvas link in the extension options.',
      );
      err.code = 'BAD_EXCHANGE_RESPONSE';
      throw err;
    }

    if (!body || body.ok !== true) {
      const err = new Error((body && body.error && body.error.message) || 'Token exchange failed.');
      err.code = body && body.error && body.error.code;
      throw err;
    }

    const data = body.data;
    const session = {
      schema: SESSION_SCHEMA,
      tokenKey: tokenFingerprint(config.token),
      jwt: data.sessionJwt,
      expiresAt: data.expiresAt,
      scope: data.scope,
      permittedProjects: data.permittedProjects,
      canvasAccess: Array.isArray(data.canvasAccess) ? data.canvasAccess : [],
      permittedCanvasKeys: data.permittedCanvasKeys || null,
      issuer: data.issuer || null,
      guestName: data.guestName || null,
      guestEmail: data.guestEmail || null,
      issuerName: data.issuerName || null,
      issuerEmail: data.issuerEmail || null,
      installUrl: data.installUrl || null,
      currentSdkVersion: data.currentSdkVersion || null,
      jiraBaseUrl: data.jiraBaseUrl || null,
      displayName: data.displayName || null,
      accountId: data.accountId || null,
      isAdmin: data.isAdmin === true,
      // D51: render the QA surface only when the server says the installation
      // has it. The client gate is convenience; QA writes are re-checked.
      qaAvailable: data.qaAvailable === true,
    };
    // When this list was minted. The project list is a snapshot, and knowing
    // how old it is turns "my new space is missing" into a fact rather than a
    // guess.
    session.mintedAt = Date.now();
    write(canvasId, session);
    return session;
  }

  return { read, write, clear, exchange };
}

const browserSessionManager = createSessionManager();

export const exchangeSession = browserSessionManager.exchange;
export const clearSession = browserSessionManager.clear;

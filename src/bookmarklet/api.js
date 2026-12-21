import { normalizeUrl } from '../shared/urlNormalize.js';
import { exchangeSession as browserExchangeSession } from './auth.js';
import { postJson, postDictRequest } from './transport.js';

/**
 * DOM-free API client. `exchangeSession` is injectable so an extension can
 * supply its own session manager; the bookmarklet uses the browser default.
 */
export function createApiClient(options = {}) {
  const exchangeSession = options.exchangeSession || browserExchangeSession;

  async function postAction(config, session, action, payload, authenticated, attempt) {
    const headers = { 'Content-Type': 'application/json' };
    if (authenticated && session && session.jwt) {
      headers.Authorization = `Bearer ${session.jwt}`;
    }

    // The extension channel relays through the bridge (page CSP cannot block
    // it); the bookmarklet posts directly.
    const response = await postJson(config, { action, payload }, headers);

    let body;
    try {
      body = await response.json();
    } catch (e) {
      throw new Error(`${action} returned an invalid response.`);
    }

    if (!body || body.ok !== true) {
      const code = body && body.error && body.error.code;
      // A stale session should self-heal rather than surface an error the user
      // cannot act on; this also bounds the practical revocation window.
      if (authenticated && !attempt && (code === 'TOKEN_EXPIRED' || code === 'TOKEN_INVALID') && config.token) {
        try {
          const fresh = await exchangeSession(config, { force: true });
          if (session) {
            session.jwt = fresh.jwt;
            session.expiresAt = fresh.expiresAt;
            session.displayName = fresh.displayName;
          }
          return postAction(config, session, action, payload, authenticated, true);
        } catch (refreshError) {
          // fall through to the original error
        }
      }
      const error = new Error((body && body.error && body.error.message) || `${action} failed.`);
      error.code = code;
      error.details = body && body.error && body.error.details;
      throw error;
    }

    return body.data;
  }

  async function getPins(config, session, canvasId, url, all = false) {
    return postAction(
      config,
      session,
      'getPinsForCanvasAndUrl',
      { canvasId, url: normalizeUrl(url), all: Boolean(all) },
      true,
    );
  }

  async function createIssue(config, session, payload) {
    return postAction(config, session, 'createIssue', payload, true);
  }

  /** D126: a guest redeems a newer short code to update their canvas access. */
  async function exchangeGuestCode(config, code, installId) {
    return postAction(config, null, 'exchangeGuestCode', { code, installId }, false);
  }

  async function getTransitions(config, session, issueKey) {
    return postAction(config, session, 'getTransitions', { issueKey }, true);
  }

  async function updateIssue(config, session, issueKey, fields) {
    return postAction(config, session, 'updateIssue', { issueKey, fields }, true);
  }

  async function updatePinPosition(config, session, payload) {
    return postAction(config, session, 'updatePinPosition', payload, true);
  }

  // Form lookups (D62): the project catalogue, priorities and attachment
  // limits change rarely but are read on every form open — and prefetched on
  // every pin drop. Cache per client (per page load) with a short TTL so a
  // repeated ticket never pays the round trips again. Failures are never
  // cached: the next open retries.
  const LOOKUP_TTL_MS = 5 * 60 * 1000;
  const issueTypesCache = new Map();
  let prioritiesCache = null;
  let attachmentLimitsCache = null;

  async function getPriorities(config, session) {
    if (prioritiesCache && Date.now() - prioritiesCache.at < LOOKUP_TTL_MS) {
      return prioritiesCache.data;
    }
    const data = await postAction(config, session, 'getPriorities', {}, true);
    prioritiesCache = { at: Date.now(), data };
    return data;
  }

  async function getIssueTypes(config, session, projectKey) {
    const key = String(projectKey || '').trim().toUpperCase();
    if (!key) return postAction(config, session, 'getIssueTypes', { projectKey }, true);
    const hit = issueTypesCache.get(key);
    if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) {
      return hit.data;
    }
    const data = await postAction(config, session, 'getIssueTypes', { projectKey }, true);
    issueTypesCache.set(key, { at: Date.now(), data });
    return data;
  }

  async function getStyleGuide(config, session, canvasId) {
    return postAction(config, session, 'getStyleGuide', { canvasId }, true);
  }

  /** Q7: the reviewer's own Keep/Stet state for one canvas + page + tool. */
  async function getQaDecisions(config, session, payload) {
    return postAction(config, session, 'qaGetDecisions', payload, true);
  }

  async function saveQaDecisions(config, session, payload) {
    return postAction(config, session, 'qaSaveDecisions', payload, true);
  }

  /** Q17: the canvas-wide ignore list (shared config, not a decision). */
  async function getQaIgnore(config, session, canvasId) {
    return postAction(config, session, 'qaGetIgnore', { canvasId }, true);
  }

  async function setQaIgnore(config, session, payload) {
    return postAction(config, session, 'qaSetIgnore', payload, true);
  }

  /** Q1: create or update one ticket per work item under the canvas epic. */
  async function raiseQa(config, session, payload) {
    return postAction(config, session, 'qaRaise', payload, true);
  }

  /** Chosen before any raise: an epic, or a project for standalone tasks. */
  async function setQaContainer(config, session, payload) {
    return postAction(config, session, 'qaContainer', payload, true);
  }

  /** One finding, one click: put it on the ticket, or take it off. */
  async function toggleQaFinding(config, session, payload) {
    return postAction(config, session, 'qaToggleFinding', payload, true);
  }

  /**
   * Versioned word-list fetch (revised data flow doc §3). On the extension
   * channel the background serves version-hits from local storage; on a miss
   * — or anywhere without an extension — this is the direct get. Anything
   * unexpected falls back to the direct path rather than failing the run.
   */
  async function getCachedWordList(config, session, kind, action, id, version, getPayload) {
    if (
      config && config.channel === 'extension'
      && typeof window !== 'undefined'
      && typeof id === 'string' && id
    ) {
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (session && session.jwt) headers.Authorization = `Bearer ${session.jwt}`;
        const result = await postDictRequest(config, {
          kind,
          id,
          version: version === undefined || version === null ? '' : version,
          action,
          actionPayload: getPayload,
        }, headers);
        if (result && result.ok === true && result.data && result.data.version) {
          return result.data;
        }
      } catch (e) {
        // fall through to the direct path
      }
    }
    return postAction(config, session, action, getPayload, true);
  }

  /** Sector word packs: one pack's words, versioned. */
  async function getCachedWordPack(config, session, { id, version }) {
    return getCachedWordList(config, session, 'wordpack', 'qaWordPacks', id, version, { op: 'words', id });
  }

  async function getCachedDictionary(config, session, { version, canvasId }) {
    const id = canvasId ? `site:${canvasId}` : 'site';
    return getCachedWordList(config, session, 'dictionary', 'qaDictionary', id, version, {
      op: 'get',
      canvasId,
    });
  }

  /** Sector word packs: catalogue, one pack's words, canvas switch. */
  async function getQaWordPacks(config, session, payload) {
    return postAction(config, session, 'qaWordPacks', payload || { op: 'list' }, true);
  }

  /** The site's spelling dictionary (get, add, remove). */
  async function getQaDictionary(config, session, payload) {
    return postAction(config, session, 'qaDictionary', payload || { op: 'get' }, true);
  }

  /** What this page has already been raised to, for links and the selector. */
  async function getQaTickets(config, session, payload) {
    return postAction(config, session, 'qaGetTickets', payload, true);
  }

  /** One ticket's actual Jira fields for the View Ticket overlay. */
  async function getQaTicket(config, session, payload) {
    return postAction(config, session, 'qaGetTicket', payload, true);
  }

  async function getQaDictionaries(config, session) {
    return postAction(config, session, 'qaDictionaries', {}, true);
  }

  /** D125: create schema for a project / ticket type (cached by the caller). */
  async function getQaCreateMeta(config, session, payload) {
    return postAction(config, session, 'qaCreateMeta', payload, true);
  }

  /** D125: per-reviewer wizard draft (ticket definition, staged set, description). */
  async function saveQaDraft(config, session, payload) {
    return postAction(config, session, 'qaDraft', payload, true);
  }

  /** D125: create or update the reviewed ticket; clears the draft server-side. */
  async function submitQaTicket(config, session, payload) {
    return postAction(config, session, 'qaSubmit', payload, true);
  }

  /** D125: attach an uploaded file to an already-created QA ticket. */
  async function attachQaTicket(config, session, payload) {
    return postAction(config, session, 'qaAttach', payload, true);
  }

  async function listCanvasesForUser(config, session) {
    return postAction(config, session, 'listCanvasesForUser', {}, true);
  }

  async function createCanvas(config, session, canvasName, targetUrl) {
    return postAction(config, session, 'createCanvas', { canvasName, targetUrl }, true);
  }

  async function searchUsers(config, session, projectKey, query) {
    return postAction(config, session, 'searchUsers', { projectKey, query }, true);
  }

  /**
   * Uploads a data-URL screenshot in small chunks and returns an upload id.
   * createIssue then sends only the id, never the binary payload.
   */
  async function uploadScreenshot(config, session, dataUrl) {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl || '');
    if (!match) return null;

    const mimeType = match[1];
    const base64 = match[2];
    const begin = await postAction(
      config,
      session,
      'beginScreenshotUpload',
      { mimeType, size: base64.length },
      true,
    );
    if (!begin || !begin.uploadId) return null;

    const chunkSize = begin.chunkSize || 200 * 1024;
    let index = 0;
    for (let offset = 0; offset < base64.length; offset += chunkSize, index += 1) {
      await postAction(
        config,
        session,
        'uploadScreenshotChunk',
        {
          uploadId: begin.uploadId,
          index,
          data: base64.slice(offset, offset + chunkSize),
        },
        true,
      );
    }

    return begin.uploadId;
  }

  /**
   * Any file, not just images: the web trigger validates the type and Jira
   * enforces the size. Returns an upload id for createIssue to attach.
   */
  async function uploadAttachment(config, session, { dataUrl, filename, mimeType }) {
    const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl || '');
    if (!match) return null;

    const type = mimeType || match[1];
    const base64 = match[2];
    const begin = await postAction(
      config,
      session,
      'beginScreenshotUpload',
      { mimeType: type, size: base64.length, filename: filename || null },
      true,
    );
    if (!begin || !begin.uploadId) return null;

    const chunkSize = begin.chunkSize || 200 * 1024;
    let index = 0;
    for (let offset = 0; offset < base64.length; offset += chunkSize, index += 1) {
      await postAction(
        config,
        session,
        'uploadScreenshotChunk',
        { uploadId: begin.uploadId, index, data: base64.slice(offset, offset + chunkSize) },
        true,
      );
    }
    return begin.uploadId;
  }

  async function getAttachmentLimits(config, session) {
    if (attachmentLimitsCache && Date.now() - attachmentLimitsCache.at < LOOKUP_TTL_MS) {
      return attachmentLimitsCache.data;
    }
    const data = await postAction(config, session, 'attachmentLimits', {}, true);
    attachmentLimitsCache = { at: Date.now(), data };
    return data;
  }

  return {
    postAction,
    getPins,
    createIssue,
    exchangeGuestCode,
    getTransitions,
    updateIssue,
    updatePinPosition,
    getPriorities,
    getIssueTypes,
    getStyleGuide,
    getQaDecisions,
    saveQaDecisions,
    getQaIgnore,
    setQaIgnore,
    raiseQa,
    setQaContainer,
    toggleQaFinding,
    getQaDictionary,
    getQaWordPacks,
    getCachedWordPack,
    getCachedDictionary,
    getQaTickets,
    getQaTicket,
    getQaDictionaries,
    getQaCreateMeta,
    saveQaDraft,
    submitQaTicket,
    attachQaTicket,
    listCanvasesForUser,
    createCanvas,
    searchUsers,
    uploadScreenshot,
    uploadAttachment,
    getAttachmentLimits,
  };
}

const browserClient = createApiClient();

export const postAction = browserClient.postAction;
export const getPins = browserClient.getPins;
export const createIssue = browserClient.createIssue;
export const exchangeGuestCode = browserClient.exchangeGuestCode;
export const getTransitions = browserClient.getTransitions;
export const updateIssue = browserClient.updateIssue;
export const updatePinPosition = browserClient.updatePinPosition;
export const getPriorities = browserClient.getPriorities;
export const getIssueTypes = browserClient.getIssueTypes;
export const getStyleGuide = browserClient.getStyleGuide;
export const getQaDecisions = browserClient.getQaDecisions;
export const saveQaDecisions = browserClient.saveQaDecisions;
export const getQaIgnore = browserClient.getQaIgnore;
export const setQaIgnore = browserClient.setQaIgnore;
export const raiseQa = browserClient.raiseQa;
export const setQaContainer = browserClient.setQaContainer;
export const toggleQaFinding = browserClient.toggleQaFinding;
export const getQaDictionary = browserClient.getQaDictionary;
export const getQaWordPacks = browserClient.getQaWordPacks;
export const getCachedWordPack = browserClient.getCachedWordPack;
export const getCachedDictionary = browserClient.getCachedDictionary;
export const getQaTickets = browserClient.getQaTickets;
export const getQaTicket = browserClient.getQaTicket;
export const getQaDictionaries = browserClient.getQaDictionaries;
export const getQaCreateMeta = browserClient.getQaCreateMeta;
export const saveQaDraft = browserClient.saveQaDraft;
export const submitQaTicket = browserClient.submitQaTicket;
export const attachQaTicket = browserClient.attachQaTicket;
export const listCanvasesForUser = browserClient.listCanvasesForUser;
export const createCanvas = browserClient.createCanvas;
export const searchUsers = browserClient.searchUsers;
export const uploadScreenshot = browserClient.uploadScreenshot;
export const uploadAttachment = browserClient.uploadAttachment;
export const getAttachmentLimits = browserClient.getAttachmentLimits;

import crypto from 'crypto';
import api, { route, getAppContext } from '@forge/api';
import { WhereConditions } from '@forge/kvs';
import { getInstallationConfig, mutateInstallationConfig } from '../../lib/config.js';
import { kvs, kvsGet, kvsSet, kvsQueryAll, kvsDelete } from '../../lib/kvs.js';
import { trackLicensedUser } from '../../lib/license.js';
import { generateSessionJwt } from '../../lib/tokens.js';
import { errorResponse, errorResult, internalError } from '../../lib/errors.js';
import { resolveWebtriggerUrls } from '../../lib/webtriggerUrls.js';
import { createSeedTicket } from '../../lib/canvas.js';
import { MAX_CANVAS_NAME } from '../../lib/canvasNames.js';
import { isGeneratedCanvasKey } from '../../lib/canvasIdentity.js';
import { setSeedTicketArchived, deleteSeedTicket } from '../../lib/canvasTickets.js';
import { emptyCanvasSummary, patchCanvasSummary } from './dashboard.js';
import { prefillConfigKey, normalizePrefillFields, readCanvasPrefill } from '../../lib/fieldPrefill.js';
import {
  clearCanvasThumbnailResult,
  deleteCanvasRecord,
  loadCanvasRecords,
  readCanvasRecord,
  renameCanvasRecord,
  setCanvasFolderResult,
  setCanvasStyleGuideResult,
  updateCanvasRecordResult,
} from '../../lib/canvasRegistry.js';
import {
  addCanvasFolder,
  mergeFolderNames,
  readCanvasFolders,
  removeCanvasFolder,
} from '../../lib/canvasFolders.js';
import {
  createStyleGuide,
  deleteStyleGuide,
  guideUsage,
  readStyleGuide,
  readStyleGuides,
  updateStyleGuide,
} from '../../lib/qaStyleGuides.js';
import { createInvite } from '../../lib/invites.js';
import { enrichCanvasAccess } from '../../lib/canvasPages.js';
import { tokenReference } from '../../lib/tokenRef.js';
import { isJiraAdmin, requireAdmin } from '../../lib/access.js';
import { qaAccountAllowed } from '../../lib/qaAccess.js';
import { METADATA_PROPERTY_KEY, metadataFromIssue } from '../../lib/metadata.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { SDK_VERSION } from '../../lib/version.js';
import {
  addDictionaryWord,
  importDictionaryCsv,
  readDictionary,
  removeDictionaryWord,
} from '../../lib/qaDictionary.js';
import { readCanvasQaConfig, writeCanvasQaConfig } from '../../lib/qaCanvasConfig.js';
import { listAllPacks, deleteGlossary, saveGlossary } from '../../lib/qaGlossaries.js';
import { selectableLanguages } from '../../shared/languages.js';
import { DICTIONARY_CATALOGUE, dictionaryCatalogueEntry } from '../../shared/dictionaryCatalogue.js';

const CANVAS_TOKEN_TTL_SECONDS = 2592000;
const SESSION_TTL_SECONDS = 8 * 60 * 60;

// Flow 1 (D46): the one-time code a Jira tab mints for the extension. Short
// enough that a leaked code is useless, long enough to survive a slow tab.
const LOGIN_CODE_TTL_SECONDS = 120;

// Fields the app writes itself; mapping an auxiliary value onto them would
// clobber the ticket's own data (D41).
const MANAGED_FIELD_IDS = new Set([
  'summary', 'description', 'labels', 'issuetype', 'project', 'reporter',
  'assignee', 'priority', 'parent', 'status', 'attachment', 'comment',
  'created', 'updated', 'resolution', 'resolutiondate', 'timetracking',
  'worklog', 'workratio', 'environment', 'security', 'issuelinks',
]);

/**
 * Custom Terms are shared by the whole site, so they may be edited by a Jira
 * admin or by someone the admin explicitly granted QA access (D144) — not by
 * every dashboard visitor.
 */
async function requireQaOrAdmin(context, message) {
  if (await isJiraAdmin(context)) return null;
  let config = null;
  try {
    config = await getInstallationConfig();
  } catch (e) {
    config = null;
  }
  const seat = Boolean(context && context.userAccess && context.userAccess.hasAccess === true);
  const accountId = (context && (context.accountId || context.userId)) || '';
  if (seat && qaAccountAllowed(config, accountId)) return null;
  return errorResult('INSUFFICIENT_SCOPE', message);
}

/**
 * Admin-only Jira user directory search for the QA allowlist (D144). Uses the
 * app's Jira identity because the admin page must not trust a client-supplied
 * user list; returns only id and display label.
 */
export async function searchQaUsers(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can search users.');
  if (denied) return denied;
  const query = payload && typeof payload.query === 'string' ? payload.query.trim() : '';
  if (!query) return { ok: true, data: { users: [] } };
  if (query.length > 120) return errorResult('VALIDATION_ERROR', 'Search is too long.');
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/user/search?query=${query}&maxResults=20`);
    if (!res.ok) return errorResult('INTERNAL', `User search failed with HTTP ${res.status}.`);
    const data = await res.json();
    const values = Array.isArray(data) ? data : ((data && data.values) || []);
    const seen = new Set();
    const users = [];
    for (const user of values) {
      const accountId = user && typeof user.accountId === 'string' ? user.accountId.trim() : '';
      if (!accountId || seen.has(accountId)) continue;
      seen.add(accountId);
      users.push({
        accountId,
        displayName: user && typeof user.displayName === 'string' ? user.displayName.trim().slice(0, 120) : '',
      });
      if (users.length >= 20) break;
    }
    return { ok: true, data: { users } };
  } catch (e) {
    return internalError(e, 'searchQaUsers');
  }
}

function canvasKeyOf(payload) {
  return payload && typeof payload.canvasKey === 'string' ? payload.canvasKey.trim() : '';
}

/** Bundled languages plus the installation's permanent downloads (D94). */
function installedLanguageOptions(config) {
  const bundled = selectableLanguages().map((language) => ({ ...language, bundled: true }));
  const installed = Array.isArray(config && config.qaInstalledLanguages)
    ? config.qaInstalledLanguages.filter((code) => typeof code === 'string')
    : [];
  const extra = installed
    .map((code) => dictionaryCatalogueEntry(code))
    .filter(Boolean)
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      nativeName: entry.nativeName,
      bundled: false,
    }));
  return bundled.concat(extra);
}

/**
 * QA settings: the installation-wide objects, with no canvas in the picture.
 *
 * Custom Terms, dictionaries and the sector catalogue are shared by every
 * canvas, so they are edited here and only *applied* on a canvas.
 */
export async function getQaSettings(context) {
  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can open QA settings.');
  if (denied) return denied;

  const config = await getInstallationConfig();
  const installedLanguages = Array.isArray(config.qaInstalledLanguages)
    ? config.qaInstalledLanguages
    : [];
  const [words, allPacks, guides, usage] = await Promise.all([
    readDictionary(),
    listAllPacks(),
    readStyleGuides(),
    guideUsage(),
  ]);
  return {
    ok: true,
    data: {
      words,
      languages: installedLanguageOptions(config),
      installedLanguages,
      dictionaryCatalogue: DICTIONARY_CATALOGUE,
      packs: allPacks,
      styleGuides: guides.map((guide) => ({ ...guide, usedBy: usage.get(guide.id) || 0 })),
    },
  };
}

/** Install or remove permanent dictionaries for the whole installation (D94). */
export async function setQaInstalledLanguages(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can install dictionaries.');
  if (denied) return denied;

  const raw = Array.isArray(payload && payload.languages) ? payload.languages : null;
  if (!raw) return errorResult('BAD_REQUEST', 'languages must be an array of dictionary codes.');

  const next = [];
  for (const value of raw) {
    const code = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!code) continue;
    const entry = dictionaryCatalogueEntry(code);
    if (!entry) return errorResult('BAD_REQUEST', `${code} is not an available dictionary.`);
    if (!next.includes(entry.id)) next.push(entry.id);
  }

  const config = await getInstallationConfig();
  const current = Array.isArray(config.qaInstalledLanguages) ? config.qaInstalledLanguages : [];
  const removed = current.filter((code) => !next.includes(code));
  if (removed.length > 0) {
    // A canvas that explicitly selects a language must not lose its dictionary
    // underneath it. Auto is not a selection: pages simply prompt again.
    const records = await loadCanvasRecords();
    for (const record of records.values()) {
      const qa = await readCanvasQaConfig(record.key);
      if (removed.includes(qa.language)) {
        const entry = dictionaryCatalogueEntry(qa.language);
        return errorResult(
          'VALIDATION_ERROR',
          `${entry ? entry.name : qa.language} is still selected on ${record.name}. `
          + 'Choose another language on that canvas before removing the dictionary.',
        );
      }
    }
  }

  const written = await mutateInstallationConfig((draft) => ({
    ...draft,
    qaInstalledLanguages: next,
  }));
  return {
    ok: true,
    data: {
      installedLanguages: Array.isArray(written.qaInstalledLanguages) ? written.qaInstalledLanguages : [],
    },
  };
}

/**
 * The canvas page's view of Custom Terms: the list plus this canvas's switch.
 */
export async function getCanvasQaTerms(context, payload) {
  const canvasKey = canvasKeyOf(payload);
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');

  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can read Custom Terms.');
  if (denied) return denied;

  const [config, words, record, guides] = await Promise.all([
    readCanvasQaConfig(canvasKey),
    readDictionary(),
    readCanvasRecord(canvasKey),
    readStyleGuides(),
  ]);
  const enabledPacks = new Set(config.packs);
  return {
    ok: true,
    data: {
      canvasKey,
      enabled: config.customTerms,
      updatedBy: config.updatedBy,
      updatedAt: config.updatedAt,
      words,
      language: config.language,
      languages: installedLanguageOptions(await getInstallationConfig()),
      styleGuideId: (record && record.styleGuideId) || null,
      styleGuides: guides.map((guide) => ({ id: guide.id, name: guide.name })),
      packs: (await listAllPacks()).map((pack) => ({ ...pack, enabled: enabledPacks.has(pack.id) })),
    },
  };
}

export async function setCanvasQaTermsEnabled(context, payload) {
  const canvasKey = canvasKeyOf(payload);
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');

  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can change Custom Terms.');
  if (denied) return denied;

  const written = await writeCanvasQaConfig(
    canvasKey,
    { customTerms: payload.enabled !== false },
    { by: (context && (context.accountId || context.userId)) || null },
  );
  if (!written.ok) return errorResult(written.busy ? 'RATE_LIMITED' : 'INTERNAL', written.error);
  return {
    ok: true,
    data: { enabled: written.config.customTerms, updatedBy: written.config.updatedBy },
  };
}

export async function setCanvasQaLanguage(context, payload) {
  const canvasKey = canvasKeyOf(payload);
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');

  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can change the language.');
  if (denied) return denied;

  const requested = payload && typeof payload.language === 'string' ? payload.language.trim() : '';
  // Bundled languages and the installation's permanent downloads (D94). A
  // temporary, per-page download never changes a canvas.
  const installed = await getInstallationConfig();
  const known = installedLanguageOptions(installed).some((language) => language.id === requested);
  if (requested !== 'auto' && !known) {
    return errorResult('BAD_REQUEST', 'That language is not available.');
  }

  const written = await writeCanvasQaConfig(
    canvasKey,
    { language: requested || 'auto' },
    { by: (context && (context.accountId || context.userId)) || null },
  );
  if (!written.ok) return errorResult(written.busy ? 'RATE_LIMITED' : 'INTERNAL', written.error);
  return { ok: true, data: { language: written.config.language } };
}

export async function uploadQaGlossary(context, payload) {
  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can add a glossary.');
  if (denied) return denied;

  const name = payload && typeof payload.name === 'string' ? payload.name.trim() : '';
  const text = payload && typeof payload.csv === 'string' ? payload.csv : '';
  if (!name) return errorResult('BAD_REQUEST', 'A glossary name is required.');

  const saved = await saveGlossary({
    name,
    text,
    uploadedBy: (context && (context.accountId || context.userId)) || null,
  });
  if (saved.error) {
    if (saved.busy) return errorResult('RATE_LIMITED', saved.error);
    if (saved.failed) return errorResult('INTERNAL', saved.error);
    return errorResult('VALIDATION_ERROR', saved.error);
  }
  return { ok: true, data: saved };
}

export async function deleteQaGlossary(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can remove a glossary.');
  if (denied) return denied;

  const id = payload && typeof payload.id === 'string' ? payload.id.trim() : '';
  if (!id) return errorResult('BAD_REQUEST', 'A glossary id is required.');

  const removed = await deleteGlossary(id);
  if (removed.error) {
    if (removed.busy) return errorResult('RATE_LIMITED', removed.error);
    if (removed.failed) return errorResult('INTERNAL', removed.error);
    return errorResult('VALIDATION_ERROR', removed.error);
  }
  return { ok: true, data: { id: removed.deleted } };
}

export async function setCanvasQaPacks(context, payload) {
  const canvasKey = canvasKeyOf(payload);
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');

  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can change word packs.');
  if (denied) return denied;

  const written = await writeCanvasQaConfig(
    canvasKey,
    { packs: payload && Array.isArray(payload.packs) ? payload.packs : [] },
    { by: (context && (context.accountId || context.userId)) || null },
  );
  if (!written.ok) return errorResult(written.busy ? 'RATE_LIMITED' : 'INTERNAL', written.error);
  return { ok: true, data: { packs: written.config.packs } };
}

export async function addCanvasQaTerm(context, payload) {
  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can add a term.');
  if (denied) return denied;

  const word = payload && typeof payload.word === 'string' ? payload.word.trim() : '';
  if (!word) return errorResult('BAD_REQUEST', 'A word is required.');

  const words = await addDictionaryWord(word, {
    by: (context && (context.accountId || context.userId)) || null,
    definition: payload && typeof payload.definition === 'string' ? payload.definition : '',
    source: 'manual',
  });
  if (!words) return errorResult('RATE_LIMITED', 'Another dictionary change is in progress. Try again.');
  if (!Array.isArray(words)) return internalError(new Error('Dictionary change failed'), 'addCanvasQaTerm');
  return { ok: true, data: { words } };
}

export async function removeCanvasQaTerm(context, payload) {
  // Removing a shared term changes what every reviewer sees, and is the one
  // way to make a hidden flag come back: admin-only (D88).
  const denied = await requireAdmin(context, 'Only Jira admins can remove a term.');
  if (denied) return denied;

  const word = payload && typeof payload.word === 'string' ? payload.word.trim() : '';
  if (!word) return errorResult('BAD_REQUEST', 'A word is required.');

  const words = await removeDictionaryWord(word);
  if (!words) return errorResult('RATE_LIMITED', 'Another dictionary change is in progress. Try again.');
  if (!Array.isArray(words)) return internalError(new Error('Dictionary change failed'), 'removeCanvasQaTerm');
  return { ok: true, data: { words } };
}

export async function importCanvasQaTerms(context, payload) {
  // A bulk import is a bulk write to the shared list: admin-only (D88).
  const denied = await requireAdmin(context, 'Only Jira admins can import terms.');
  if (denied) return denied;

  const csv = payload && typeof payload.csv === 'string' ? payload.csv : '';
  if (!csv.trim()) return errorResult('BAD_REQUEST', 'A CSV file is required.');

  const report = await importDictionaryCsv(csv, {
    by: (context && (context.accountId || context.userId)) || null,
    dryRun: Boolean(payload && payload.dryRun),
  });
  if (!report) return errorResult('RATE_LIMITED', 'Another dictionary change is in progress. Try again.');
  if (report.error) return errorResult('BAD_REQUEST', report.error);
  if (report.writeFailed || report.readFailed) {
    return internalError(new Error('Dictionary import failed'), 'importCanvasQaTerms');
  }
  return {
    ok: true,
    data: {
      words: report.entries,
      added: report.added,
      duplicates: report.duplicates,
      rejected: report.rejected,
      preview: Boolean(payload && payload.dryRun),
    },
  };
}

/**
 * Text-compatible Jira fields for the canvas mapping dropdown (D41).
 *
 * Only single-line/multi-line text and URL fields qualify (`schema.type` of
 * `string` with no `items`), so a pre-filled value can always be written as a
 * plain string. This is the catalogue an admin picks from when configuring a
 * project; canvases only ever use that project's chosen subset.
 */
export async function listTextFields(context) {
  const denied = await requireAdmin(context, 'Only Jira admins can configure canvases.');
  if (denied) return denied;

  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/field`);
    if (!res.ok) {
      return errorResult('INTERNAL', `Jira rejected the field list with HTTP ${res.status}.`);
    }
    const fields = await res.json();
    const list = (Array.isArray(fields) ? fields : [])
      .filter((field) => field && typeof field.id === 'string' && typeof field.name === 'string')
      .filter((field) => field.schema && field.schema.type === 'string' && !field.schema.items)
      .filter((field) => !MANAGED_FIELD_IDS.has(field.id))
      .map((field) => ({
        id: field.id,
        name: field.name,
        custom: Boolean(field.custom),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return { ok: true, data: { fields: list } };
  } catch (e) {
    return internalError(e, 'listTextFields');
  }
}

/**
 * Resolve the canvas a dashboard action refers to. The payload carries a key,
 * a name, or both; `resolveCanvas` is the one place that knows the rules, so a
 * missing name-index row no longer makes an action fail while the overlay
 * happily resolves the same canvas.
 */
async function canvasFromPayload(payload) {
  return resolveCanvas(canvasIdsFromPayload(payload));
}

/**
 * The canvas's stored pre-fills, plus its label and whether it can be renamed.
 * Reads by key (D42).
 */
export async function getCanvasConfig(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can configure canvases.');
  if (denied) return denied;

  const resolved = await canvasFromPayload(payload);
  if (!resolved) return errorResult('NOT_FOUND', 'That canvas is not known yet.');
  const canvasKey = resolved.key;

  try {
    const record = resolved;
    const stored = await kvsGet(prefillConfigKey(canvasKey));
    return {
      ok: true,
      data: {
        canvasKey,
        canvasName: record ? record.name : canvasKey,
        thumbnailCaptured: Boolean(record && record.thumbnailVersion === 2 && record.thumbnail),
        thumbnailNote: (record && record.thumbnailNote) || null,
        prefillFields: readCanvasPrefill(stored),
        // D51: the QA pack's per-canvas style guide.
      },
    };
  } catch (e) {
    return internalError(e, 'getCanvasConfig');
  }
}

/**
 * Replace a canvas's pre-fills (D41). Called from the canvas page, so a
 * creator can change the values without recreating the canvas.
 */
export async function setCanvasConfig(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can configure canvases.');
  if (denied) return denied;

  const resolved = await canvasFromPayload(payload);
  if (!resolved) return errorResult('NOT_FOUND', 'That canvas is not known yet.');
  const canvasKey = resolved.key;

  const normalised = normalizePrefillFields(payload && payload.prefillFields);
  if (!normalised.ok) {
    return errorResult('BAD_REQUEST', normalised.message);
  }

  try {
    await kvsSet(prefillConfigKey(canvasKey), {
      version: 2,
      prefillFields: normalised.fields,
    });
    return {
      ok: true,
      data: { canvasKey, prefillFields: normalised.fields },
    };
  } catch (e) {
    return internalError(e, 'setCanvasConfig');
  }
}

/**
 * Rename a canvas label (D42). The key never changes, so tickets keep pointing
 * at the same canvas; the old label survives only as history.
 */
export async function renameCanvas(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can rename canvases.');
  if (denied) return denied;

  const canvasKey = payload && typeof payload.canvasKey === 'string' ? payload.canvasKey.trim() : '';
  const canvasName = payload && typeof payload.canvasName === 'string' ? payload.canvasName.trim() : '';
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');
  if (!canvasName) return errorResult('BAD_REQUEST', 'canvasName is required.');
  if (canvasName.length > MAX_CANVAS_NAME) {
    return errorResult('VALIDATION_ERROR', `canvasName must be ${MAX_CANVAS_NAME} characters or fewer.`);
  }

  try {
    const existing = await readCanvasRecord(canvasKey);
    if (!existing) return errorResult('NOT_FOUND', 'That canvas is not known.');

    const renamed = await renameCanvasRecord(canvasKey, canvasName);
    if (!renamed.ok) {
      if (renamed.reason === 'NAME_TAKEN') {
        return errorResult('VALIDATION_ERROR', 'Another canvas already uses that name.');
      }
      if (renamed.reason === 'BUSY') {
        return errorResult('RATE_LIMITED', 'Another rename is in progress. Try again.');
      }
      return errorResult('BAD_REQUEST', 'That name cannot be used.');
    }

    await patchCanvasSummary(context && context.accountId, (snapshot) => {
      if (!Array.isArray(snapshot.canvases)) return null;
      return {
        ...snapshot,
        canvases: snapshot.canvases.map((canvas) => (
          canvas.canvasKey === canvasKey
            ? {
              ...canvas,
              canvasName,
              names: Array.from(new Set([...(Array.isArray(canvas.names) ? canvas.names : []), canvasName])),
            }
            : canvas
        )),
      };
    });
    return { ok: true, data: { canvasKey, canvasName } };
  } catch (e) {
    return internalError(e, 'renameCanvas');
  }
}

/** Move a canvas into a folder (D43). Folders are labels on the canvas record. */
export async function assignCanvasFolder(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can organise canvases.');
  if (denied) return denied;

  const canvasKey = payload && typeof payload.canvasKey === 'string' ? payload.canvasKey.trim() : '';
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');

  const rawFolder = payload && typeof payload.folder === 'string' ? payload.folder.trim() : '';
  const folder = rawFolder ? rawFolder.slice(0, 60) : null;

  try {
    const result = await setCanvasFolderResult(canvasKey, folder);
    if (result.status === 'busy') return errorResult('RATE_LIMITED', 'Another change to this canvas is in progress. Try again.');
    if (result.status === 'missing') return errorResult('NOT_FOUND', 'That canvas is not known.');
    const updated = result.record;
    if (!updated) return errorResult('NOT_FOUND', 'That canvas is not known.');
    if (folder) await addCanvasFolder(folder, { by: (context && (context.accountId || context.userId)) || null });
    // The canvas moved, not the ticket list: patch the summary rather than
    // throwing it away and re-running the Jira search.
    await patchCanvasSummary(context && context.accountId, (snapshot) => {
      if (!Array.isArray(snapshot.canvases)) return null;
      const folders = Array.isArray(snapshot.folders) ? snapshot.folders : [];
      const target = updated.folder || null;
      const known = target && folders.some((name) => name.toLowerCase() === target.toLowerCase());
      return {
        ...snapshot,
        folders: target && !known
          ? folders.concat(target).sort((a, b) => a.localeCompare(b))
          : folders,
        canvases: snapshot.canvases.map((canvas) => (
          canvas.canvasKey === canvasKey ? { ...canvas, folder: target } : canvas
        )),
      };
    });
    return { ok: true, data: { canvasKey, folder: updated.folder || null } };
  } catch (e) {
    return internalError(e, 'assignCanvasFolder');
  }
}

/**
 * Folders are a registry (D90): an empty folder has no canvas to carry its
 * name, so the name is stored on its own and merged with canvas labels for
 * display. Creating is additive; deleting is refused while any canvas — active
 * or archived — still uses the folder.
 */
export async function createCanvasFolder(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can organise canvases.');
  if (denied) return denied;

  const name = payload && typeof payload.name === 'string' ? payload.name : '';
  const result = await addCanvasFolder(name, {
    by: (context && (context.accountId || context.userId)) || null,
  });
  if (result.error) {
    if (result.busy) return errorResult('RATE_LIMITED', result.error);
    if (result.failed) return errorResult('INTERNAL', result.error);
    return errorResult('BAD_REQUEST', result.error);
  }
  await patchCanvasSummary(context && context.accountId, (snapshot) => ({ ...snapshot, folders: result.folders }));
  return { ok: true, data: { folders: result.folders, added: result.added || null } };
}

export async function deleteCanvasFolder(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can organise canvases.');
  if (denied) return denied;

  const rawName = payload && typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!rawName) return errorResult('BAD_REQUEST', 'A folder name is required.');

  // Only an empty *live* folder can be deleted (D90). Archived canvases are a
  // separate world: they keep their folder label, so the archived view keeps
  // showing it, and they never block a live delete.
  const records = await loadCanvasRecords();
  const needle = rawName.toLowerCase();
  const inFolder = [...records.values()].filter(
    (record) => record && typeof record.folder === 'string' && record.folder.toLowerCase() === needle,
  );
  const live = inFolder.filter((record) => record.archived !== true);
  if (live.length > 0) {
    return errorResult(
      'BAD_REQUEST',
      live.length === 1
        ? 'One canvas is still in this folder. Move it out or archive it first.'
        : `${live.length} canvases are still in this folder. Move them out or archive them first.`,
    );
  }

  const result = await removeCanvasFolder(rawName);
  if (result.error) {
    if (result.busy) return errorResult('RATE_LIMITED', result.error);
    if (result.failed) return errorResult('INTERNAL', result.error);
    return errorResult('BAD_REQUEST', result.error);
  }
  await patchCanvasSummary(context && context.accountId, (snapshot) => ({
    ...snapshot,
    folders: result.folders,
  }));
  return { ok: true, data: { folders: result.folders, removed: result.removed || null } };
}

/**
 * The QA pack's style guide (D51), stored on the canvas record so the extension
 * receives it with the pins it already fetches.
 */
export async function setCanvasStyleGuide(context, payload) {
  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can attach a style guide.');
  if (denied) return denied;

  const canvasKey = payload && typeof payload.canvasKey === 'string' ? payload.canvasKey.trim() : '';
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');

  const styleGuideId = payload && typeof payload.styleGuideId === 'string' && payload.styleGuideId
    ? payload.styleGuideId
    : null;
  if (styleGuideId) {
    const guide = await readStyleGuide(styleGuideId);
    if (!guide) return errorResult('BAD_REQUEST', 'That style guide is not known.');
  }

  try {
    const result = await setCanvasStyleGuideResult(canvasKey, styleGuideId);
    if (result.status === 'busy') return errorResult('RATE_LIMITED', 'Another change to this canvas is in progress. Try again.');
    if (result.status === 'missing') return errorResult('NOT_FOUND', 'That canvas is not known.');
    return { ok: true, data: { canvasKey, styleGuideId } };
  } catch (e) {
    return internalError(e, 'setCanvasStyleGuide');
  }
}

/**
 * Shared style guides (D91). The QA settings page owns them; a canvas attaches
 * one. Create and edit are QA-team acts, deleting is admin-only and refused
 * while a canvas still uses the guide.
 */
export async function listQaStyleGuides(context) {
  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can open style guides.');
  if (denied) return denied;

  const guides = await readStyleGuides();
  const usage = await guideUsage();
  return {
    ok: true,
    data: {
      guides: guides.map((guide) => ({ ...guide, usedBy: usage.get(guide.id) || 0 })),
    },
  };
}

export async function createQaStyleGuide(context, payload) {
  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can create a style guide.');
  if (denied) return denied;

  const result = await createStyleGuide({
    name: payload && payload.name,
    colours: payload && payload.colours,
    fonts: payload && payload.fonts,
    by: (context && (context.accountId || context.userId)) || null,
  });
  if (result.error) {
    if (result.busy) return errorResult('RATE_LIMITED', result.error);
    if (result.failed) return errorResult('INTERNAL', result.error);
    return errorResult('BAD_REQUEST', result.error);
  }
  return { ok: true, data: { guides: result.guides, guide: result.guide } };
}

export async function updateQaStyleGuide(context, payload) {
  const denied = await requireQaOrAdmin(context, 'Only Jira admins or the QA team can edit a style guide.');
  if (denied) return denied;

  const id = payload && typeof payload.id === 'string' ? payload.id : '';
  if (!id) return errorResult('BAD_REQUEST', 'A style guide id is required.');
  const result = await updateStyleGuide(id, {
    name: payload && payload.name,
    colours: payload && payload.colours,
    fonts: payload && payload.fonts,
    by: (context && (context.accountId || context.userId)) || null,
  });
  if (result.error) {
    if (result.busy) return errorResult('RATE_LIMITED', result.error);
    if (result.failed) return errorResult('INTERNAL', result.error);
    return errorResult('BAD_REQUEST', result.error);
  }
  return { ok: true, data: { guides: result.guides, guide: result.guide } };
}

export async function deleteQaStyleGuide(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can delete a style guide.');
  if (denied) return denied;

  const id = payload && typeof payload.id === 'string' ? payload.id : '';
  if (!id) return errorResult('BAD_REQUEST', 'A style guide id is required.');
  const usage = await guideUsage();
  const used = usage.get(id) || 0;
  if (used > 0) {
    return errorResult(
      'BAD_REQUEST',
      used === 1
        ? 'One canvas still uses this style guide. Detach it first.'
        : `${used} canvases still use this style guide. Detach it first.`,
    );
  }
  const result = await deleteStyleGuide(id);
  if (result.error) {
    if (result.busy) return errorResult('RATE_LIMITED', result.error);
    if (result.failed) return errorResult('INTERNAL', result.error);
    return errorResult('BAD_REQUEST', result.error);
  }
  if (!result.removed) return errorResult('NOT_FOUND', 'That style guide is not known.');
  return { ok: true, data: { guides: result.guides } };
}

/** Drop a canvas's stored preview so the next ticket recaptures it (D43). */
export async function clearCanvasPreview(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can configure canvases.');
  if (denied) return denied;

  const resolved = await canvasFromPayload(payload);
  if (!resolved) return errorResult('NOT_FOUND', 'That canvas is not known yet.');
  const canvasKey = resolved.key;
  try {
    const cleared = await clearCanvasThumbnailResult(canvasKey);
    if (cleared.status === 'busy') {
      return errorResult('RATE_LIMITED', 'Another change to this canvas is in progress. Try again.');
    }
    if (cleared.status === 'missing') {
      return errorResult('NOT_FOUND', 'That canvas is not known.');
    }
    return { ok: true, data: { canvasKey } };
  } catch (e) {
    return internalError(e, 'clearCanvasPreview');
  }
}

/** The installation-level text-field catalogue a canvas can pre-fill (D41). */
export async function listAvailableTextFields(context) {
  const denied = await requireAdmin(context, 'Only Jira admins can configure canvases.');
  if (denied) return denied;

  try {
    const config = await getInstallationConfig();
    // The catalogue is installation-level (D41). The first cut kept one per
    // project; nothing writes that shape any more, so it is not read.
    const fields = Array.isArray(config.textFields) ? config.textFields : [];

    return { ok: true, data: { fields } };
  } catch (e) {
    return internalError(e, 'listAvailableTextFields');
  }
}

function resolveInstallationId(context) {
  try {
    const ari = getAppContext().installationAri;
    if (ari) return ari.toString();
  } catch (e) {
    // fall through
  }
  return (context && context.installationId) || (context && context.extension && context.extension.installation && context.extension.installation.id) || '';
}

async function lookupUser(accountId) {
  if (!accountId) return { displayName: null, emailAddress: null };
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
    if (!res.ok) return { displayName: null, emailAddress: null };
    const data = await res.json();
    return {
      displayName: (data && data.displayName) || null,
      emailAddress: (data && data.emailAddress) || null,
    };
  } catch (e) {
    return { displayName: null, emailAddress: null };
  }
}

async function computePermittedProjects(mode, canvasKey) {
  if (mode === 'open') {
    return { ok: true, permittedProjects: '*' };
  }

  // Page the browse snapshot to completion. A single page of 100 used to be
  // collapsed to '*' — granting every project, including ones the user cannot
  // browse (S3-03). Fail closed if the installation somehow exceeds the cap.
  const projects = [];
  const seen = new Set();
  let startAt = 0;
  let complete = false;
  const MAX_PAGES = 50;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const raw = await api.asUser().requestJira(
      route`/rest/api/3/project/search?action=browse&maxResults=100&startAt=${startAt}`,
    );
    if (!raw.ok) throw new Error(`Project browse failed with HTTP ${raw.status}.`);
    const payload = await raw.json();
    const values = payload && Array.isArray(payload.values) ? payload.values : (Array.isArray(payload) ? payload : []);
    for (const project of values) {
      const key = project && typeof project.key === 'string' ? project.key : '';
      if (!key || seen.has(key)) continue;
      seen.add(key);
      projects.push(key);
    }
    const total = payload && Number.isFinite(Number(payload.total)) ? Number(payload.total) : null;
    if (values.length === 0 || (payload && payload.isLast === true) || values.length < 100
      || (total !== null && projects.length >= total)) {
      complete = true;
      break;
    }
    startAt += values.length;
  }
  if (!complete) {
    throw new Error('Project browse exceeded the pagination cap; refusing to widen access.');
  }
  const permittedProjects = projects;

  if (!canvasKey) {
    return { ok: true, permittedProjects };
  }

  // Paged scan, capped like the other installation scans (2,000 issues). A
  // single page of 100 made a canvas whose tickets fell past it look
  // ticket-less and skipped the intersection below (M-11 residual, RD-4).
  const pinKeys = new Set();
  let nextPageToken = null;
  let scanned = 0;
  let truncated = false;
  do {
    const body = {
      jql: 'labels = "jiratack"',
      fields: ['project'],
      properties: [METADATA_PROPERTY_KEY],
      maxResults: 100,
    };
    if (nextPageToken) body.nextPageToken = nextPageToken;
    const search = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!search.ok) throw new Error(`Canvas access scan failed with HTTP ${search.status}.`);
    const searchPayload = await search.json();
    if (!searchPayload || !Array.isArray(searchPayload.issues)) {
      throw new Error('Canvas access scan returned no issue list.');
    }
    const issues = searchPayload.issues;
    for (const issue of issues) {
      const metadata = metadataFromIssue(issue);
      // Identity is the canvas key (D42/D93). Matching the label here made a
      // renamed canvas look ticket-less, which skipped the intersection check
      // below and handed the token every project the viewer can browse.
      if (metadata && metadata.pin.canvasId === canvasKey) {
        const projectKey = issue.fields && issue.fields.project && issue.fields.project.key;
        if (projectKey) pinKeys.add(projectKey);
      }
    }
    scanned += issues.length;
    nextPageToken = searchPayload && !searchPayload.isLast ? searchPayload.nextPageToken : null;
    truncated = scanned >= 2000 && Boolean(nextPageToken);
    if (!nextPageToken || issues.length === 0) break;
  } while (scanned < 2000);

  // If the cap stopped the scan before any of this canvas's tickets appeared,
  // the canvas is not proven empty: fail closed rather than skip the gate.
  if (truncated && pinKeys.size === 0) {
    throw new Error('Canvas access scan hit its cap before finding the canvas.');
  }

  const pinProjectKeys = [...pinKeys];
  const intersection = pinProjectKeys.filter((k) => permittedProjects.includes(k));

  if (pinProjectKeys.length > 0 && intersection.length === 0) {
    return {
      ok: false,
      error: errorResponse('NO_CANVAS_ACCESS', 'You do not have access to any project in this canvas.'),
    };
  }

  return { ok: true, permittedProjects };
}

export async function generateCanvasToken(context, payload) {
  await trackLicensedUser(context);

  const requestedKey = payload && typeof payload.canvasKey === 'string' ? payload.canvasKey.trim() : '';
  const scope = payload && payload.scope;

  if (!requestedKey) {
    return errorResult('BAD_REQUEST', 'canvasKey is required.');
  }
  const canvasRecordForToken = await readCanvasRecord(requestedKey);
  if (!canvasRecordForToken) return errorResult('NOT_FOUND', 'That canvas is not known.');
  const canvasName = canvasRecordForToken.name;
  const canvasKey = canvasRecordForToken.key;
  if (scope !== 'create' && scope !== 'view') {
    return errorResult('BAD_REQUEST', 'scope must be "create" or "view".');
  }

  if (scope === 'create' && context && context.userAccess && context.userAccess.hasAccess === false) {
    return errorResult('LICENSE_INACTIVE', 'JiraTack license is not active.');
  }

  const config = await getInstallationConfig();

  let permitted;
  try {
    permitted = await computePermittedProjects(config.viewPermissionMode, canvasKey);
  } catch (e) {
    return internalError(e, 'generateCanvasToken');
  }
  if (!permitted.ok) return permitted;

  const permittedProjects = permitted.permittedProjects;

  // Scope the bookmarklet to a selection of canvases (D43). 'all' keeps the
  // link current as canvases are added; a list freezes it and must be
  // regenerated to include new canvases.
  let permittedCanvasKeys = 'all';
  if (payload && Array.isArray(payload.permittedCanvasKeys)) {
    const keys = payload.permittedCanvasKeys
      .map((key) => (typeof key === 'string' ? key.trim() : ''))
      .filter(Boolean)
      .slice(0, 200);
    if (keys.length === 0) {
      return errorResult('VALIDATION_ERROR', 'Choose at least one canvas, or allow all canvases.');
    }
    const unique = Array.from(new Set(keys));
    for (const key of unique) {
      if (!(await readCanvasRecord(key))) {
        return errorResult('NOT_FOUND', 'One of those canvases is not known.');
      }
    }
    permittedCanvasKeys = unique;
  }

  const userId = (context && (context.accountId || context.userId)) || '';
  const installationId = resolveInstallationId(context);

  const token = crypto.randomBytes(32).toString('hex');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + CANVAS_TOKEN_TTL_SECONDS * 1000;

  const record = {
    canvasKey,
    canvasName,
    userId: String(userId),
    installationId: String(installationId),
    scope: String(scope),
    isAdmin: await isJiraAdmin(context),
    issuedAt,
    expiresAt,
    revoked: false,
    permittedProjectsJson: JSON.stringify(permittedProjects),
    permittedCanvasKeysJson: JSON.stringify(permittedCanvasKeys),
  };

  try {
    console.log('[JiraTack] Saving token record:', record);
    await kvsSet(`canvasTokens:${token}`, record, { ttl: { value: 30, unit: 'DAYS' } });
  } catch (e) {
    return internalError(e, 'generateCanvasToken');
  }

  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'jiratack',
    sub: userId,
    aud: installationId,
    canvasId: canvasKey,
    canvasName,
    scope,
    permittedProjects,
    isAdmin: record.isAdmin === true,
    // D51/D144: QA writes re-check this claim, and the claim only follows the
    // site switch plus the admin's explicit allowlist.
    qaAvailable: qaAccountAllowed(config, userId),
    iat,
    exp: iat + SESSION_TTL_SECONDS,
  };

  let sessionJwt = null;
  try {
    sessionJwt = await generateSessionJwt(claims);
  } catch (e) {
    return internalError(e, 'generateCanvasToken');
  }

  const { apiUrl, sdkUrl } = await resolveWebtriggerUrls(config);

  return {
    ok: true,
    data: {
      token,
      sessionJwt,
      apiUrl,
      sdkUrl,
      sdkVersion: SDK_VERSION,
      canvasId: canvasKey,
      canvasName,
      scope,
      permittedProjects,
    },
  };
}

export async function generateGuestToken(context, payload) {
  await trackLicensedUser(context);

  // A guest link is mintable by any user holding a JiraTack seat, not just
  // site admins; the seat is the authorisation boundary.
  if (context && context.userAccess && context.userAccess.hasAccess === false) {
    return errorResult('LICENSE_INACTIVE', 'JiraTack license is not active.');
  }

  const rawKeys = payload && payload.permittedCanvasKeys;
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
    return errorResult('VALIDATION_ERROR', 'permittedCanvasKeys must be a non-empty array of canvas keys.');
  }
  if (rawKeys.length > 50) {
    return errorResult('VALIDATION_ERROR', 'permittedCanvasKeys cannot contain more than 50 canvases.');
  }

  const accessInput = [];
  const seenKeys = new Set();
  for (const rawKey of rawKeys) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!key) {
      return errorResult('VALIDATION_ERROR', 'Each permitted canvas must be a canvas key.');
    }
    const record = await readCanvasRecord(key);
    if (!record) return errorResult('NOT_FOUND', 'One of those canvases is not known.');
    if (seenKeys.has(record.key)) continue;
    seenKeys.add(record.key);
    accessInput.push({ key: record.key, name: record.name, targetUrl: record.targetUrl || null });
  }
  const canvasAccess = await enrichCanvasAccess(accessInput);
  const permittedCanvasKeys = canvasAccess.map((item) => item.key);

  const config = await getInstallationConfig();

  let permitted;
  try {
    permitted = await computePermittedProjects(config.viewPermissionMode, null);
  } catch (e) {
    return internalError(e, 'generateGuestToken');
  }
  if (!permitted.ok) return permitted;

  const guestName = typeof (payload && payload.guestName) === 'string' ? payload.guestName.trim() : '';
  const guestEmail = typeof (payload && payload.guestEmail) === 'string' ? payload.guestEmail.trim() : '';
  if (guestName.length === 0 || guestName.length > 200) {
    return errorResult('VALIDATION_ERROR', 'guestName is required (1-200 characters).');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail) || guestEmail.length > 320) {
    return errorResult('VALIDATION_ERROR', 'A valid guestEmail is required.');
  }

  const issuer = (context && (context.accountId || context.userId)) || '';
  const installationId = resolveInstallationId(context);
  const sponsor = await lookupUser(issuer);

  let created;
  try {
    created = await createInvite({
      issuer,
      issuedByName: sponsor.displayName,
      issuerEmail: sponsor.emailAddress,
      guestName,
      guestEmail,
      permittedCanvasKeys,
      canvasAccess,
      permittedProjects: permitted.permittedProjects,
      installationId,
    });
  } catch (e) {
    return internalError(e, 'generateGuestToken');
  }
  const token = created.token;

  let installUrl = null;
  try {
    ({ installUrl } = await resolveWebtriggerUrls(config));
  } catch (e) {
    installUrl = null;
  }
  const installerUrl = installUrl
    ? `${installUrl}${installUrl.includes('?') ? '&' : '?'}code=${encodeURIComponent(created.code)}`
    : null;

  return {
    ok: true,
    data: {
      token,
      code: created.code,
      installerUrl,
      scope: 'guest_create',
      permittedCanvasKeys,
      canvasAccess,
      permittedProjects: permitted.permittedProjects,
      expiresAt: created.record.linkExpiresAt,
      guestName: created.record.guestName,
      guestEmail: created.record.guestEmail,
    },
  };
}

/**
 * Tokens are credentials. The admin surface never needs the raw value, so
 * records are identified by a short non-reversible reference instead.
 */
async function queryCanvasTokenEntries() {
  // The prefix is shared with guest invitations, so the default 1,000-row cap
  // can hide live canvas tokens from the admin list and revoke-by-ref (S3-07).
  return kvsQueryAll('canvasTokens:', { max: Infinity });
}

export async function listCanvasTokens(context) {
  const denied = await requireAdmin(context, 'Only Jira admins can list tokens.');
  if (denied) return denied;

  try {
    const tokens = (await queryCanvasTokenEntries())
      .map(({ key, value }) => ({
        tokenRef: tokenReference(String(key).replace('canvasTokens:', '')),
        canvasName: value.canvasName,
        userId: value.userId,
        scope: value.scope,
        issuedAt: value.issuedAt,
        expiresAt: value.expiresAt,
        revoked: Boolean(value.revoked),
      }))
      .sort((a, b) => (b.issuedAt || 0) - (a.issuedAt || 0));

    return { ok: true, data: { tokens } };
  } catch (e) {
    return internalError(e, 'listCanvasTokens');
  }
}

export async function revokeCanvasToken(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can revoke tokens.');
  if (denied) return denied;

  const token = payload && payload.token;
  const ref = payload && payload.tokenRef;

  try {
    let key = null;
    if (typeof token === 'string' && token.length > 0) {
      key = `canvasTokens:${token}`;
    } else if (typeof ref === 'string' && ref.length > 0) {
      const entries = await queryCanvasTokenEntries();
      const match = entries.find(({ key: entryKey }) => (
        tokenReference(String(entryKey).replace('canvasTokens:', '')) === ref
      ));
      key = match ? match.key : null;
    } else {
      return errorResult('BAD_REQUEST', 'tokenRef is required.');
    }

    if (!key) {
      return errorResult('NOT_FOUND', 'Canvas token not found.');
    }

    const existing = await kvsGet(key);
    if (!existing) {
      return errorResult('NOT_FOUND', 'Canvas token not found.');
    }

    // Tombstone, never delete (D24/S2): credentials derived from this invite
    // must remain resolvable to a revoked parent, and the admin list needs the
    // audit trail. 90 days covers the invitation review window.
    await kvsSet(
      key,
      { ...existing, revoked: true, revokedAt: Date.now() },
      { ttl: { value: 90, unit: 'DAYS' } },
    );
    return { ok: true, data: { revoked: true } };
  } catch (e) {
    return internalError(e, 'revokeCanvasToken');
  }
}

const USER_TOKEN_TTL_DAYS = 90;

export async function generateUserToken(context, payload) {
  await trackLicensedUser(context);

  const scope = (context && context.userAccess && context.userAccess.hasAccess === false) ? 'view' : 'create';

  const config = await getInstallationConfig();

  let permitted;
  try {
    permitted = await computePermittedProjects(config.viewPermissionMode, null);
  } catch (e) {
    return internalError(e, 'generateUserToken');
  }
  if (!permitted.ok) return permitted;

  const permittedProjects = permitted.permittedProjects;

  // Scope the bookmarklet to a selection of canvases (D43). 'all' keeps the
  // link current as canvases are added; a list freezes it and must be
  // regenerated to include new canvases.
  let permittedCanvasKeys = 'all';
  if (payload && Array.isArray(payload.permittedCanvasKeys)) {
    const keys = payload.permittedCanvasKeys
      .map((key) => (typeof key === 'string' ? key.trim() : ''))
      .filter(Boolean)
      .slice(0, 200);
    if (keys.length === 0) {
      return errorResult('VALIDATION_ERROR', 'Choose at least one canvas, or allow all canvases.');
    }
    const unique = Array.from(new Set(keys));
    for (const key of unique) {
      if (!(await readCanvasRecord(key))) {
        return errorResult('NOT_FOUND', 'One of those canvases is not known.');
      }
    }
    permittedCanvasKeys = unique;
  }

  const userId = (context && (context.accountId || context.userId)) || '';
  const installationId = resolveInstallationId(context);
  const token = crypto.randomBytes(32).toString('hex');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + USER_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;

  const record = {
    userId: String(userId),
    installationId: String(installationId),
    scope,
    isAdmin: await isJiraAdmin(context),
    issuedAt,
    expiresAt,
    revoked: false,
    permittedProjectsJson: JSON.stringify(permittedProjects),
    permittedCanvasKeysJson: JSON.stringify(permittedCanvasKeys),
  };

  try {
    console.log('[JiraTack] Saving user token record:', {
      userId: record.userId,
      scope,
      permittedProjects,
      expiresAt,
    });
    await kvsSet(`userTokens:${token}`, record, { ttl: { value: USER_TOKEN_TTL_DAYS, unit: 'DAYS' } });
  } catch (e) {
    return internalError(e, 'generateUserToken');
  }

  const { apiUrl, sdkUrl } = await resolveWebtriggerUrls(config);

  return {
    ok: true,
    data: {
      token,
      apiUrl,
      sdkUrl,
      sdkVersion: SDK_VERSION,
    },
  };
}

/**
 * Flow 1 (D46): the extension has no link to paste, so a Jira tab mints a
 * one-time code that the extension trades for a user token. The resolver is the
 * only place that knows the real user, and the code carries nothing but the
 * identity resolved here — it is not a session and cannot read or write.
 */
export async function createExtensionLogin(context) {
  const accountId = (context && (context.accountId || context.userId)) || '';
  if (!accountId) {
    return errorResult('BAD_REQUEST', 'A signed-in Jira user is required to connect the extension.');
  }

  await trackLicensedUser(context);

  // The extension login path is seat-gated like the other token issuers: an
  // unlicensed user must not be able to mint a 90-day create token (H-2).
  if (context && context.userAccess && context.userAccess.hasAccess === false) {
    return errorResult('LICENSE_INACTIVE', 'JiraTack license is not active.');
  }

  // Stamp the code with the scope the exchange is allowed to mint.
  const scope = 'create';

  const config = await getInstallationConfig();

  let permitted;
  try {
    permitted = await computePermittedProjects(config.viewPermissionMode, null);
  } catch (e) {
    return internalError(e, 'createExtensionLogin');
  }
  if (!permitted.ok) return permitted;

  const code = crypto.randomBytes(32).toString('hex');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + LOGIN_CODE_TTL_SECONDS * 1000;

  try {
    // The KVS TTL is the code's lifetime, not a storage hint: a record that
    // outlives its `expiresAt` keeps a dead code addressable for eight extra
    // minutes and reports a different failure (TOKEN_EXPIRED instead of
    // TOKEN_INVALID). One constant, one lifetime (M-13).
    await kvsSet(`extensionLoginCodes:${code}`, {
      accountId: String(accountId),
      installationId: String(resolveInstallationId(context)),
      isAdmin: await isJiraAdmin(context),
      permittedProjectsJson: JSON.stringify(permitted.permittedProjects),
      scope,
      issuedAt,
      expiresAt,
    }, { ttl: { value: LOGIN_CODE_TTL_SECONDS, unit: 'SECONDS' } });
  } catch (e) {
    return internalError(e, 'createExtensionLogin');
  }

  const { apiUrl, sdkUrl } = await resolveWebtriggerUrls(config);

  return {
    ok: true,
    data: {
      code,
      apiUrl,
      sdkUrl,
      sdkVersion: SDK_VERSION,
      expiresAt,
    },
  };
}

export async function createCanvas(context, payload) {
  const denied = await requireAdmin(context, 'Only Jira admins can create canvases.');
  if (denied) return denied;

  try {
    const result = await createSeedTicket({
      requester: api.asUser(),
      reporterAccountId: context && context.accountId,
      canvasName: payload && payload.canvasName,
      targetUrl: payload && payload.targetUrl,
      projectKey: payload && payload.projectKey,
      issueTypeId: payload && payload.issueTypeId,
      prefillFields: payload && payload.prefillFields,
      folder: payload && payload.folder,
      // User identity: Jira enforces the admin's own access natively.
      enforceClaims: false,
    });
    if (result && result.ok && result.data && result.data.canvasKey) {
      // A create used to invalidate the summary, so the caller immediately paid
      // for a full Jira scan. Insert the new zero-count canvas instead.
      const record = await readCanvasRecord(result.data.canvasKey);
      if (record) {
        await patchCanvasSummary(context && context.accountId, (snapshot) => {
          if (!Array.isArray(snapshot.canvases)) return null;
          const entry = emptyCanvasSummary(record);
          return {
            ...snapshot,
            canvases: [entry, ...snapshot.canvases.filter((canvas) => canvas.canvasKey !== entry.canvasKey)],
            folders: Array.from(new Set([...(snapshot.folders || []), entry.folder].filter(Boolean))),
            ticketProjects: Array.from(new Set(
              [...(snapshot.ticketProjects || []), entry.seedProject].filter(Boolean),
            )).sort(),
          };
        });
      }
    }
    return result;
  } catch (e) {
    return internalError(e, 'createCanvas');
  }
}

export async function deleteCanvas(context, payload) {
  const isAdmin = await isJiraAdmin(context);
  if (!isAdmin) {
    return errorResult('INSUFFICIENT_SCOPE', 'Admin access is required.');
  }

  const canvasKey = payload && typeof payload.canvasKey === 'string' ? payload.canvasKey.trim() : '';
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');
  const record = await readCanvasRecord(canvasKey);
  if (!record) return errorResult('NOT_FOUND', 'That canvas is not known.');
  const displayName = record.name;

  const jql = `labels = "jiratack" ORDER BY created ASC`;
  const issues = [];
  let nextPageToken = null;
  let truncated = false;
  const MAX_SCANNED = 2000;

  try {
    while (issues.length < MAX_SCANNED) {
      const body = { jql, fields: ['status'], properties: [METADATA_PROPERTY_KEY], maxResults: 100 };
      if (nextPageToken) body.nextPageToken = nextPageToken;

      // As the app: an admin's personal visibility must not make another
      // project's tickets invisible to the empty-canvas proof (S3-02).
      const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        return errorResult('INTERNAL', `Canvas query failed with HTTP ${res.status}.`);
      }

      const data = await res.json();
      const batch = (data && data.issues) || [];
      issues.push(...batch);

      if (batch.length === 0) break;
      if (data && (data.isLast || !data.nextPageToken)) break;
      nextPageToken = data && data.nextPageToken;
      if (!nextPageToken) break;
      if (issues.length >= MAX_SCANNED) truncated = true;
    }
  } catch (e) {
    return internalError(e, 'deleteCanvas');
  }

  if (truncated) {
    return errorResult(
      'CANVAS_NOT_EMPTY',
      'Cannot delete: the ticket check was incomplete, so this canvas is not proven empty. Try again.',
      { truncated: true },
    );
  }

  const canvasIssues = issues.filter((issue) => {
    const metadata = metadataFromIssue(issue);
    return Boolean(metadata) && metadata.pin.canvasId === canvasKey;
  });

  const openIssues = canvasIssues.filter((issue) => {
    // The seed ticket goes with the canvas (deleted or marked below), so it
    // never blocks its own canvas's deletion. Anything else open still does.
    if (!isGeneratedCanvasKey(canvasKey) && issue.key === canvasKey) return false;
    const category = issue.fields && issue.fields.status && issue.fields.status.statusCategory
      ? issue.fields.status.statusCategory.key
      : '';
    return category !== 'done';
  });

  if (openIssues.length > 0) {
    return errorResult(
      'CANVAS_NOT_EMPTY',
      'Cannot delete: This canvas still has open tickets.',
      { openCount: openIssues.length, total: canvasIssues.length },
    );
  }

  try {
    await mutateInstallationConfig((draft) => {
      if (!draft.deletedCanvasKeys.includes(canvasKey)) draft.deletedCanvasKeys.push(canvasKey);
      return draft;
    });
    await kvsDelete(prefillConfigKey(canvasKey));
    await deleteCanvasRecord(canvasKey);
  } catch (e) {
    return internalError(e, 'deleteCanvas');
  }

  // The seed ticket goes with the canvas. Delete permission is commonly
  // withheld: then a marker label is left instead, and the response says so.
  let seedTicket = 'none';
  if (!isGeneratedCanvasKey(canvasKey)) {
    try {
      const removed = await deleteSeedTicket(canvasKey);
      if (removed.deleted) seedTicket = 'deleted';
      else if (removed.marked) seedTicket = 'marked';
      else {
        seedTicket = 'kept';
        if (!removed.ok) console.error('[JiraTack] Seed ticket not deleted:', removed.error && removed.error.code);
      }
    } catch (e) {
      console.error('[JiraTack] Seed ticket deletion failed:', e && e.message ? e.message : e);
      seedTicket = 'kept';
    }
  }

  await patchCanvasSummary(context && context.accountId, (snapshot) => {
    if (!Array.isArray(snapshot.canvases)) return null;
    return {
      ...snapshot,
      canvases: snapshot.canvases.filter((canvas) => canvas.canvasKey !== canvasKey),
    };
  });
  return {
    ok: true,
    data: { canvasKey, canvasName: displayName, deleted: true, ticketCount: canvasIssues.length, seedTicket },
  };
}


export async function archiveCanvas(context, payload) {
  const isAdmin = await isJiraAdmin(context);
  if (!isAdmin) {
    return errorResult('INSUFFICIENT_SCOPE', 'Admin access is required.');
  }

  const canvasKey = payload && typeof payload.canvasKey === 'string' ? payload.canvasKey.trim() : '';
  if (!canvasKey) return errorResult('BAD_REQUEST', 'canvasKey is required.');
  const record = await readCanvasRecord(canvasKey);
  if (!record) return errorResult('NOT_FOUND', 'That canvas is not known.');
  const canvasName = record.name;

  let archived;
  try {
    archived = await updateCanvasRecordResult(canvasKey, (current) => ({ ...current, archived: true }));
  } catch (e) {
    return internalError(e, 'archiveCanvas');
  }
  if (archived.status === 'busy') {
    return errorResult('RATE_LIMITED', 'Another change to this canvas is in progress. Try again.');
  }
  if (archived.status !== 'written') {
    return errorResult('NOT_FOUND', 'That canvas is not known.');
  }

  // The seed ticket carries a marker so the archive is visible in Jira too.
  // Best-effort: the record is the source of truth.
  if (!isGeneratedCanvasKey(canvasKey)) {
    try {
      await setSeedTicketArchived(canvasKey, true);
    } catch (e) {
      console.error('[JiraTack] Seed ticket archive marker failed:', e && e.message ? e.message : e);
    }
  }

  await patchCanvasSummary(context && context.accountId, (snapshot) => {
    if (!Array.isArray(snapshot.canvases)) return null;
    return {
      ...snapshot,
      canvases: snapshot.canvases.map((canvas) => (
        canvas.canvasKey === canvasKey ? { ...canvas, archived: true } : canvas
      )),
    };
  });
  return { ok: true, data: { canvasKey, canvasName, archived: true } };
}

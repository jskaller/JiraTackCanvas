import crypto from 'node:crypto';
import { route } from '@forge/api';
import { getInstallationConfig } from './config.js';
import { ensureMasterTicket, markIssueDone, pickTaskIssueType } from './canvasTickets.js';
import { errorResult } from './errors.js';
import { MAX_CANVAS_NAME } from './canvasNames.js';
import { MAX_URL_CHARS } from '../shared/urlNormalize.js';
import { canonicalUrl } from '../shared/urlNormalize.js';
import { buildIssueDescription } from './issueDescription.js';
import { writeMetadata } from './metadata.js';
import { kvsSet, kvsDelete } from './kvs.js';
import { normalizePrefillFields, prefillConfigKey } from './fieldPrefill.js';
import { ensureCanvasRecord, findCanvasKeyByLabel, normaliseCanvasName } from './canvasRegistry.js';
import { withLock } from './kvsLock.js';
import { addCanvasFolder, normaliseFolderName } from './canvasFolders.js';
import { resolveCanvasTarget } from './targetUrl.js';

/**
 * The config project's canvas-ticket home as the default seed project.
 *
 * Explicit projectKey always wins (handled by the caller). Otherwise the
 * installation's canvasTicketProject applies — but only where it cannot
 * escalate: in app-identity contexts the caller's claim scope must include
 * it; in user-identity contexts (`enforceClaims: false`) Jira enforces the
 * user's own access natively, so no check is needed here.
 */
export function defaultSeedProject(config, permittedProjects, options = {}) {
  const raw = config && typeof config.canvasTicketProject === 'string' ? config.canvasTicketProject.trim() : '';
  if (!raw) return null;
  const key = raw.toUpperCase();
  if (options.enforceClaims === false) return key;
  if (permittedProjects === '*') return key;
  if (Array.isArray(permittedProjects) && permittedProjects.includes(key)) return key;
  return null;
}

function chooseProject(config, permittedProjects, projectKey, options = {}) {
  if (projectKey) return projectKey;

  const def = defaultSeedProject(config, permittedProjects, options);
  if (def) return def;

  const projects = config.projects || {};
  const configured = Object.keys(projects).filter((key) => !projects[key] || projects[key].enabled !== false);
  const permitted = permittedProjects === '*' ? null : permittedProjects;

  const allowed = configured.filter((key) => !permitted || !Array.isArray(permitted) || permitted.includes(key));
  if (allowed.length > 0) return allowed[0];

  if (Array.isArray(permitted) && permitted.length > 0) return permitted[0];
  return null;
}

async function resolveIssueType(requester, projectKey, config, issueTypeId) {
  if (issueTypeId) return issueTypeId;

  const projectConfig = config.projects && config.projects[projectKey];
  if (projectConfig && projectConfig.defaultIssueTypeId) return projectConfig.defaultIssueTypeId;

  const res = await requester.requestJira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
  if (!res.ok) return null;

  const data = await res.json();
  const list = (data && data.issueTypes) || (data && data.values) || [];
  const type = pickTaskIssueType(list);
  return type ? String(type.id) : null;
}

export async function createSeedTicket(options) {
  const {
    requester,
    reporterAccountId,
    canvasName,
    targetUrl,
    projectKey,
    issueTypeId,
    permittedProjects,
    prefillFields,
    folder,
    // False in user-identity contexts (admin UI), where Jira enforces the
    // user's own access natively. True by default (webtrigger asApp).
    enforceClaims = true,
  } = options;

  if (typeof canvasName !== 'string' || canvasName.trim().length === 0) {
    return errorResult('BAD_REQUEST', 'canvasName is required.');
  }
  // The name is written into the seed description and the record; the summary
  // ceiling is the established bound for a label (M-3).
  if (canvasName.trim().length > MAX_CANVAS_NAME) {
    return errorResult('VALIDATION_ERROR', `canvasName must be ${MAX_CANVAS_NAME} characters or fewer.`);
  }

  const prefill = normalizePrefillFields(prefillFields);
  if (!prefill.ok) {
    return errorResult('BAD_REQUEST', prefill.message);
  }

  let folderName = normaliseFolderName(folder) || null;

  const config = await getInstallationConfig();

  const resolvedProject = chooseProject(config, permittedProjects, projectKey, { enforceClaims });
  if (!resolvedProject) {
    return errorResult('BAD_REQUEST', 'No project is available to create the canvas in.');
  }

  // Two canvases with one name are one canvas with two seeds: the second is
  // unreachable from the launcher and inflates the first one's ticket count.
  // Refuse before a ticket is created, so a failed attempt leaves nothing.
  try {
    const existingKey = await findCanvasKeyByLabel(canvasName.trim());
    if (existingKey) {
      return errorResult('NAME_TAKEN', 'A canvas with that name already exists. Open it instead of creating another.');
    }
  } catch (e) {
    // The name check is a guard; a failed read must not block creation.
  }

  const target = resolveCanvasTarget({ canvasName, targetUrl });
  if (!target.ok) {
    return errorResult('VALIDATION_ERROR', target.message);
  }
  const url = target.url;
  // The property refuses a longer URL when the metadata is written, which would
  // be after the seed ticket and the registry record exist. Refuse first,
  // before anything is written (not even a lock).
  if (url.length > MAX_URL_CHARS) {
    return errorResult('VALIDATION_ERROR', `targetUrl must be ${MAX_URL_CHARS} characters or fewer.`);
  }

  // Creation holds the same label lock rename uses (D106): the pre-check above
  // is a fast path, and the lock closes the window between the check and the
  // record write — otherwise two concurrent creates, or a create racing a
  // rename, can still leave two live records with one label (RA-10). It is
  // released as soon as the record exists: the metadata write, the index
  // ticket and the prefill write run after it (W5), so the lease covers only
  // check → seed create → record.
  const labelKey = crypto.createHash('sha1').update(normaliseCanvasName(canvasName.trim())).digest('hex');
  const labelOutcome = await withLock(`canvasName:${labelKey}`, async () => {
    const stillFree = await findCanvasKeyByLabel(canvasName.trim()).catch(() => null);
    if (stillFree) {
      return errorResult('NAME_TAKEN', 'A canvas with that name already exists. Open it instead of creating another.');
    }

    const resolvedIssueType = await resolveIssueType(requester, resolvedProject, config, issueTypeId);
    if (!resolvedIssueType) {
      return errorResult('BAD_REQUEST', 'No issue type is available for the project.');
    }

    const fields = {
      summary: 'Canvas created',
      description: buildIssueDescription({
        bodyText: `JiraTack canvas created: ${canvasName.trim()}`,
      }),
      issuetype: { id: resolvedIssueType },
      project: { key: resolvedProject },
      labels: ['jiratack'],
    };

    if (reporterAccountId) {
      fields.reporter = { accountId: reporterAccountId };
    }

    const res = await requester.requestJira(
      route`/rest/api/3/issue?overrideScreenSecurity=true&overrideEditableFlag=true`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields }),
      },
    );

    if (!res.ok) {
      let detail = '';
      try {
        detail = await res.text();
      } catch (e) {
        detail = '';
      }
      if (res.status === 400 || res.status === 422) {
        return errorResult('VALIDATION_ERROR', 'Jira rejected the canvas seed ticket.', { raw: detail.slice(0, 800) });
      }
      return errorResult(
        'INTERNAL',
        `Jira canvas seed creation failed with HTTP ${res.status}.`,
        { raw: detail.slice(0, 800) },
      );
    }

    const created = await res.json();
    if (!created || !created.key) {
      return errorResult('INTERNAL', 'Canvas seed ticket creation returned no result.');
    }

    // Bookkeeping tickets stay off boards: attempt Done, keep the ticket either way.
    await markIssueDone(requester, created.key, 'seed ticket');

    // A folder typed during creation becomes a real folder in the rail, not
    // just a label on this one record. Register first so the record uses the
    // registry's spelling (folders de-duplicate case-insensitively); a failure
    // still leaves the label on the canvas.
    if (folderName) {
      try {
        const added = await addCanvasFolder(folderName, { by: reporterAccountId || null });
        const canonical = Array.isArray(added && added.folders)
          ? added.folders.find((name) => name.toLowerCase() === folderName.toLowerCase())
          : null;
        if (canonical) folderName = canonical;
      } catch (e) {
        console.error('[JiraTack] Canvas folder registration failed:', e && e.message ? e.message : e);
      }
    }

    // The canvas key is the seed ticket's key (D42): stable, unique, and already
    // visible in Jira. The display name can then change without orphaning pins.
    let registry;
    try {
      registry = await ensureCanvasRecord({
        name: canvasName.trim(),
        seedKey: created.key,
        createdBy: reporterAccountId || null,
        folder: folderName,
        targetUrl: url || null,
      });
    } catch (e) {
      console.error('[JiraTack] Canvas record write failed:', e && e.message ? e.message : e);
      return errorResult('INTERNAL', 'Canvas seed ticket was created but its record could not be stored.');
    }
    const canvasKey = registry && registry.record ? registry.record.key : created.key;
    return { ok: true, created, canvasKey, folderName };
  }, { ttlSeconds: 30 });
  if (!labelOutcome.locked) {
    return errorResult('RATE_LIMITED', 'Another canvas with that name is being created. Try again.');
  }
  const lockedResult = labelOutcome.value;
  if (!lockedResult || lockedResult.ok !== true) return lockedResult;
  const { created, canvasKey } = lockedResult;
  folderName = lockedResult.folderName;

  // The seed's metadata is written *after* the key exists, so it carries
  // `canvasId` like every other ticket. Writing it first meant the one ticket
  // that establishes a canvas was identified by its name alone: two seeds with
  // one name resolved to one canvas and inflated its ticket count. The label
  // stays for humans; the key is the identity.
  const metadataResult = await writeMetadata(created.key, {
    pin: {
      canvas: canvasName.trim(),
      canvasId: canvasKey,
      url,
      position: '0,0',
      selector: null,
    },
    version: 1,
  });
  if (!metadataResult.ok) {
    return errorResult('INTERNAL', 'Canvas seed ticket was created but its metadata could not be stored.');
  }

  // The config project's index ticket, ensured lazily on first canvas
  // creation. Best-effort: the canvas already exists, and the next canvas
  // creation repairs a miss. Uses app identity — never the requester.
  if (config.canvasTicketProject) {
    try {
      const master = await ensureMasterTicket(config.canvasTicketProject);
      if (!master.ok) {
        console.error('[JiraTack] Canvas index ensure failed:', master.error);
      } else {
        console.log('[JiraTack] Canvas index ensured:', master.data.key, 'created=' + master.data.created);
      }
    } catch (e) {
      console.error('[JiraTack] Canvas index ticket ensure failed:', e && e.message ? e.message : e);
    }
  }

  // Canvas field pre-fills (D41) live next to the ticket, not on it: the web
  // trigger reads them by canvas key for every pin it creates, and a Jira
  // search per pin would be wasteful. Always write (or clear) the config so a
  // recreated canvas never inherits a previous canvas's fields.
  try {
    if (prefill.fields.length > 0) {
      await kvsSet(prefillConfigKey(canvasKey), {
        version: 2,
        prefillFields: prefill.fields,
      });
    } else {
      await kvsDelete(prefillConfigKey(canvasKey));
    }
  } catch (e) {
    return errorResult('INTERNAL', 'Canvas was created but its field pre-fills could not be stored.');
  }

  return {
    ok: true,
    data: {
      canvasName: canvasName.trim(),
      canvasKey,
      folder: folderName,
      targetUrl: url,
      key: created.key,
      id: created.id,
      projectKey: resolvedProject,
    },
  };
}

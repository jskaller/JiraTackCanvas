import Resolver from '@forge/resolver';
import { getInstallationConfig, mutateInstallationConfig } from '../lib/config.js';
import { prepareCanvasTicketProject } from '../lib/canvasProject.js';
import { errorResult, internalError } from '../lib/errors.js';
import { requireAdmin } from '../lib/access.js';
import { normalizeQaAllowedUsers } from '../lib/qaAccess.js';
import { generateCanvasToken, generateGuestToken, generateUserToken, createExtensionLogin, setCanvasStyleGuide, listCanvasTokens, revokeCanvasToken, createCanvas, deleteCanvas, archiveCanvas, listTextFields, getCanvasConfig, setCanvasConfig, renameCanvas, listAvailableTextFields, assignCanvasFolder, createCanvasFolder, deleteCanvasFolder, clearCanvasPreview, getCanvasQaTerms, setCanvasQaTermsEnabled, addCanvasQaTerm, removeCanvasQaTerm, importCanvasQaTerms, setCanvasQaPacks, setCanvasQaLanguage, getQaSettings, setQaInstalledLanguages, uploadQaGlossary, deleteQaGlossary, listQaStyleGuides, createQaStyleGuide, updateQaStyleGuide, deleteQaStyleGuide, searchQaUsers } from './actions/admin.js';
import { getProjectConfig, setProjectConfig, getProjectStatuses } from './actions/config.js';
import { listGuestInvites, setGuestInviteActive, revokeGuestInvite, revokeGuestInvites, regenerateGuestInvite } from './actions/invites.js';
import { dashboardAggregate, canvasTickets } from './actions/dashboard.js';
import { epicPanelData } from './actions/epic.js';
import { issuePanelData } from './actions/issue.js';

const resolver = new Resolver();

resolver.define('generateCanvasToken', async (req) => {
  try {
    return await generateCanvasToken(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'generateCanvasToken');
  }
});

resolver.define('generateGuestToken', async (req) => {
  try {
    return await generateGuestToken(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'generateGuestToken');
  }
});

resolver.define('generateUserToken', async (req) => {
  try {
    return await generateUserToken(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'generateUserToken');
  }
});

// Flow 1 (D46): mint the one-time code the extension trades for a credential.
resolver.define('createExtensionLogin', async (req) => {
  try {
    return await createExtensionLogin(req.context);
  } catch (e) {
    return internalError(e, 'createExtensionLogin');
  }
});

resolver.define('createCanvas', async (req) => {
  try {
    return await createCanvas(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'createCanvas');
  }
});

resolver.define('deleteCanvas', async (req) => {
  try {
    return await deleteCanvas(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'deleteCanvas');
  }
});

resolver.define('archiveCanvas', async (req) => {
  try {
    return await archiveCanvas(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'archiveCanvas');
  }
});

resolver.define('searchQaUsers', async (req) => {
  try {
    return await searchQaUsers(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'searchQaUsers');
  }
});

resolver.define('getInstallationConfig', async (req) => {
  try {
    const denied = await requireAdmin(req.context);
    if (denied) return denied;
    const config = await getInstallationConfig();
    return { ok: true, data: config };
  } catch (e) {
    return internalError(e, 'getInstallationConfig');
  }
});

resolver.define('setInstallationConfig', async (req) => {
  try {
    const denied = await requireAdmin(req.context);
    if (denied) return denied;
    const payload = req.payload || {};
    // Setup is complete only when the master exists and is branded. Validate
    // and ensure it before anything is written, so first-time admins get the
    // real Jira failure here instead of on a later canvas creation.
    if (payload.canvasTicketProject !== undefined) {
      const prepared = await prepareCanvasTicketProject(payload.canvasTicketProject);
      if (!prepared.ok) return errorResult(prepared.code, prepared.message, prepared.details);
      payload.canvasTicketProject = prepared.key;
    }
    const updated = await mutateInstallationConfig((draft) => {
      Object.assign(draft, payload);
      if (payload.projects) {
        draft.projects = { ...(draft.projects || {}), ...payload.projects };
      }
      if (payload.chromeStoreUrl !== undefined || payload.firefoxXpiUrl !== undefined) {
        const cleanUrl = (value) => {
          if (typeof value !== 'string') return '';
          const trimmed = value.trim();
          return /^https:\/\/[^\s]+$/i.test(trimmed) ? trimmed.slice(0, 500) : '';
        };
        if (payload.chromeStoreUrl !== undefined) draft.chromeStoreUrl = cleanUrl(payload.chromeStoreUrl);
        if (payload.firefoxXpiUrl !== undefined) draft.firefoxXpiUrl = cleanUrl(payload.firefoxXpiUrl);
      }
      if (payload.textFields !== undefined) {
        // The installation-level catalogue a canvas may pre-fill (D41/D42).
        const seen = new Set();
        draft.textFields = (Array.isArray(payload.textFields) ? payload.textFields : [])
          .map((field) => ({
            id: field && typeof field.id === 'string' ? field.id.trim() : '',
            name: field && typeof field.name === 'string' ? field.name.trim().slice(0, 120) : '',
          }))
          .filter((field) => field.id && field.name && !seen.has(field.id) && seen.add(field.id));
      }
      if (payload.qaAllowedUsers !== undefined) {
        draft.qaAllowedUsers = normalizeQaAllowedUsers(payload.qaAllowedUsers);
      }
      return draft;
    });
    return { ok: true, data: updated };
  } catch (e) {
    return internalError(e, 'setInstallationConfig');
  }
});

resolver.define('getProjectConfig', async (req) => {
  try {
    return await getProjectConfig(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'getProjectConfig');
  }
});

resolver.define('setProjectConfig', async (req) => {
  try {
    return await setProjectConfig(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'setProjectConfig');
  }
});

resolver.define('getProjectStatuses', async (req) => {
  try {
    return await getProjectStatuses(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'getProjectStatuses');
  }
});

resolver.define('listTextFields', async (req) => {
  try {
    return await listTextFields(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'listTextFields');
  }
});

resolver.define('getCanvasConfig', async (req) => {
  try {
    return await getCanvasConfig(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'getCanvasConfig');
  }
});

resolver.define('getQaSettings', async (req) => {
  try {
    return await getQaSettings(req.context);
  } catch (e) {
    return internalError(e, 'getQaSettings');
  }
});

resolver.define('setQaInstalledLanguages', async (req) => {
  try {
    return await setQaInstalledLanguages(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'setQaInstalledLanguages');
  }
});

resolver.define('getCanvasQaTerms', async (req) => {
  try {
    return await getCanvasQaTerms(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'getCanvasQaTerms');
  }
});

resolver.define('setCanvasQaTermsEnabled', async (req) => {
  try {
    return await setCanvasQaTermsEnabled(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'setCanvasQaTermsEnabled');
  }
});

resolver.define('setCanvasQaLanguage', async (req) => {
  try {
    return await setCanvasQaLanguage(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'setCanvasQaLanguage');
  }
});

resolver.define('uploadQaGlossary', async (req) => {
  try {
    return await uploadQaGlossary(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'uploadQaGlossary');
  }
});

resolver.define('deleteQaGlossary', async (req) => {
  try {
    return await deleteQaGlossary(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'deleteQaGlossary');
  }
});

resolver.define('setCanvasQaPacks', async (req) => {
  try {
    return await setCanvasQaPacks(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'setCanvasQaPacks');
  }
});

resolver.define('addCanvasQaTerm', async (req) => {
  try {
    return await addCanvasQaTerm(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'addCanvasQaTerm');
  }
});

resolver.define('removeCanvasQaTerm', async (req) => {
  try {
    return await removeCanvasQaTerm(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'removeCanvasQaTerm');
  }
});

resolver.define('importCanvasQaTerms', async (req) => {
  try {
    return await importCanvasQaTerms(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'importCanvasQaTerms');
  }
});

resolver.define('setCanvasConfig', async (req) => {
  try {
    return await setCanvasConfig(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'setCanvasConfig');
  }
});

resolver.define('renameCanvas', async (req) => {
  try {
    return await renameCanvas(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'renameCanvas');
  }
});

resolver.define('listAvailableTextFields', async (req) => {
  try {
    return await listAvailableTextFields(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'listAvailableTextFields');
  }
});

resolver.define('clearCanvasPreview', async (req) => {
  try {
    return await clearCanvasPreview(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'clearCanvasPreview');
  }
});

resolver.define('assignCanvasFolder', async (req) => {
  try {
    return await assignCanvasFolder(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'assignCanvasFolder');
  }
});

// D90: folders are a registry, so they can be created empty and deleted.
resolver.define('createCanvasFolder', async (req) => {
  try {
    return await createCanvasFolder(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'createCanvasFolder');
  }
});

resolver.define('deleteCanvasFolder', async (req) => {
  try {
    return await deleteCanvasFolder(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'deleteCanvasFolder');
  }
});

// D91: one shared style guide attached per canvas.
resolver.define('setCanvasStyleGuide', async (req) => {
  try {
    return await setCanvasStyleGuide(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'setCanvasStyleGuide');
  }
});

resolver.define('listQaStyleGuides', async (req) => {
  try {
    return await listQaStyleGuides(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'listQaStyleGuides');
  }
});

resolver.define('createQaStyleGuide', async (req) => {
  try {
    return await createQaStyleGuide(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'createQaStyleGuide');
  }
});

resolver.define('updateQaStyleGuide', async (req) => {
  try {
    return await updateQaStyleGuide(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'updateQaStyleGuide');
  }
});

resolver.define('deleteQaStyleGuide', async (req) => {
  try {
    return await deleteQaStyleGuide(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'deleteQaStyleGuide');
  }
});

resolver.define('canvasTickets', async (req) => {
  try {
    return await canvasTickets(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'canvasTickets');
  }
});

resolver.define('dashboardAggregate', async (req) => {
  try {
    return await dashboardAggregate(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'dashboardAggregate');
  }
});

resolver.define('listCanvasTokens', async (req) => {
  try {
    return await listCanvasTokens(req.context);
  } catch (e) {
    return internalError(e, 'listCanvasTokens');
  }
});

resolver.define('revokeCanvasToken', async (req) => {
  try {
    return await revokeCanvasToken(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'revokeCanvasToken');
  }
});

resolver.define('epicPanelData', async (req) => {
  try {
    return await epicPanelData(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'epicPanelData');
  }
});

resolver.define('issuePanelData', async (req) => {
  try {
    return await issuePanelData(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'issuePanelData');
  }
});


resolver.define('listGuestInvites', async (req) => {
  try {
    return await listGuestInvites(req.context);
  } catch (e) {
    return internalError(e, 'listGuestInvites');
  }
});

resolver.define('setGuestInviteActive', async (req) => {
  try {
    return await setGuestInviteActive(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'setGuestInviteActive');
  }
});

resolver.define('revokeGuestInvite', async (req) => {
  try {
    return await revokeGuestInvite(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'revokeGuestInvite');
  }
});

// Person-level revoke (D47): every invitation for this reviewer's binding.
resolver.define('revokeGuestInvites', async (req) => {
  try {
    return await revokeGuestInvites(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'revokeGuestInvites');
  }
});

resolver.define('regenerateGuestInvite', async (req) => {
  try {
    return await regenerateGuestInvite(req.context, req.payload);
  } catch (e) {
    return internalError(e, 'regenerateGuestInvite');
  }
});




export const handler = resolver.getDefinitions();

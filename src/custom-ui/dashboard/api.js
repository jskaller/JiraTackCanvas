import { invoke } from '@forge/bridge';
import { buildBookmarklet } from '../../shared/bookmarklet.js';

export { buildBookmarklet };

export function aggregate() {
  return invoke('dashboardAggregate');
}

export function generateUserToken(permittedCanvases) {
  return invoke('generateUserToken', permittedCanvases ? { permittedCanvases } : {});
}

// Flow 1 (D46): mint the one-time code the extension trades for a credential.
export function createExtensionLogin() {
  return invoke('createExtensionLogin');
}

export function generateGuestToken({ permittedCanvases, guestName, guestEmail }) {
  return invoke('generateGuestToken', { permittedCanvases, guestName, guestEmail });
}

export function createCanvas(canvasName, targetUrl, prefillFields, projectKey) {
  return invoke('createCanvas', {
    canvasName,
    targetUrl,
    prefillFields: prefillFields || [],
    ...(projectKey ? { projectKey } : {}),
  });
}

export function deleteCanvas(canvas) {
  return invoke('deleteCanvas', {
    canvasKey: canvas && canvas.canvasKey,
    canvasName: canvas && canvas.canvasName,
  });
}

export function archiveCanvas(canvas) {
  return invoke('archiveCanvas', {
    canvasKey: canvas && canvas.canvasKey,
    canvasName: canvas && canvas.canvasName,
  });
}

export function renameCanvas(canvasKey, canvasName) {
  return invoke('renameCanvas', { canvasKey, canvasName });
}

export function getCanvasConfig(canvasKey) {
  return invoke('getCanvasConfig', { canvasKey });
}

export function setCanvasConfig(canvasKey, prefillFields) {
  return invoke('setCanvasConfig', { canvasKey, prefillFields: prefillFields || [] });
}

export function assignCanvasFolder(canvasKey, folder) {
  return invoke('assignCanvasFolder', { canvasKey, folder });
}

export function createCanvasFolder(name) {
  return invoke('createCanvasFolder', { name });
}

export function deleteCanvasFolder(name) {
  return invoke('deleteCanvasFolder', { name });
}

// D51: the QA pack's per-canvas style guide.
export function setCanvasStyleGuide(canvasKey, styleGuideId) {
  return invoke('setCanvasStyleGuide', { canvasKey, styleGuideId: styleGuideId || null });
}

export function listQaStyleGuides() {
  return invoke('listQaStyleGuides');
}

export function createQaStyleGuide(name, colours, fonts) {
  return invoke('createQaStyleGuide', { name, colours, fonts });
}

export function updateQaStyleGuide(id, fields) {
  return invoke('updateQaStyleGuide', { id, ...fields });
}

export function deleteQaStyleGuide(id) {
  return invoke('deleteQaStyleGuide', { id });
}

export function canvasTickets(canvasKey, max) {
  return invoke('canvasTickets', { canvasKey, max });
}

export function getQaSettings() {
  return invoke('getQaSettings');
}

export function addQaTerm(word, definition) {
  return invoke('addCanvasQaTerm', { word, definition: definition || '' });
}

export function removeQaTerm(word) {
  return invoke('removeCanvasQaTerm', { word });
}

export function importQaTerms(csv, dryRun) {
  return invoke('importCanvasQaTerms', { csv, dryRun: Boolean(dryRun) });
}

export function getCanvasQaTerms(canvasKey) {
  return invoke('getCanvasQaTerms', { canvasKey });
}

export function setCanvasQaTermsEnabled(canvasKey, enabled) {
  return invoke('setCanvasQaTermsEnabled', { canvasKey, enabled });
}

export function setCanvasQaLanguage(canvasKey, language) {
  return invoke('setCanvasQaLanguage', { canvasKey, language });
}

export function uploadQaGlossary(name, csv) {
  return invoke('uploadQaGlossary', { name, csv });
}

export function deleteQaGlossary(id) {
  return invoke('deleteQaGlossary', { id });
}

export function setCanvasQaPacks(canvasKey, packs) {
  return invoke('setCanvasQaPacks', { canvasKey, packs: packs || [] });
}

export function addCanvasQaTerm(canvasKey, word, definition) {
  return invoke('addCanvasQaTerm', { canvasKey, word, definition: definition || '' });
}

export function removeCanvasQaTerm(canvasKey, word) {
  return invoke('removeCanvasQaTerm', { canvasKey, word });
}

export function importCanvasQaTerms(canvasKey, csv, dryRun) {
  return invoke('importCanvasQaTerms', { canvasKey, csv, dryRun: Boolean(dryRun) });
}

export function clearCanvasPreview(canvasKey) {
  return invoke('clearCanvasPreview', { canvasKey });
}

export function listAvailableTextFields() {
  return invoke('listAvailableTextFields');
}

export function formatDate(value) {
  if (!value) return '—';
  const date = new Date(typeof value === 'number' ? value : String(value));
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

export function buildJqlUrl(jiraBaseUrl, canvasName) {
  if (!jiraBaseUrl || !canvasName) return null;
  const escaped = String(canvasName).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  // `jiratackCanvas` is the search alias for com.jiratack.metadata.pin.canvas,
  // registered via the jira:entityProperty module.
  const jql = `jiratackCanvas = "${escaped}"`;
  return `${String(jiraBaseUrl).replace(/\/$/, '')}/issues/?jql=${encodeURIComponent(jql)}`;
}

export function buildBrowseUrl(jiraBaseUrl, issueKey) {
  if (!jiraBaseUrl || !issueKey) return null;
  return `${String(jiraBaseUrl).replace(/\/$/, '')}/browse/${encodeURIComponent(issueKey)}`;
}

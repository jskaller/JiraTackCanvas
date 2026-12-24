import { parseBookmarkletConfig, describeConfig } from './extensionConfig.js';

const input = document.getElementById('input');
const status = document.getElementById('status');
const KEY = 'jiratackConfig';
const PENDING_KEY = 'jiratackPendingConfig';
const QA_KEY = 'jiratackQaTools';
const qa = document.getElementById('qa');

chrome.storage.local.get([QA_KEY], (result) => {
  if (qa) qa.checked = !(result && result[QA_KEY] === false);
});

if (qa) {
  qa.addEventListener('change', () => {
    chrome.storage.local.set({ [QA_KEY]: qa.checked === true });
  });
}

function pendingDescription(pending) {
  const site = pending && typeof pending.jiraBaseUrl === 'string'
    ? pending.jiraBaseUrl.replace(/\/+$/, '')
    : '';
  const api = pending && typeof pending.apiUrl === 'string' ? pending.apiUrl : '';
  if (site && api) return `${site} (${api})`;
  return site || api || 'another JiraTack installation';
}

function configStatus(config) {
  if (!config || !config.token) return 'Not configured.';
  const site = typeof config.jiraBaseUrl === 'string'
    ? config.jiraBaseUrl.replace(/\/+$/, '')
    : '';
  if (!site) return describeConfig(config);
  const canvas = config.canvasId === 'universal' ? 'launcher' : (config.canvasName || 'canvas');
  return `Connected to JiraTack on ${site} (${canvas}).`;
}

function render(config, pending) {
  status.textContent = configStatus(config);
  const banner = document.getElementById('pending');
  if (!banner) return;
  if (!pending) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  const title = document.getElementById('pending-title');
  const copy = document.getElementById('pending-copy');
  const replace = document.getElementById('replace');
  const keep = document.getElementById('keep');
  const detail = pendingDescription(pending);
  if (config) {
    if (title) title.textContent = 'Another JiraTack installation is asking to connect.';
    if (copy) {
      copy.textContent = `This page belongs to ${detail}, which is different from the installation this extension is connected to. Replace the connection?`;
    }
    if (replace) replace.textContent = 'Replace connection';
    if (keep) keep.textContent = 'Keep current';
  } else {
    if (title) title.textContent = 'Confirm the JiraTack connection.';
    if (copy) copy.textContent = `This browser would connect to ${detail}. Connect it?`;
    if (replace) replace.textContent = 'Connect this browser';
    if (keep) keep.textContent = 'Cancel';
  }
}

function refresh() {
  chrome.storage.local.get([KEY, PENDING_KEY], (result) => {
    render(result && result[KEY], result && result[PENDING_KEY]);
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[KEY] || changes[PENDING_KEY]) refresh();
});

refresh();

document.getElementById('replace').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'jiratack-replace-config' }, (response) => {
    void chrome.runtime.lastError;
    if (!response || response.ok !== true) {
      status.textContent = (response && response.reason) || 'That connection could not be confirmed.';
      return;
    }
    refresh();
  });
});

document.getElementById('keep').addEventListener('click', () => {
  chrome.storage.local.remove([PENDING_KEY], () => refresh());
});

document.getElementById('save').addEventListener('click', () => {
  const config = parseBookmarkletConfig(input.value);
  if (!config) {
    status.textContent = 'That is not a JiraTack canvas link. Copy the whole javascript: link.';
    return;
  }
  // Validated by the background against the real API, which also supplies the
  // trusted Jira base URL (RB-1/RB-2).
  chrome.runtime.sendMessage({ type: 'jiratack-connect-config', config }, (response) => {
    void chrome.runtime.lastError;
    if (!response || response.ok !== true) {
      status.textContent = (response && response.reason)
        || 'That token could not be verified. Check the link and try again.';
      return;
    }
    input.value = '';
    refresh();
  });
});

document.getElementById('clear').addEventListener('click', () => {
  chrome.storage.local.remove([KEY], () => refresh());
});

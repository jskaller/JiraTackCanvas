import { parseBookmarkletConfig, describeConfig } from './extensionConfig.js';

const input = document.getElementById('input');
const status = document.getElementById('status');
const KEY = 'jiratackConfig';
const QA_KEY = 'jiratackQaTools';
const qa = document.getElementById('qa');

chrome.storage.local.get([QA_KEY], (result) => {
  if (qa) qa.checked = Boolean(result && result[QA_KEY] === true);
});

if (qa) {
  qa.addEventListener('change', () => {
    chrome.storage.local.set({ [QA_KEY]: qa.checked === true });
  });
}

function render(config) {
  status.textContent = describeConfig(config);
}

chrome.storage.local.get([KEY, 'jiratackPendingConfig'], (result) => {
  render(result && result[KEY]);
  const pending = result && result.jiratackPendingConfig;
  if (pending) {
    const banner = document.getElementById('pending');
    const detail = document.getElementById('pending-detail');
    if (banner && detail) {
      banner.hidden = false;
      detail.textContent = pending.apiUrl || 'a different JiraTack installation';
    }
  }
});

document.getElementById('replace').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'jiratack-replace-config' }, () => {
    void chrome.runtime.lastError;
    chrome.storage.local.get([KEY], (result) => {
      render(result && result[KEY]);
      const banner = document.getElementById('pending');
      if (banner) banner.hidden = true;
    });
  });
});

document.getElementById('keep').addEventListener('click', () => {
  chrome.storage.local.remove(['jiratackPendingConfig'], () => {
    const banner = document.getElementById('pending');
    if (banner) banner.hidden = true;
  });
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
    chrome.storage.local.get([KEY], (result) => render(result && result[KEY]));
  });
});

document.getElementById('clear').addEventListener('click', () => {
  chrome.storage.local.remove([KEY], () => render(null));
});

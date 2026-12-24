/**
 * Parses the configuration an extension needs out of a bookmarklet URL.
 *
 * The installer and the dashboard already produce a `javascript:` URL carrying
 * `{ token, apiUrl, sdkUrl, canvasId, canvasName, sdkVersion }`. Rather than
 * invent a second enrolment flow for the extension, the options page accepts
 * that URL and extracts the same object. One config shape, one place it comes
 * from (CONTRACTS §5.1).
 */
const ALLOWED = ['token', 'apiUrl', 'sdkUrl', 'canvasId', 'canvasName', 'sdkVersion'];

/**
 * Return the raw JSON object text after `var c=`, ending at its matching `}`.
 * Brace depth is tracked with string/escape awareness: a canvas name may
 * legitimately contain `};if(window.` and a non-greedy regex would stop inside
 * the JSON string (S9-03).
 */
function embeddedConfigJson(raw) {
  const marker = raw.indexOf('var c=');
  if (marker === -1) return raw;
  const start = raw.indexOf('{', marker + 6);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return raw.slice(start, index + 1);
    }
  }
  return null;
}

export function parseBookmarkletConfig(text) {
  const raw = String(text || '').trim().replace(/^javascript:/i, '');
  if (!raw) return null;

  let candidate = null;
  const configText = embeddedConfigJson(raw);
  if (!configText) return null;
  try {
    candidate = JSON.parse(configText);
  } catch (e) {
    return null;
  }
  if (!candidate || typeof candidate !== 'object') return null;

  const config = {};
  for (const key of ALLOWED) {
    if (typeof candidate[key] === 'string') config[key] = candidate[key];
  }

  if (!config.token) return null;
  if (!config.apiUrl || !/^https:\/\//i.test(config.apiUrl)) return null;

  return {
    token: config.token,
    apiUrl: config.apiUrl,
    sdkUrl: config.sdkUrl || '',
    canvasId: config.canvasId || 'universal',
    canvasName: config.canvasName || 'Canvas',
    sdkVersion: config.sdkVersion || '',
  };
}

export function describeConfig(config) {
  if (!config || !config.token) return 'Not configured.';
  const token = String(config.token);
  const shown = token.length > 6 ? `${token.slice(0, 6)}\u2026` : token;
  return `Configured for ${config.canvasName || 'Canvas'} \u00b7 token ${shown} \u00b7 ${config.apiUrl}`;
}

/**
 * The projects this browser's Jira user can raise into.
 *
 * A web trigger has no user identity, so the server cannot ask Jira "what can
 * this person see?" — the token carries a snapshot taken when the browser
 * connected, which goes stale the moment a space is created. The extension can
 * ask with the user's own Jira session, so the list is read here instead.
 *
 * Returns null when there is no extension to answer (the bookmarklet), or when
 * Jira refuses; callers fall back to the list the session carries.
 */
export function requestProjects(jiraBaseUrl, timeoutMs = 4000) {
  if (typeof window === 'undefined' || typeof window.postMessage !== 'function') {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const requestId = `projects-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve(null);
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'projects-result') return;
      if (data.requestId !== requestId || settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      const result = data.result;
      resolve(result && result.ok === true && Array.isArray(result.projects) ? result.projects : null);
    }

    window.addEventListener('message', onMessage);
    window.postMessage({
      source: 'jiratack',
      type: 'projects-request',
      requestId,
      jiraBaseUrl: String(jiraBaseUrl || ''),
    }, '*');
  });
}

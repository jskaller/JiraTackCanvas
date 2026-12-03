/**
 * Dashboard routes: one pill, one view.
 *
 * Install, Canvases and QA settings used to be two kinds of control wearing the
 * same style — Install was a scroll anchor, Canvases was a section, and QA
 * settings was a route that left the Install cards above it. Making them all
 * routes means a pill always does the same thing: it shows that view.
 *
 * `#/canvas/<key>[/fields]` is the canvas detail, which lives inside Canvases.
 * Everything unknown lands on Canvases, the working surface.
 */

export function parseRoute(hash) {
  const value = String(hash || '');
  if (value === '#/install') return { view: 'install', key: null, tab: null };
  if (value === '#/qa' || value.startsWith('#/qa/')) return { view: 'qa', key: null, tab: null };

  const prefix = '#/canvas/';
  if (value.startsWith(prefix)) {
    const rest = value.slice(prefix.length);
    const [rawKey, tab] = rest.split('/');
    try {
      const key = decodeURIComponent(rawKey) || null;
      return { view: 'canvases', key, tab: key && tab === 'fields' ? 'fields' : null };
    } catch (e) {
      return { view: 'canvases', key: null, tab: null };
    }
  }

  return { view: 'canvases', key: null, tab: null };
}

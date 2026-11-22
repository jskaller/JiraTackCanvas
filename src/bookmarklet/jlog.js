/**
 * JiraTack's own log lines, kept where DevTools cannot lose them.
 *
 * The console has a JavaScript-context selector, and the SDK runs in the
 * page's main world while the bridge runs in an isolated one: a console
 * attached to the wrong context shows nothing at all, exactly when a
 * diagnosis is needed. Every diagnostic line is therefore also kept in a ring
 * buffer, exposed as `window.__jiratackLog` and shown in the tooltip of the
 * sidebar's SDK line — no DevTools required.
 */

const LINES = [];
const MAX = 40;

export function jlog(message) {
  const line = String(message);
  try {
    console.log(line);
  } catch (e) {
    // A closed console must not break the feature.
  }
  const stamped = `${new Date().toISOString().slice(11, 19)} ${line}`;
  LINES.push(stamped);
  while (LINES.length > MAX) LINES.shift();
  try {
    if (typeof window !== 'undefined') window.__jiratackLog = LINES.slice();
  } catch (e) {
    // ignore
  }
}

export function recentJiraTackLog() {
  return LINES.slice();
}

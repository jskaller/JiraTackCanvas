/**
 * Passive network capture (QA pack, tool 12).
 *
 * Reads the resource entries the page *already* made and reports the ones that
 * failed. It issues no requests of its own and patches nothing, so it cannot
 * change or break the host page.
 *
 * Cross-origin responses report `responseStatus: 0` unless the server sends
 * `Timing-Allow-Origin`. That is **unknown**, not "fine" and not "broken" — the
 * count is reported separately so it can never be mistaken for a clean page.
 */

const MAX_FINDINGS = 200;

function statusOf(entry) {
  return typeof entry.responseStatus === 'number' ? entry.responseStatus : 0;
}

export function collectNetworkFailures() {
  let entries = [];
  try {
    entries = typeof performance !== 'undefined' && performance.getEntriesByType
      ? performance.getEntriesByType('resource')
      : [];
  } catch (e) {
    entries = [];
  }

  const findings = [];
  let unknown = 0;

  for (const entry of entries) {
    const status = statusOf(entry);
    if (status === 0) {
      // Opaque cross-origin, or a request that never got a response. We cannot
      // tell which, so it is counted and left alone.
      unknown += 1;
      continue;
    }
    if (status < 400) continue;

    findings.push({
      id: `${entry.name}#${status}`,
      url: entry.name,
      status,
      initiatorType: entry.initiatorType || 'resource',
      severity: status >= 500 ? 'error' : 'warning',
      message: `HTTP ${status}`,
    });
  }

  return {
    ok: true,
    scanned: entries.length,
    failed: findings.length,
    unknown,
    findings: findings.slice(0, MAX_FINDINGS),
    truncated: findings.length > MAX_FINDINGS,
  };
}

export function summariseNetwork(result) {
  if (!result || result.ok !== true) return 'Could not read network data';
  const parts = [];
  parts.push(result.failed === 0 ? 'No failures' : `${result.failed} failed`);
  if (result.unknown > 0) parts.push(`${result.unknown} unknown`);
  return parts.join(' · ');
}

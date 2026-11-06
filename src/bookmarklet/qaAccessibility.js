/**
 * Accessibility scan (QA pack, tool 8).
 *
 * axe-core runs in the extension's isolated world — it needs a live DOM with
 * computed styles, and the page world is governed by the host page's CSP. This
 * module only speaks to the bridge and normalises the result into findings.
 */

const SEVERITY = { critical: 'error', serious: 'error', moderate: 'warning', minor: 'warning' };

function requestScan(timeoutMs) {
  return new Promise((resolve) => {
    const requestId = `axe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve({ ok: false, error: 'The accessibility scan timed out.' });
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== 'axe-result') return;
      if (data.requestId !== requestId || settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data.result || { ok: false, error: 'No result from the extension.' });
    }

    window.addEventListener('message', onMessage);
    window.postMessage({ source: 'jiratack', type: 'axe-request', requestId }, '*');
  });
}

export async function collectAccessibilityIssues() {
  const result = await requestScan(60000);
  if (!result || result.ok !== true) return result;

  const findings = [];
  (result.violations || []).forEach((violation) => {
    (violation.nodes || []).forEach((node) => {
      findings.push({
        id: `${violation.id}:${findings.length}`,
        rule: violation.id,
        message: `${violation.help} (${violation.impact})`,
        target: node.target,
        severity: SEVERITY[violation.impact] || 'warning',
        helpUrl: violation.helpUrl || '',
      });
    });
  });

  return {
    ok: true,
    violations: (result.violations || []).length,
    findings: findings.slice(0, 150),
  };
}

export function summariseAccessibility(result) {
  if (!result || result.ok !== true) return 'Scan failed';
  if (!result.violations || result.violations === 0) return 'No violations';
  return `${result.violations} ${result.violations === 1 ? 'violation' : 'violations'}`;
}

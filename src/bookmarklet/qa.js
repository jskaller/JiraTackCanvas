/**
 * QA pack launcher (D51).
 *
 * Rendered only when both gates are open: the server said this installation has
 * the pack (`session.qaAvailable`) and the user turned it on for this browser
 * (`config.qaTools`). Guests never see it.
 *
 * Every tool owns its own run state. "Not run" is deliberately distinct from a
 * clean result — an empty list and a missing scan are different facts, and
 * conflating them is how a QA team stops trusting the panel.
 */

import { summariseNetwork } from './qaNetwork.js';
import { summariseMissingAssets } from './qaAssets.js';
import { summariseLinks } from './qaLinks.js';
import { summariseHygiene } from './qaHygiene.js';
import { summariseStyleGuide } from './qaStyleGuide.js';
import { summariseReadability } from './qaReadability.js';
import { summariseAccessibility } from './qaAccessibility.js';
import { summariseGrammar } from './qaGrammar.js';
import { summariseLargeAssets } from './qaLargeAssets.js';
import { summariseDiff } from './qaDiff.js';
import { summariseSpelling } from './qaSpelling.js';
import { summariseCopyDoc } from './qaCopyDoc.js';

export const QA_TOOLS = [
  { id: 'style-guide', name: 'Style guide', implemented: true },
  { id: 'accessibility', name: 'Accessibility (WCAG 2.2)', implemented: true },
  { id: 'links', name: 'Link checker', implemented: true },
  { id: 'assets', name: 'Large assets', implemented: true },
  { id: 'network', name: 'Network failures', implemented: true },
  { id: 'spelling', name: 'Spelling', implemented: true },
  { id: 'grammar', name: 'Common grammar', implemented: true },
  { id: 'readability', name: 'Readability', implemented: true },
  { id: 'diff', name: 'Diff check', implemented: true },
  { id: 'copy-doc', name: 'Copy doc review', implemented: true, needsText: true },
  { id: 'hygiene', name: 'Page hygiene', implemented: true },
  { id: 'missing-assets', name: 'Missing assets', implemented: true },
  { id: 'status', name: 'Status automation' },
];

const FONT = 'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
const SHADOW = 'box-shadow:0 8px 24px rgba(9,30,66,.28);';

export function createQaLauncher({ host, runTool, onRaise }) {
  if (!host) return null;

  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'jiratack-qa-launcher';
  button.textContent = 'QA';
  button.title = 'QA tools';
  button.setAttribute('aria-expanded', 'false');
  button.style.cssText = `position:fixed;left:8px;bottom:44px;z-index:2147483647;padding:5px 10px;border:1px solid #dfe1e6;border-radius:6px;background:#fff;color:#172b4d;color-scheme:light;${FONT}font-weight:700;cursor:pointer;pointer-events:auto;box-shadow:0 2px 8px rgba(9,30,66,.2);`;

  const panel = document.createElement('div');
  panel.id = 'jiratack-qa-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'QA tools');
  panel.style.cssText = `position:fixed;left:8px;bottom:80px;z-index:2147483647;width:300px;max-width:calc(100vw - 16px);max-height:60vh;display:none;flex-direction:column;border:1px solid #dfe1e6;border-radius:8px;background:#fff;color:#172b4d;color-scheme:light;${FONT}${SHADOW}pointer-events:auto;`;

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid #f4f5f7;font-weight:700;';
  head.appendChild(document.createTextNode('QA tools'));

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '\u00d7';
  close.setAttribute('aria-label', 'Close QA tools');
  close.style.cssText = 'border:none;background:transparent;color:#42526e;font:inherit;font-size:16px;line-height:1;cursor:pointer;';
  head.appendChild(close);

  const list = document.createElement('div');
  list.style.cssText = 'overflow:auto;padding:0;';

  const foot = document.createElement('div');
  foot.style.cssText = 'padding:8px 10px;border-top:1px solid #f4f5f7;color:#6b778c;font-size:11px;';
  foot.textContent = 'Nothing runs until you start it.';

  const rows = new Map();

  function renderDetails(entry, items) {
    entry.details.textContent = '';
    if (!items.length) {
      entry.details.hidden = true;
      return;
    }
    const shown = items.slice(0, 50);
    shown.forEach((item) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;gap:6px;padding:2px 0;';

      const text = document.createElement('span');
      text.textContent = item.text;
      text.style.cssText = 'word-break:break-all;min-width:0;';
      row.appendChild(text);

      // A finding becomes a pin; that is what turns the panel into a workflow.
      if (item.finding && typeof onRaise === 'function') {
        const raise = document.createElement('button');
        raise.type = 'button';
        raise.dataset.qaRaise = entry.tool.id;
        raise.textContent = 'Raise';
        raise.style.cssText = 'flex:0 0 auto;padding:1px 6px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#0052cc;font:inherit;font-size:10px;cursor:pointer;';
        raise.addEventListener('click', (event) => {
          event.stopPropagation();
          onRaise({ tool: entry.tool, finding: item.finding });
        });
        row.appendChild(raise);
      }

      entry.details.appendChild(row);
    });
    if (items.length > shown.length) {
      const more = document.createElement('div');
      more.textContent = `\u2026and ${items.length - shown.length} more`;
      more.style.cssText = 'padding:2px 0;color:#6b778c;';
      entry.details.appendChild(more);
    }
    entry.details.hidden = false;
  }

  function applyNetwork(entry, result) {
    entry.state.textContent = summariseNetwork(result);
    if (result && result.ok === true && result.unknown > 0) {
      entry.state.title = `${result.unknown} response(s) could not be read (cross-origin without Timing-Allow-Origin).`;
    }
    const findings = (result && result.findings) || [];
    renderDetails(entry, findings.map((finding) => ({
      text: `${finding.status}  ${finding.url}`,
      finding,
    })));
  }

  function applyResult(entry, result) {
    if (!result || result.ok !== true) {
      entry.state.textContent = (result && result.error) || 'Failed';
      renderDetails(entry, []);
      return;
    }
    if (entry.tool.id === 'network') {
      applyNetwork(entry, result);
      return;
    }
    if (entry.tool.id === 'missing-assets') {
      entry.state.textContent = summariseMissingAssets(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.tag}  ${finding.url}`,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'links') {
      entry.state.textContent = summariseLinks(result);
      const flagged = (result.results || []).filter(
        (row) => row.classification !== 'ok' && row.classification !== 'redirect',
      );
      renderDetails(entry, flagged.map((row) => ({
        text: `${row.classification}${row.status ? ` ${row.status}` : ''}  ${row.url}`,
        finding: { message: row.classification, url: row.url, status: row.status },
      })));
      return;
    }
    if (entry.tool.id === 'hygiene') {
      entry.state.textContent = summariseHygiene(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.message}${finding.target ? ` \u2014 ${finding.target}` : ''}`,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'style-guide') {
      entry.state.textContent = summariseStyleGuide(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: finding.message,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'readability') {
      entry.state.textContent = summariseReadability(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.message} \u2014 ${finding.target}`,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'accessibility') {
      entry.state.textContent = summariseAccessibility(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.message} \u2014 ${finding.target}`,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'grammar') {
      entry.state.textContent = summariseGrammar(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.message} \u2014 ${finding.snippet || finding.target}`,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'assets') {
      entry.state.textContent = summariseLargeAssets(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.message}${finding.fix ? ` \u2192 ${finding.fix}` : ''}`,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'diff') {
      entry.state.textContent = summariseDiff(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.message}  (${finding.target})`,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'spelling') {
      entry.state.textContent = summariseSpelling(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.message} \u2014 ${finding.target}`,
        finding,
      })));
      return;
    }
    if (entry.tool.id === 'copy-doc') {
      entry.state.textContent = summariseCopyDoc(result);
      renderDetails(entry, (result.findings || []).map((finding) => ({
        text: `${finding.message}  (${finding.target})`,
        finding,
      })));
      return;
    }
    const count = Array.isArray(result.findings) ? result.findings.length : 0;
    entry.state.textContent = count === 0 ? 'No issues' : `${count} found`;
    renderDetails(entry, (result.findings || []).map((finding) => ({
      text: finding.message || finding.url || '',
      finding,
    })));
  }

  async function start(entry, input) {
    if (entry.running || typeof runTool !== 'function') return;
    entry.running = true;
    entry.state.textContent = 'Running\u2026';
    entry.details.hidden = true;
    try {
      const result = await runTool(entry.tool.id, input);
      applyResult(entry, result);
    } catch (e) {
      entry.state.textContent = 'Failed';
      renderDetails(entry, [{ text: String((e && e.message) || e) }]);
    } finally {
      entry.running = false;
    }
  }

  QA_TOOLS.forEach((tool) => {
    const row = document.createElement('div');
    row.dataset.qaRow = tool.id;
    row.style.cssText = 'padding:6px 10px;border-bottom:1px solid #fafbfc;';

    const line = document.createElement('div');
    line.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';

    const name = document.createElement('span');
    name.textContent = tool.name;

    const right = document.createElement('span');
    right.style.cssText = 'display:flex;align-items:center;gap:6px;flex:0 0 auto;';

    const state = document.createElement('span');
    state.dataset.qaState = tool.id;
    state.textContent = 'Not run';
    state.style.cssText = 'color:#6b778c;font-size:11px;';
    right.appendChild(state);

    let runButton = null;
    if (tool.implemented && !tool.needsText) {
      runButton = document.createElement('button');
      runButton.type = 'button';
      runButton.dataset.qaRun = tool.id;
      runButton.textContent = 'Run';
      runButton.style.cssText = 'padding:2px 8px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#172b4d;font:inherit;font-size:11px;cursor:pointer;';
      right.appendChild(runButton);
    }

    line.appendChild(name);
    line.appendChild(right);

    const details = document.createElement('div');
    details.dataset.qaDetails = tool.id;
    details.style.cssText = 'display:none;margin-top:4px;font-size:11px;color:#42526e;max-height:180px;overflow:auto;';
    details.hidden = true;

    row.appendChild(line);

    const entry = { tool, row, state, details, running: false };

    // A tool that needs input gets its own control rather than a bare Run.
    if (tool.needsText) {
      const input = document.createElement('textarea');
      input.dataset.qaInput = tool.id;
      input.placeholder = 'Paste the reference document';
      input.style.cssText = 'width:100%;box-sizing:border-box;margin-top:6px;padding:5px 6px;border:1px solid #dfe1e6;border-radius:4px;background:#fff;color:#172b4d;font:inherit;font-size:11px;min-height:54px;resize:vertical;';
      input.addEventListener('click', (event) => event.stopPropagation());

      const compare = document.createElement('button');
      compare.type = 'button';
      compare.dataset.qaRun = tool.id;
      compare.textContent = 'Compare';
      compare.style.cssText = 'margin-top:4px;padding:2px 8px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#172b4d;font:inherit;font-size:11px;cursor:pointer;';
      compare.addEventListener('click', (event) => {
        event.stopPropagation();
        start(entry, input.value);
      });

      row.appendChild(input);
      row.appendChild(compare);
      entry.input = input;
    }

    row.appendChild(details);

    if (runButton) runButton.addEventListener('click', () => start(entry));

    // Results are collapsed by default; clicking the row reveals them.
    row.addEventListener('click', (event) => {
      if (event.target && event.target.closest && event.target.closest('button')) return;
      if (details.hidden && details.childNodes.length === 0) return;
      details.hidden = !details.hidden;
    });

    list.appendChild(row);
    rows.set(tool.id, entry);
  });

  panel.appendChild(head);
  panel.appendChild(list);
  panel.appendChild(foot);
  host.appendChild(button);
  host.appendChild(panel);

  let open = false;
  function setOpen(value) {
    open = Boolean(value);
    panel.style.display = open ? 'flex' : 'none';
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  button.addEventListener('click', () => setOpen(!open));
  close.addEventListener('click', () => setOpen(false));
  setOpen(false);

  return {
    // The host is hidden rather than removed so reopening is free.
    setEnabled(enabled) {
      host.style.display = enabled ? '' : 'none';
      if (!enabled) setOpen(false);
    },
    setOpen,
    isOpen: () => open,
    destroy() {
      button.remove();
      panel.remove();
    },
  };
}

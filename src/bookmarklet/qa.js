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
 *
 * Rendering is table-driven (tranche 2a) and triage is shared (2b): each tool
 * supplies a view that turns its result into `{ summary, rows }`, and the shell
 * owns filters, Keep/Stet, the review queue, timestamps and collapse. Adding a
 * tool must never mean editing the renderer.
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
import { ignoredTermOf, withKey } from './qaFindings.js';
import {
  DECISION,
  decisionFor,
  emptyDecisions,
  isRuleSuppressed,
  setDecision,
  suppressRule,
  tally,
  unsuppressRule,
} from './qaDecisions.js';
import { normalizeUrl } from '../shared/urlNormalize.js';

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

/** D51: open at 480, clamp 320–720, remembered per browser. */
const WIDTH = { min: 320, max: 720, start: 480, step: 20, key: 'jiratack:qaWidth' };

const STATUS_COLOURS = {
  error: '#bf2600',
  warning: '#974f0c',
  suggestion: '#42526e',
  info: '#0052cc',
};

const DECISION_COLOURS = {
  kept: '#0052cc',
  stet: '#6b778c',
};

const MAX_ROWS = 50;
const SAVE_DELAY = 600;

function severityOf(finding) {
  const severity = finding && finding.severity;
  if (severity === 'error' || severity === 'warning' || severity === 'suggestion' || severity === 'info') {
    return severity;
  }
  return 'warning';
}

function findingRows(result, format) {
  return ((result && result.findings) || []).map((finding, index) => ({
    id: `f${index}`,
    text: format(finding),
    status: severityOf(finding),
    finding,
  }));
}

function plainView(summarise, format) {
  return (result) => ({
    summary: summarise(result),
    rows: findingRows(result, format),
  });
}

/** Link classifications map to a severity and a display label. */
const LINK_STATUS = {
  broken: 'error',
  'server-error': 'error',
  'rate-limited': 'error',
  unreachable: 'error',
  timeout: 'error',
  unverified: 'info',
};

const VIEWS = {
  network: (result) => ({
    summary: summariseNetwork(result),
    note: result && result.unknown > 0
      ? `${result.unknown} response(s) could not be read (cross-origin without Timing-Allow-Origin).`
      : '',
    rows: ((result && result.findings) || []).map((finding, index) => ({
      id: `n${index}`,
      text: `${finding.status}  ${finding.url}`,
      status: 'error',
      finding,
    })),
  }),
  'missing-assets': plainView(summariseMissingAssets, (finding) => `${finding.tag}  ${finding.url}`),
  links: (result) => {
    const flagged = ((result && result.results) || []).filter(
      (row) => row.classification !== 'ok' && row.classification !== 'redirect',
    );
    return {
      summary: summariseLinks(result),
      rows: flagged.map((row, index) => ({
        id: `l${index}`,
        text: `${row.classification}${row.status ? ` ${row.status}` : ''}  ${row.url}`,
        status: LINK_STATUS[row.classification] || 'warning',
        // The URL is the target: two broken links are two different findings.
        finding: { message: row.classification, target: row.url, url: row.url, status: row.status },
      })),
    };
  },
  hygiene: plainView(summariseHygiene, (finding) => (
    `${finding.message}${finding.target ? ` \u2014 ${finding.target}` : ''}`
  )),
  'style-guide': plainView(summariseStyleGuide, (finding) => finding.message),
  readability: plainView(summariseReadability, (finding) => `${finding.message} \u2014 ${finding.target}`),
  accessibility: plainView(summariseAccessibility, (finding) => `${finding.message} \u2014 ${finding.target}`),
  grammar: plainView(summariseGrammar, (finding) => (
    `${finding.message} \u2014 ${finding.snippet || finding.target}`
  )),
  assets: plainView(summariseLargeAssets, (finding) => (
    `${finding.message}${finding.fix ? ` \u2192 ${finding.fix}` : ''}`
  )),
  diff: plainView(summariseDiff, (finding) => `${finding.message}  (${finding.target})`),
  spelling: plainView(summariseSpelling, (finding) => `${finding.message} \u2014 ${finding.target}`),
  'copy-doc': plainView(summariseCopyDoc, (finding) => `${finding.message}  (${finding.target})`),
};

const defaultView = (result) => {
  const count = Array.isArray(result && result.findings) ? result.findings.length : 0;
  return {
    summary: count === 0 ? 'No issues' : `${count} found`,
    rows: findingRows(result, (finding) => finding.message || finding.url || ''),
  };
};

function readWidth() {
  try {
    const raw = Number(window.localStorage.getItem(WIDTH.key));
    if (Number.isFinite(raw) && raw >= WIDTH.min && raw <= WIDTH.max) return Math.round(raw);
  } catch (e) {
    // storage can be blocked; the default is still correct
  }
  return WIDTH.start;
}

function storeWidth(value) {
  try {
    window.localStorage.setItem(WIDTH.key, String(value));
  } catch (e) {
    // nothing to do
  }
}

function pagePath(url) {
  try {
    return new URL(url).pathname || '/';
  } catch (e) {
    return '';
  }
}

function clockTime(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function createQaLauncher({ host, runTool, onRaise, onRaiseGroup, decisions, canDecide } = {}) {
  if (!host) return null;

  const decisionStore = decisions && typeof decisions === 'object' ? decisions : null;
  const canKeep = () => (typeof canDecide === 'function' ? canDecide() !== false : true);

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
  panel.dataset.qaWidth = String(readWidth());
  panel.style.cssText = `position:fixed;left:8px;bottom:80px;z-index:2147483647;width:${readWidth()}px;max-width:calc(100vw - 16px);max-height:60vh;display:none;flex-direction:column;border:1px solid #dfe1e6;border-radius:8px;background:#fff;color:#172b4d;color-scheme:light;${FONT}${SHADOW}pointer-events:auto;`;

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid #f4f5f7;font-weight:700;';
  head.appendChild(document.createTextNode('QA tools'));

  const widthLabel = document.createElement('span');
  widthLabel.dataset.qaWidthLabel = 'true';
  widthLabel.textContent = `${readWidth()} px`;
  widthLabel.style.cssText = 'margin-left:auto;margin-right:8px;color:#6b778c;font-size:10px;font-weight:400;';

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '\u00d7';
  close.setAttribute('aria-label', 'Close QA tools');
  close.style.cssText = 'border:none;background:transparent;color:#42526e;font:inherit;font-size:16px;line-height:1;cursor:pointer;';

  head.appendChild(widthLabel);
  head.appendChild(close);

  const list = document.createElement('div');
  list.style.cssText = 'overflow:auto;padding:0;';

  const raiseBar = document.createElement('div');
  raiseBar.dataset.qaRaiseBar = 'true';
  raiseBar.style.cssText = 'display:none;flex-direction:column;gap:6px;padding:8px 10px;border-top:1px solid #f4f5f7;background:#fafbfc;';
  raiseBar.hidden = true;

  const foot = document.createElement('div');
  foot.dataset.qaFoot = 'true';
  foot.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px 10px;border-top:1px solid #f4f5f7;color:#6b778c;font-size:11px;';

  const footText = document.createElement('span');
  footText.textContent = 'Nothing runs until you start it.';

  const entryFootButton = document.createElement('button');
  entryFootButton.type = 'button';
  entryFootButton.dataset.qaRaiseGroup = 'true';
  entryFootButton.hidden = true;
  entryFootButton.style.cssText = 'margin-left:auto;padding:2px 10px;border:1px solid #0052cc;border-radius:3px;background:#0052cc;color:#fff;font:inherit;font-size:11px;font-weight:600;cursor:pointer;';
  entryFootButton.addEventListener('click', (event) => {
    event.stopPropagation();
    if (raiseBar.hidden) openRaiseBar();
    else {
      raiseBar.hidden = true;
      raiseBar.style.display = 'none';
      updateFoot();
    }
  });

  foot.appendChild(footText);
  foot.appendChild(entryFootButton);

  const rows = new Map();

  // Q17: the canvas ignore list is shared config, loaded by the host.
  let ignoredItems = [];
  let ignoredSet = new Set();
  let projects = [];
  let defaultProject = null;
  let raising = false;

  function setIgnored(list) {
    ignoredItems = Array.isArray(list) ? list : [];
    ignoredSet = new Set(
      ignoredItems
        .map((entry) => (entry && typeof entry === 'object' ? entry.term : entry))
        .filter((term) => typeof term === 'string' && term.trim().length > 0)
        .map((term) => term.trim().toLowerCase()),
    );
    Array.from(rows.values()).forEach((entry) => {
      renderChips(entry);
      renderRows(entry);
      renderDecisionLine(entry);
    });
  }

  function setWidth(next, persist) {
    const clamped = Math.max(WIDTH.min, Math.min(WIDTH.max, Math.round(next)));
    panel.style.width = `${clamped}px`;
    panel.dataset.qaWidth = String(clamped);
    widthLabel.textContent = `${clamped} px`;
    if (persist) storeWidth(clamped);
    return clamped;
  }

  // --- resize grip (D51) ---------------------------------------------------
  const grip = document.createElement('div');
  grip.dataset.qaGrip = 'true';
  grip.tabIndex = 0;
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'vertical');
  grip.setAttribute('aria-label', 'Resize QA tools');
  grip.setAttribute('aria-valuemin', String(WIDTH.min));
  grip.setAttribute('aria-valuemax', String(WIDTH.max));
  grip.setAttribute('aria-valuenow', panel.dataset.qaWidth);
  grip.style.cssText = 'position:absolute;top:0;right:-4px;width:8px;height:100%;cursor:col-resize;background:transparent;';

  let drag = null;
  grip.addEventListener('pointerdown', (event) => {
    drag = { startX: event.clientX, startWidth: Number(panel.dataset.qaWidth) };
    if (grip.setPointerCapture) grip.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  grip.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const next = setWidth(drag.startWidth + (event.clientX - drag.startX), false);
    grip.setAttribute('aria-valuenow', String(next));
  });
  function endDrag() {
    if (!drag) return;
    drag = null;
    storeWidth(Number(panel.dataset.qaWidth));
  }
  grip.addEventListener('pointerup', endDrag);
  grip.addEventListener('pointercancel', endDrag);
  grip.addEventListener('keydown', (event) => {
    let next = null;
    if (event.key === 'ArrowRight') next = Number(panel.dataset.qaWidth) + WIDTH.step;
    else if (event.key === 'ArrowLeft') next = Number(panel.dataset.qaWidth) - WIDTH.step;
    else if (event.key === 'Home') next = WIDTH.min;
    else if (event.key === 'End') next = WIDTH.max;
    if (next === null) return;
    event.preventDefault();
    const applied = setWidth(next, true);
    grip.setAttribute('aria-valuenow', String(applied));
  });

  // --- state line ----------------------------------------------------------
  function setState(entry, kind, text) {
    entry.kind = kind;
    entry.state.textContent = text;
    entry.state.dataset.qaKind = kind;
    entry.state.style.color = kind === 'failed' ? '#bf2600'
      : kind === 'done' ? '#42526e'
        : '#6b778c';
    if (entry.cancelButton) entry.cancelButton.hidden = kind !== 'running';
    if (entry.runButton) entry.runButton.hidden = kind === 'running';
  }

  function renderMeta(entry) {
    if (!entry.resultAt) {
      entry.meta.textContent = '';
      entry.meta.title = '';
      return;
    }
    const path = pagePath(entry.resultUrl);
    const stale = Boolean(entry.resultUrl)
      && normalizeUrl(entry.resultUrl) !== normalizeUrl(window.location.href);
    entry.meta.textContent = `${clockTime(entry.resultAt)} \u00b7 ${path}${stale ? ' \u00b7 another page' : ''}`;
    entry.meta.title = stale ? `These results belong to ${entry.resultUrl}` : (entry.resultUrl || '');
    entry.meta.style.color = stale ? '#974f0c' : '#6b778c';
  }

  function openRowsFor(entry) {
    return (entry.rows || [])
      .filter((row) => kindOf(entry, row) === DECISION.OPEN)
      .filter((row) => !isRuleSuppressed(entry.decisions, row.rule))
      .filter((row) => !ignoredSet.has(ignoredTermOf(row.finding)));
  }

  function keptRowsOf(entry) {
    return (entry.rows || [])
      .filter((row) => kindOf(entry, row) === DECISION.KEPT)
      .filter((row) => !isRuleSuppressed(entry.decisions, row.rule))
      .filter((row) => !ignoredSet.has(ignoredTermOf(row.finding)));
  }

  function raiseTotals() {
    const entries = Array.from(rows.values());
    const kept = entries.reduce((sum, entry) => sum + keptRowsOf(entry).length, 0);
    const accepted = entries.reduce((sum, entry) => sum + (entry.rows || [])
      .filter((row) => kindOf(entry, row) === DECISION.STET).length, 0);
    const tools = entries.filter((entry) => (entry.rows || []).length > 0 || entry.kind !== 'not-run');
    return { kept, accepted, tools: tools.length };
  }

  function updateFoot() {
    const done = Array.from(rows.values()).filter((entry) => entry.kind === 'done' || entry.kind === 'failed');
    const totals = raiseTotals();
    if (done.length === 0) {
      footText.textContent = 'Nothing runs until you start it.';
    } else {
      const withFindings = done.filter((entry) => (entry.rows || []).length > 0).length;
      const parts = [`${done.length} of ${QA_TOOLS.length} run`, `${withFindings} with findings`];
      if (totals.kept > 0) parts.push(`${totals.kept} kept`);
      footText.textContent = parts.join(' \u00b7 ');
    }

    if (entryFootButton) {
      entryFootButton.hidden = totals.kept === 0 || !canKeep();
      entryFootButton.textContent = `Raise ${totals.kept} as QA group`;
    }
  }

  // --- raise as QA group (2c) ---------------------------------------------
  function viewportCentrePosition() {
    const width = Math.max(1, document.documentElement.scrollWidth || window.innerWidth);
    const height = Math.max(1, document.documentElement.scrollHeight || window.innerHeight);
    const x = window.scrollX + window.innerWidth / 2;
    const y = window.scrollY + window.innerHeight / 2;
    return `${((x / width) * 100).toFixed(1)},${((y / height) * 100).toFixed(1)}`;
  }

  function raisePayload(projectKey) {
    const entries = Array.from(rows.values());
    const tools = entries.map((entry) => {
      const kept = keptRowsOf(entry);
      const accepted = (entry.rows || []).filter((row) => kindOf(entry, row) === DECISION.STET).length;
      const ran = entry.kind === 'done' || entry.kind === 'failed';
      const status = ran
        ? (entry.kind === 'failed' ? 'failed' : (kept.length > 0 ? 'raised' : 'clean'))
        : 'not-run';
      return {
        id: entry.tool.id,
        name: entry.tool.name,
        status,
        raised: kept.length,
        accepted,
        findings: kept.map((row) => row.finding).filter(Boolean),
      };
    });

    return {
      projectKey,
      pinPosition: viewportCentrePosition(),
      accepted: tools.reduce((sum, tool) => sum + tool.accepted, 0),
      tools,
    };
  }

  async function submitRaise(projectKey) {
    if (raising || typeof onRaiseGroup !== 'function') return;
    raising = true;
    raiseBar.textContent = '';

    const status = document.createElement('div');
    status.dataset.qaRaiseStatus = 'true';
    status.textContent = 'Creating the QA group\u2026';
    status.style.cssText = 'font-size:11px;color:#42526e;';
    raiseBar.appendChild(status);

    try {
      const result = await onRaiseGroup(raisePayload(projectKey));
      const master = result && result.master;
      const subtasks = (result && result.subtasks) || [];
      const failed = (result && result.failed) || [];
      status.textContent = master
        ? `Created ${master.key} with ${subtasks.length} subtask${subtasks.length === 1 ? '' : 's'}`
        : 'Created';
      status.dataset.qaRaiseStatus = 'done';
      status.style.color = '#064';
      if (master && master.url) {
        const link = document.createElement('a');
        link.href = master.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = master.key;
        link.style.cssText = 'font-size:11px;color:#0052cc;';
        status.textContent = 'Created ';
        status.appendChild(link);
        status.appendChild(document.createTextNode(
          ` with ${subtasks.length} subtask${subtasks.length === 1 ? '' : 's'}`,
        ));
      }
      if (failed.length > 0) {
        const warning = document.createElement('div');
        warning.dataset.qaRaiseFailed = 'true';
        warning.textContent = `${failed.length} subtask${failed.length === 1 ? '' : 's'} failed: `
          + failed.map((item) => item.tool).join(', ');
        warning.style.cssText = 'font-size:10px;color:#bf2600;';
        raiseBar.appendChild(warning);
      }
    } catch (e) {
      status.textContent = (e && e.message) || 'Could not raise the QA group.';
      status.dataset.qaRaiseStatus = 'failed';
      status.style.color = '#bf2600';
    } finally {
      raising = false;
    }
  }

  function openRaiseBar() {
    raiseBar.textContent = '';
    raiseBar.hidden = false;
    raiseBar.style.display = 'flex';
    if (entryFootButton) entryFootButton.hidden = true;

    const title = document.createElement('div');
    title.textContent = 'Raise kept findings as a QA group';
    title.style.cssText = 'font-size:11px;font-weight:700;color:#172b4d;';

    const field = document.createElement('div');
    field.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11px;';

    const label = document.createElement('span');
    label.textContent = 'Project';
    label.style.cssText = 'color:#5e6c84;';

    let input;
    if (projects.length > 0) {
      input = document.createElement('select');
      input.dataset.qaProject = 'true';
      input.style.cssText = 'flex:1 1 auto;padding:2px 4px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#172b4d;font:inherit;font-size:11px;';
      projects.forEach((key) => {
        const option = document.createElement('option');
        option.value = key;
        option.textContent = key;
        if (key === defaultProject) option.selected = true;
        input.appendChild(option);
      });
    } else {
      input = document.createElement('input');
      input.dataset.qaProject = 'true';
      input.placeholder = 'PROJECT';
      input.value = defaultProject || '';
      input.style.cssText = 'flex:1 1 auto;padding:2px 4px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#172b4d;font:inherit;font-size:11px;';
    }

    field.appendChild(label);
    field.appendChild(input);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;';

    const submit = document.createElement('button');
    submit.type = 'button';
    submit.dataset.qaRaiseSubmit = 'true';
    submit.textContent = 'Raise group';
    submit.style.cssText = 'padding:2px 10px;border:1px solid #0052cc;border-radius:3px;background:#0052cc;color:#fff;font:inherit;font-size:11px;font-weight:600;cursor:pointer;';
    submit.addEventListener('click', (event) => {
      event.stopPropagation();
      const projectKey = String(input.value || '').trim().toUpperCase();
      if (!projectKey) return;
      submitRaise(projectKey);
    });

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.qaRaiseCancel = 'true';
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'padding:2px 10px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#42526e;font:inherit;font-size:11px;cursor:pointer;';
    cancel.addEventListener('click', (event) => {
      event.stopPropagation();
      raiseBar.hidden = true;
      raiseBar.style.display = 'none';
      updateFoot();
    });

    actions.appendChild(submit);
    actions.appendChild(cancel);
    raiseBar.appendChild(title);
    raiseBar.appendChild(field);
    raiseBar.appendChild(actions);
  }

  function kindOf(entry, row) {
    return decisionFor(entry.decisions, row.key);
  }

  function renderDecisionLine(entry) {
    if (entry.rows.length > 0 && !canKeep()) {
      entry.decisionText.textContent = 'Select a canvas to keep decisions';
      entry.decisionLine.style.color = '#974f0c';
      if (entry.reviewButton) entry.reviewButton.hidden = true;
      renderMuted(entry);
      renderPrompt(entry);
      updateFoot();
      return;
    }
    const counts = tally((entry.rows || []).map((row) => ({ key: row.key, rule: row.rule })), entry.decisions);
    const parts = [`${counts.open} open`];
    if (counts.kept > 0) parts.push(`${counts.kept} kept`);
    if (counts.stet > 0) parts.push(`${counts.stet} stet`);
    if (counts.suppressed > 0) parts.push(`${counts.suppressed} hidden by rule`);
    if (entry.saveError) parts.push('not saved');
    entry.decisionText.textContent = entry.rows.length > 0 ? parts.join(' \u00b7 ') : '';
    entry.decisionLine.style.color = entry.saveError ? '#bf2600' : '#6b778c';
    if (entry.reviewButton) {
      entry.reviewButton.textContent = entry.reviewing ? 'Stop' : `Review ${counts.open}`;
      entry.reviewButton.hidden = entry.rows.length === 0 || (!entry.reviewing && counts.open === 0);
    }
    renderMuted(entry);
    renderPrompt(entry);
    updateFoot();
  }

  function renderMuted(entry) {
    entry.unmute.textContent = '';
    const muted = Object.keys(entry.decisions.suppressedRules || {});
    muted.forEach((rule) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.dataset.qaUnmute = rule;
      chip.textContent = `Unmute ${rule}`;
      chip.style.cssText = 'padding:1px 6px;border:1px solid #dfe1e6;border-radius:10px;background:#fff;color:#42526e;font:inherit;font-size:10px;cursor:pointer;';
      chip.addEventListener('click', (event) => {
        event.stopPropagation();
        entry.decisions = unsuppressRule(entry.decisions, rule);
        scheduleSave(entry);
        renderChips(entry);
        renderRows(entry);
        renderDecisionLine(entry);
      });
      entry.unmute.appendChild(chip);
    });
    entry.unmute.hidden = muted.length === 0;
  }

  function renderPrompt(entry) {
    entry.prompt.textContent = '';
    const term = entry.promptTerm;
    entry.prompt.hidden = !term;
    if (!term) return;

    const label = document.createElement('span');
    label.textContent = `Ignore "${term}" on this canvas?`;
    label.style.cssText = 'font-size:10px;color:#974f0c;';

    const add = document.createElement('button');
    add.type = 'button';
    add.dataset.qaIgnoreAdd = term;
    add.textContent = 'Add to ignore list';
    add.title = 'Shared with every reviewer of this canvas';
    add.style.cssText = 'padding:1px 6px;border:1px solid #974f0c;border-radius:10px;background:#fff;color:#974f0c;font:inherit;font-size:10px;cursor:pointer;';
    add.addEventListener('click', async (event) => {
      event.stopPropagation();
      if (!decisionStore || typeof decisionStore.addIgnore !== 'function') return;
      try {
        const terms = await decisionStore.addIgnore(term);
        ignoredItems = Array.isArray(terms) ? terms : ignoredItems;
        ignoredSet = new Set(
          ignoredItems
            .map((item) => (item && typeof item === 'object' ? item.term : item))
            .filter((value) => typeof value === 'string' && value.trim().length > 0)
            .map((value) => value.trim().toLowerCase()),
        );
      } catch (e) {
        entry.saveError = true;
      }
      entry.promptTerm = null;
      renderChips(entry);
      renderRows(entry);
      renderDecisionLine(entry);
    });

    const no = document.createElement('button');
    no.type = 'button';
    no.dataset.qaIgnoreNo = term;
    no.textContent = 'No';
    no.style.cssText = 'padding:1px 6px;border:1px solid #dfe1e6;border-radius:10px;background:#fff;color:#42526e;font:inherit;font-size:10px;cursor:pointer;';
    no.addEventListener('click', (event) => {
      event.stopPropagation();
      entry.dismissedIgnore.add(term);
      entry.promptTerm = null;
      renderDecisionLine(entry);
    });

    entry.prompt.appendChild(label);
    entry.prompt.appendChild(add);
    entry.prompt.appendChild(no);
  }

  /** Mute a rule for this reviewer: noisy rule, not a wrong finding. */
  function muteRule(entry, rule) {
    if (!rule) return;
    entry.decisions = suppressRule(entry.decisions, rule, { by: entry.accountId });
    scheduleSave(entry);
    renderChips(entry);
    renderRows(entry);

    renderDecisionLine(entry);
    if (entry.reviewing) advanceQueue(entry);
  }

  // --- rows and filters ----------------------------------------------------
  function statusCounts(entry) {
    const counts = { error: 0, warning: 0, suggestion: 0, info: 0 };
    (entry.rows || []).forEach((row) => {
      counts[row.status] = (counts[row.status] || 0) + 1;
    });
    return counts;
  }

  function decisionCounts(entry) {
    const counts = { open: 0, kept: 0, stet: 0 };
    (entry.rows || []).forEach((row) => {
      counts[kindOf(entry, row)] += 1;
    });
    return counts;
  }

  function renderChips(entry) {
    entry.filters.textContent = '';
    const rowsTotal = (entry.rows || []).length;
    if (rowsTotal === 0) {
      entry.filters.hidden = true;
      return;
    }

    const statuses = statusCounts(entry);
    const decisions = decisionCounts(entry);
    const chips = [{ id: 'all', label: `All ${rowsTotal}` }]
      .concat(['error', 'warning', 'suggestion', 'info']
        .filter((status) => statuses[status] > 0)
        .map((status) => ({
          id: status,
          label: `${status === 'info' ? 'unverified' : `${status}s`} ${statuses[status]}`,
        })))
      .concat(decisions.kept > 0 ? [{ id: 'kept', label: `kept ${decisions.kept}` }] : [])
      .concat(decisions.stet > 0 ? [{ id: 'stet', label: `stet ${decisions.stet}` }] : [])
      .concat(decisions.open > 0 && decisions.open < rowsTotal ? [{ id: 'open', label: `open ${decisions.open}` }] : []);

    chips.forEach((chip) => {
      const chipEl = document.createElement('button');
      chipEl.type = 'button';
      chipEl.dataset.qaFilter = `${entry.tool.id}:${chip.id}`;
      chipEl.textContent = chip.label;
      const active = (entry.filter || 'all') === chip.id;
      chipEl.style.cssText = `margin:0 4px 4px 0;padding:1px 7px;border:1px solid ${active ? '#0052cc' : '#dfe1e6'};border-radius:10px;background:${active ? '#deebff' : '#fff'};color:${active ? '#0747a6' : '#42526e'};font:inherit;font-size:10px;cursor:pointer;`;
      chipEl.addEventListener('click', (event) => {
        event.stopPropagation();
        entry.filter = chip.id;
        renderChips(entry);
        renderRows(entry);
      });
      entry.filters.appendChild(chipEl);
    });
    entry.filters.hidden = false;
  }

  function visibleRows(entry) {
    const filter = entry.filter || 'all';
    const all = entry.rows || [];
    if (filter === 'all') return all;
    if (filter === 'kept' || filter === 'stet' || filter === 'open') {
      return all.filter((row) => kindOf(entry, row) === filter);
    }
    return all.filter((row) => row.status === filter);
  }

  function decide(entry, row, value) {
    const current = kindOf(entry, row);
    const next = current === value ? DECISION.OPEN : value;
    entry.decisions = setDecision(entry.decisions, row.key, next, {
      by: entry.accountId || null,
    });
    scheduleSave(entry);
    renderChips(entry);
    renderRows(entry);

    // Q17: the same term stetted twice is a candidate for the shared ignore
    // list, because repeating a stet is the sign that it is a fact, not an
    // opinion. Promotion is offered, never automatic.
    if (next === DECISION.STET) {
      const term = ignoredTermOf(row.finding);
      if (term && !ignoredSet.has(term) && !entry.dismissedIgnore.has(term)) {
        const count = (entry.stetCounts.get(term) || 0) + 1;
        entry.stetCounts.set(term, count);
        if (count >= 2) entry.promptTerm = term;
      }
    }

    renderDecisionLine(entry);
    if (entry.reviewing) advanceQueue(entry);
  }

  function rowElement(entry, row) {
    const decision = kindOf(entry, row);
    const rowEl = document.createElement('div');
    rowEl.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;gap:6px;padding:3px 0 3px 6px;border-left:2px solid transparent;';
    rowEl.style.borderLeftColor = decision === 'kept'
      ? DECISION_COLOURS.kept
      : decision === 'stet' ? DECISION_COLOURS.stet : (STATUS_COLOURS[row.status] || '#dfe1e6');
    rowEl.dataset.qaStatus = row.status;
    rowEl.dataset.qaDecision = decision;
    rowEl.dataset.qaKey = row.key;
    if (entry.queue.currentKey === row.key) {
      rowEl.dataset.qaCurrent = 'true';
      rowEl.style.background = '#deebff';
    }

    const text = document.createElement('span');
    text.textContent = row.text;
    text.style.cssText = 'word-break:break-all;min-width:0;';
    rowEl.appendChild(text);

    const tools = document.createElement('span');
    tools.style.cssText = 'display:flex;gap:3px;flex:0 0 auto;';

    if (canKeep()) {
      const keep = document.createElement('button');
      keep.type = 'button';
      keep.dataset.qaKeep = row.key;
      keep.textContent = 'Keep';
      keep.title = 'Raise this finding';
      keep.setAttribute('aria-pressed', decision === 'kept' ? 'true' : 'false');
      keep.style.cssText = `padding:1px 6px;border:1px solid ${decision === 'kept' ? '#0052cc' : '#dfe1e6'};border-radius:3px;background:${decision === 'kept' ? '#deebff' : '#fff'};color:${decision === 'kept' ? '#0747a6' : '#42526e'};font:inherit;font-size:10px;cursor:pointer;`;
      keep.addEventListener('click', (event) => {
        event.stopPropagation();
        decide(entry, row, DECISION.KEPT);
      });
      tools.appendChild(keep);

      const stet = document.createElement('button');
      stet.type = 'button';
      stet.dataset.qaStet = row.key;
      stet.textContent = 'Stet';
      stet.title = 'Accept as-is; do not raise';
      stet.setAttribute('aria-pressed', decision === 'stet' ? 'true' : 'false');
      stet.style.cssText = `padding:1px 6px;border:1px solid ${decision === 'stet' ? '#6b778c' : '#dfe1e6'};border-radius:3px;background:${decision === 'stet' ? '#f4f5f7' : '#fff'};color:#42526e;font:inherit;font-size:10px;cursor:pointer;`;
      stet.addEventListener('click', (event) => {
        event.stopPropagation();
        decide(entry, row, DECISION.STET);
      });
      tools.appendChild(stet);
    }

    if (row.finding && typeof onRaise === 'function') {
      const raise = document.createElement('button');
      raise.type = 'button';
      raise.dataset.qaRaise = entry.tool.id;
      raise.textContent = 'Raise';
      raise.style.cssText = 'padding:1px 6px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#0052cc;font:inherit;font-size:10px;cursor:pointer;';
      raise.addEventListener('click', (event) => {
        event.stopPropagation();
        onRaise({ tool: entry.tool, finding: row.finding });
      });
      tools.appendChild(raise);
    }

    rowEl.appendChild(tools);
    return rowEl;
  }

  function renderRows(entry) {
    entry.rowsEl.textContent = '';
    const all = entry.rows || [];
    const visible = visibleRows(entry)
      .filter((row) => !isRuleSuppressed(entry.decisions, row.rule))
      .filter((row) => !ignoredSet.has(ignoredTermOf(row.finding)));

    if (all.length === 0) {
      entry.rowsEl.hidden = true;
      entry.details.hidden = !entry.note;
      return;
    }

    const shown = visible.slice(0, MAX_ROWS);
    shown.forEach((row) => {
      const rowEl = rowElement(entry, row);
      entry.rowsEl.appendChild(rowEl);
      if (entry.queue.currentKey === row.key) entry.queue.currentEl = rowEl;
    });

    if (visible.length > shown.length) {
      const more = document.createElement('div');
      more.textContent = `\u2026and ${visible.length - shown.length} more`;
      more.style.cssText = 'padding:2px 0;color:#6b778c;';
      entry.rowsEl.appendChild(more);
    }

    entry.rowsEl.hidden = false;
    entry.details.hidden = false;
  }

  // --- review queue --------------------------------------------------------
  function openRows(entry) {
    return (entry.rows || [])
      .filter((row) => kindOf(entry, row) === DECISION.OPEN)
      .filter((row) => !isRuleSuppressed(entry.decisions, row.rule))
      .filter((row) => !ignoredSet.has(ignoredTermOf(row.finding)));
  }

  function focusCurrent(entry) {
    if (entry.queue.currentEl && entry.queue.currentEl.scrollIntoView) {
      entry.queue.currentEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function startReview(entry) {
    const pending = openRows(entry);
    if (pending.length === 0) return;
    // One queue at a time: keys must never land on a tool the reviewer is not
    // looking at.
    Array.from(rows.values()).forEach((other) => {
      if (other !== entry && other.reviewing) stopReview(other);
    });
    entry.reviewing = true;
    entry.queue.currentKey = pending[0].key;
    entry.filter = 'all';
    renderChips(entry);
    renderRows(entry);
    renderDecisionLine(entry);
    focusCurrent(entry);
  }

  function stopReview(entry) {
    entry.reviewing = false;
    entry.queue.currentKey = null;
    entry.queue.currentEl = null;
    renderRows(entry);
    renderDecisionLine(entry);
  }

  function advanceQueue(entry) {
    const pending = openRows(entry);
    if (pending.length === 0) {
      stopReview(entry);
      return;
    }
    entry.queue.currentKey = pending[0].key;
    renderRows(entry);
    renderDecisionLine(entry);
    focusCurrent(entry);
  }

  function moveQueue(entry, delta) {
    const pending = openRows(entry);
    if (pending.length === 0) return;
    const index = Math.max(0, pending.findIndex((row) => row.key === entry.queue.currentKey));
    const next = Math.min(pending.length - 1, Math.max(0, index + delta));
    entry.queue.currentKey = pending[next].key;
    renderRows(entry);
    focusCurrent(entry);
  }

  panel.addEventListener('keydown', (event) => {
    const target = event.target;
    if (target && target.closest && target.closest('input, textarea, select')) return;
    const entry = Array.from(rows.values()).find((candidate) => candidate.reviewing);
    if (!entry) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      stopReview(entry);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveQueue(entry, event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    const key = String(event.key || '').toLowerCase();
    if (key !== 'k' && key !== 's' && key !== 'm') return;
    const row = (entry.rows || []).find((candidate) => candidate.key === entry.queue.currentKey);
    if (!row) return;
    event.preventDefault();
    if (key === 'm') {
      muteRule(entry, row.rule);
      return;
    }
    decide(entry, row, key === 'k' ? DECISION.KEPT : DECISION.STET);
  });

  // --- persistence ---------------------------------------------------------
  function scheduleSave(entry) {
    if (!decisionStore || typeof decisionStore.save !== 'function') return;
    if (entry.saveTimer) window.clearTimeout(entry.saveTimer);
    entry.saveTimer = window.setTimeout(async () => {
      entry.saveTimer = null;
      try {
        await decisionStore.save(entry.tool.id, {
          decisions: entry.decisions.decisions,
          suppressedRules: entry.decisions.suppressedRules,
        });
        entry.saveError = false;
      } catch (e) {
        entry.saveError = true;
      }
      renderDecisionLine(entry);
    }, SAVE_DELAY);
  }

  async function loadDecisions(entry) {
    if (!decisionStore || typeof decisionStore.load !== 'function') return;
    try {
      const stored = await decisionStore.load(entry.tool.id);
      if (!stored) return;
      entry.decisions = {
        decisions: stored.decisions && typeof stored.decisions === 'object' ? stored.decisions : {},
        suppressedRules: stored.suppressedRules && typeof stored.suppressedRules === 'object'
          ? stored.suppressedRules
          : {},
      };
      entry.saveError = false;
    } catch (e) {
      entry.saveError = true;
    }
    renderChips(entry);
    renderRows(entry);
    renderDecisionLine(entry);
  }

  function applyResult(entry, result) {
    entry.running = false;
    entry.cancelToken += 1;
    if (entry.timer) {
      window.clearInterval(entry.timer);
      entry.timer = null;
    }

    if (!result || result.ok !== true) {
      setState(entry, 'failed', (result && result.error) || 'Failed');
      entry.rows = [];
      entry.resultAt = null;
      entry.resultUrl = null;
      renderChips(entry);
      renderRows(entry);
      renderMeta(entry);
      renderDecisionLine(entry);
      updateFoot();
      return;
    }

    const view = VIEWS[entry.tool.id] || defaultView;
    const viewResult = view(result) || { summary: 'Done', rows: [] };
    const rowsIn = Array.isArray(viewResult.rows) ? viewResult.rows : [];

    // Identity is attached here, once, so every tool's decisions survive a
    // re-run. Tools that supply their own key parts (tranche 3) win.
    entry.rows = rowsIn.map((row) => {
      if (!row.finding) return { ...row, key: `${entry.tool.id}:${row.id}`, rule: entry.tool.id };
      const finding = withKey(entry.tool.id, row.finding);
      return { ...row, finding, key: finding.key, rule: finding.rule };
    });
    entry.filter = 'all';
    entry.note = viewResult.note || '';
    if (Number(result.ignored) > 0) {
      entry.note = [entry.note, `${result.ignored} ignored by the canvas list`]
        .filter(Boolean)
        .join(' \u00b7 ');
    }
    entry.resultAt = new Date();
    entry.resultUrl = window.location.href;

    setState(entry, 'done', viewResult.summary || 'Done');
    renderMeta(entry);
    entry.noteEl.textContent = entry.note;
    entry.noteEl.hidden = !entry.note;
    renderChips(entry);
    renderRows(entry);
    renderDecisionLine(entry);
    updateFoot();
    void loadDecisions(entry);
  }

  async function start(entry, input) {
    if (entry.running || typeof runTool !== 'function') return;
    entry.running = true;
    entry.cancelToken += 1;
    const token = entry.cancelToken;
    const startedAt = Date.now();
    entry.filter = 'all';
    entry.rows = [];
    entry.note = '';
    entry.reviewing = false;
    entry.queue = { currentKey: null, currentEl: null };
    entry.noteEl.textContent = '';
    entry.noteEl.hidden = true;
    entry.decisionText.textContent = '';
    renderChips(entry);
    entry.rowsEl.textContent = '';
    entry.rowsEl.hidden = true;
    entry.meta.textContent = '';
    if (entry.reviewButton) entry.reviewButton.hidden = true;

    setState(entry, 'running', 'Running\u2026 0s');
    entry.timer = window.setInterval(() => {
      if (!entry.running) return;
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      entry.state.textContent = `Running\u2026 ${seconds}s`;
    }, 500);

    try {
      const result = await runTool(entry.tool.id, input);
      if (entry.cancelToken !== token) return; // cancelled or superseded
      applyResult(entry, result);
    } catch (e) {
      if (entry.cancelToken !== token) return;
      entry.running = false;
      if (entry.timer) {
        window.clearInterval(entry.timer);
        entry.timer = null;
      }
      setState(entry, 'failed', 'Failed');
      entry.rows = [];
      renderChips(entry);
      entry.rowsEl.textContent = '';
      entry.rowsEl.hidden = true;
      entry.details.hidden = true;
      entry.noteEl.hidden = true;
      entry.state.title = String((e && e.message) || e);
      renderDecisionLine(entry);
      updateFoot();
    }
  }

  function cancel(entry) {
    if (!entry.running) return;
    entry.running = false;
    entry.cancelToken += 1;
    if (entry.timer) {
      window.clearInterval(entry.timer);
      entry.timer = null;
    }
    setState(entry, 'cancelled', 'Cancelled');
    entry.state.title = 'The scan may still finish in the background; its result is ignored.';
    updateFoot();
  }

  Array.from(QA_TOOLS)
    .sort((a, b) => a.name.localeCompare(b.name))
    .forEach((tool) => {
      const row = document.createElement('div');
      row.dataset.qaRow = tool.id;
      row.style.cssText = 'padding:6px 10px;border-bottom:1px solid #fafbfc;';

      const line = document.createElement('div');
      line.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';

      const name = document.createElement('span');
      name.dataset.qaName = tool.id;
      name.textContent = tool.name;

      const right = document.createElement('span');
      right.style.cssText = 'display:flex;align-items:center;gap:6px;flex:0 0 auto;';

      const state = document.createElement('span');
      state.dataset.qaState = tool.id;
      state.textContent = 'Not run';
      state.dataset.qaKind = 'not-run';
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

      let cancelButton = null;
      if (tool.implemented) {
        cancelButton = document.createElement('button');
        cancelButton.type = 'button';
        cancelButton.dataset.qaCancel = tool.id;
        cancelButton.textContent = 'Cancel';
        cancelButton.hidden = true;
        cancelButton.style.cssText = 'padding:2px 8px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#42526e;font:inherit;font-size:11px;cursor:pointer;';
        right.appendChild(cancelButton);
      }

      line.appendChild(name);
      line.appendChild(right);

      const meta = document.createElement('div');
      meta.dataset.qaMeta = tool.id;
      meta.style.cssText = 'font-size:10px;color:#6b778c;line-height:1.3;';

      const details = document.createElement('div');
      details.dataset.qaDetails = tool.id;
      details.style.cssText = 'display:none;margin-top:4px;font-size:11px;color:#42526e;';
      details.hidden = true;

      const noteEl = document.createElement('div');
      noteEl.dataset.qaNote = tool.id;
      noteEl.style.cssText = 'padding:2px 0;color:#974f0c;';
      noteEl.hidden = true;

      const decisionLine = document.createElement('div');
      decisionLine.dataset.qaDecisions = tool.id;
      decisionLine.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:2px 0 4px;color:#6b778c;';

      const decisionText = document.createElement('span');
      decisionText.style.cssText = 'font-size:10px;';

      const unmute = document.createElement('span');
      unmute.dataset.qaUnmutes = tool.id;
      unmute.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;';
      unmute.hidden = true;

      const prompt = document.createElement('span');
      prompt.dataset.qaIgnorePrompt = tool.id;
      prompt.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:4px;';
      prompt.hidden = true;

      const reviewButton = document.createElement('button');
      reviewButton.type = 'button';
      reviewButton.dataset.qaReview = tool.id;
      reviewButton.hidden = true;
      reviewButton.style.cssText = 'padding:1px 7px;border:1px solid #0052cc;border-radius:10px;background:#fff;color:#0052cc;font:inherit;font-size:10px;font-weight:600;cursor:pointer;';
      reviewButton.addEventListener('click', (event) => {
        event.stopPropagation();
        if (entry.reviewing) stopReview(entry);
        else startReview(entry);
      });

      const filters = document.createElement('div');
      filters.dataset.qaFilters = tool.id;
      filters.style.cssText = 'display:flex;flex-wrap:wrap;padding:2px 0 4px;';
      filters.hidden = true;

      const rowsEl = document.createElement('div');
      rowsEl.dataset.qaRows = tool.id;
      rowsEl.style.cssText = 'max-height:220px;overflow:auto;';

      details.appendChild(noteEl);
      details.appendChild(decisionLine);
      details.appendChild(filters);
      details.appendChild(rowsEl);

      row.appendChild(line);
      row.appendChild(meta);

      const entry = {
        tool,
        row,
        state,
        meta,
        details,
        noteEl,
        decisionLine,
        decisionText,
        unmute,
        prompt,
        reviewButton,
        filters,
        rowsEl,
        running: false,
        cancelToken: 0,
        timer: null,
        rows: [],
        filter: 'all',
        note: '',
        kind: 'not-run',
        resultAt: null,
        resultUrl: null,
        runButton,
        cancelButton,
        decisions: emptyDecisions(),
        saveTimer: null,
        saveError: false,
        reviewing: false,
        queue: { currentKey: null, currentEl: null },
        accountId: null,
        stetCounts: new Map(),
        dismissedIgnore: new Set(),
        promptTerm: null,
      };

      decisionLine.appendChild(decisionText);
      decisionLine.appendChild(reviewButton);
      decisionLine.appendChild(unmute);
      decisionLine.appendChild(prompt);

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

      if (runButton) {
        runButton.addEventListener('click', (event) => {
          event.stopPropagation();
          start(entry);
        });
      }
      if (cancelButton) {
        cancelButton.addEventListener('click', (event) => {
          event.stopPropagation();
          cancel(entry);
        });
      }

      // Results are collapsed by default; clicking the row reveals them.
      row.addEventListener('click', (event) => {
        if (event.target && event.target.closest && event.target.closest('button, textarea')) return;
        if (details.hidden && entry.rows.length === 0 && !entry.note) return;
        details.hidden = !details.hidden;
      });

      list.appendChild(row);
      rows.set(tool.id, entry);
    });

  panel.appendChild(head);
  panel.appendChild(list);
  panel.appendChild(raiseBar);
  panel.appendChild(foot);
  panel.appendChild(grip);
  host.appendChild(button);
  host.appendChild(panel);

  let open = false;
  function setOpen(value) {
    open = Boolean(value);
    panel.style.display = open ? 'flex' : 'none';
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) panel.style.width = `${Number(panel.dataset.qaWidth)}px`;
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
    width: () => Number(panel.dataset.qaWidth),
    setIgnored,
    setProjects(list, selected) {
      projects = Array.isArray(list) ? list.filter((key) => typeof key === 'string' && key) : [];
      defaultProject = selected || projects[0] || null;
    },
    // The session identifies the reviewer; decisions are stamped with it.
    setAccount(accountId) {
      Array.from(rows.values()).forEach((entry) => {
        entry.accountId = accountId || null;
      });
    },
    destroy() {
      Array.from(rows.values()).forEach((entry) => {
        if (entry.timer) window.clearInterval(entry.timer);
        if (entry.saveTimer) window.clearTimeout(entry.saveTimer);
      });
      button.remove();
      panel.remove();
    },
  };
}

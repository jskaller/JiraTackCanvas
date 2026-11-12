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
import { createTextPreview } from './textPreview.js';
import { createSelectionTracker } from './selectionTracker.js';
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
  { id: 'copy-diff', name: 'Copy diff', implemented: true },
  { id: 'hygiene', name: 'Page hygiene', implemented: true },
  { id: 'missing-assets', name: 'Missing assets', implemented: true },
  { id: 'status', name: 'Status automation' },
];

const FONT = 'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
const SHADOW = 'box-shadow:0 8px 24px rgba(9,30,66,.28);';

/** D51: open at 480, clamp 320–90vw, remembered per browser. */
const WIDTH = { min: 320, max: 1200, start: 480, step: 20, key: 'jiratack:qaWidth' };

/** Wide enough for a two-column diff without swallowing the page. */
function maxWidth() {
  return Math.max(WIDTH.min, Math.min(WIDTH.max, Math.round(window.innerWidth * 0.9)));
}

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

/** Word-diff segments, spaced, keeping one side of the change. */
function segmentsWithSpaces(segments, include) {
  const out = [];
  (segments || []).forEach((segment) => {
    if (segment.type !== 'same' && segment.type !== include) return;
    if (out.length > 0) out.push({ text: ' ', kind: 'same' });
    out.push({ text: segment.text, kind: segment.type });
  });
  return out;
}

/** Current sentence and proposed sentence, each with its changed words marked. */
function diffLines(finding) {
  const segments = (finding && finding.evidence && finding.evidence.segments) || [];
  if (!Array.isArray(segments) || segments.length === 0) return null;
  const current = segmentsWithSpaces(segments, 'removed');
  const proposed = segmentsWithSpaces(segments, 'added');
  const lines = [];
  if (current.length > 0) lines.push({ kind: 'current', segments: current });
  if (proposed.length > 0) lines.push({ kind: 'proposed', segments: proposed });
  return lines.length > 0 ? lines : null;
}

/** Plain text for filters, titles and accessibility. */
function diffRowText(finding) {
  const evidence = (finding && finding.evidence) || {};
  const actual = String(evidence.actual || '');
  const expected = String(evidence.expected || '');
  if (actual && expected) return `${actual} \u2192 ${expected}`;
  return actual || expected || String((finding && finding.message) || '');
}

/**
 * A tool may offer an on-page view of a row. The registry mirrors VIEWS: a new
 * previewable tool is one entry, never an edit to the renderer.
 */
const PREVIEWS = {
  'copy-diff': (row) => {
    if (!row || !row.rawActual) return null;
    const evidence = (row.finding && row.finding.evidence) || {};
    if (!evidence.expected) return null;
    return {
      text: row.rawActual,
      // Without an anchor the preview falls back to searching the page for the
      // sentence, so a row is not dropped just because its node path went stale.
      anchor: row.anchor || null,
      replacement: evidence.expected,
      // Word-level marks when the row has them; the whole sentence is only the
      // fallback for a row with no segments.
      segments: Array.isArray(evidence.segments) ? evidence.segments : null,
    };
  },
};

/**
 * The reference-text control, shared by diff check and copy doc review.
 *
 * A textarea, because a paste is multi-line and a single-line prompt destroys
 * the selection on the way back. A file picker covers "the copy deck is a .txt".
 */
function createReferenceField({ placeholder } = {}) {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;';

  const area = document.createElement('textarea');
  area.placeholder = placeholder || 'Paste the reference text';
  area.rows = 6;
  area.style.cssText = 'width:100%;box-sizing:border-box;padding:5px 6px;border:1px solid #dfe1e6;border-radius:4px;background:#fff;color:#172b4d;font:inherit;font-size:11px;line-height:1.45;min-height:132px;resize:vertical;';
  area.addEventListener('click', (event) => event.stopPropagation());
  area.addEventListener('keydown', (event) => event.stopPropagation());

  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;align-items:center;gap:6px;';

  const file = document.createElement('input');
  file.type = 'file';
  file.accept = '.txt,.md,text/plain,text/markdown';
  file.hidden = true;

  const pick = document.createElement('button');
  pick.type = 'button';
  pick.textContent = 'Load .txt / .md';
  pick.style.cssText = 'padding:1px 6px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#42526e;font:inherit;font-size:10px;cursor:pointer;';

  const count = document.createElement('span');
  count.style.cssText = 'font-size:10px;color:#6b778c;';

  function words() {
    return area.value.trim() ? area.value.trim().split(/\s+/).length : 0;
  }

  function updateCount() {
    const total = words();
    count.textContent = total === 1 ? '1 word' : `${total} words`;
  }

  pick.addEventListener('click', (event) => {
    event.stopPropagation();
    file.click();
  });

  file.addEventListener('change', () => {
    const picked = file.files && file.files[0];
    if (!picked) return;
    const reader = new FileReader();
    reader.onload = () => {
      area.value = String(reader.result || '');
      updateCount();
    };
    reader.readAsText(picked);
    file.value = '';
  });

  area.addEventListener('input', updateCount);

  actions.appendChild(pick);
  actions.appendChild(file);
  actions.appendChild(count);
  wrap.appendChild(area);
  wrap.appendChild(actions);
  updateCount();

  return {
    element: wrap,
    area,
    value: () => area.value,
    clear() {
      area.value = '';
      updateCount();
    },
  };
}

function shortLabel(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= 42) return text;
  return `${text.slice(0, 41).trimEnd()}\u2026`;
}

/**
 * Diff check's input: a target chip, a reference field, and a comparison list.
 *
 * A comparison is an input, not a run. "+" commits one; Run commits whatever is
 * open and diffs the whole list, so several comparisons on one page land in the
 * same result set and therefore the same ticket.
 */
function createDiffComposer({ entry, getTracker, ticketUrl }) {
  const ticketHref = typeof ticketUrl === 'function' ? ticketUrl : () => '#';
  const root = document.createElement('div');
  root.dataset.qaDiff = entry.tool.id;
  root.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-top:6px;';

  const comparisons = [];
  const counts = new Map();
  let counter = 0;
  // Tickets this page has already been raised to, for the "attach an existing
  // ticket" control after a reload.
  let pageTickets = [];

  const list = document.createElement('div');
  list.dataset.qaDiffList = 'true';
  list.style.cssText = 'display:flex;flex-direction:column;gap:3px;';

  const chipRow = document.createElement('div');
  chipRow.style.cssText = 'display:flex;align-items:center;gap:6px;';

  const chip = document.createElement('span');
  chip.dataset.qaDiffTarget = 'true';
  chip.setAttribute('role', 'status');
  chip.setAttribute('aria-live', 'polite');
  chip.style.cssText = 'flex:1 1 auto;min-width:0;padding:3px 6px;border:1px dashed #dfe1e6;border-radius:3px;background:#fafbfc;color:#42526e;font:inherit;font-size:10px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

  const clearChip = document.createElement('button');
  clearChip.type = 'button';
  clearChip.dataset.qaDiffClear = 'true';
  clearChip.textContent = '\u00d7';
  clearChip.title = 'Clear the target';
  clearChip.hidden = true;
  clearChip.style.cssText = 'padding:1px 6px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#42526e;font:inherit;font-size:10px;cursor:pointer;';

  chipRow.appendChild(chip);
  chipRow.appendChild(clearChip);

  const field = createReferenceField({ placeholder: 'Paste the reference document, or the expected copy for this passage' });

  const add = document.createElement('button');
  add.type = 'button';
  add.dataset.qaDiffAdd = 'true';
  add.textContent = '+ Add comparison';
  add.style.cssText = 'align-self:flex-start;padding:2px 8px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#172b4d;font:inherit;font-size:11px;cursor:pointer;';

  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:10px;color:#6b778c;';

  const caption = document.createElement('div');
  caption.textContent = 'Run diffs every comparison into one result set.';
  caption.style.cssText = 'font-size:10px;color:#6b778c;';

  let unsubscribe = () => {};

  function currentTarget() {
    const tracker = typeof getTracker === 'function' ? getTracker() : null;
    return tracker ? tracker.current() : null;
  }

  function renderChip() {
    const target = currentTarget();
    if (!target) {
      chip.textContent = 'Whole page \u2014 or select text to narrow it';
      chip.style.color = '#6b778c';
      clearChip.hidden = true;
      return;
    }
    const words = target.text.split(/\s+/).filter(Boolean).length;
    chip.textContent = `\u201c${shortLabel(target.text)}\u201d \u00b7 ${words} words`;
    chip.title = target.text;
    chip.style.color = '#172b4d';
    clearChip.hidden = false;
  }

  function renderList() {
    list.textContent = '';
    comparisons.forEach((comparison) => {
      const row = document.createElement('div');
      row.dataset.qaDiffComparison = comparison.id;
      row.style.cssText = 'display:flex;align-items:center;gap:6px;';

      const label = document.createElement('span');
      label.textContent = `\u201c${comparison.label}\u201d`;
      label.title = comparison.target ? comparison.target.text : 'Whole page';
      label.style.cssText = 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;color:#42526e;';

      const count = document.createElement('span');
      const result = counts.get(comparison.id);
      count.textContent = result
        ? (result.status === 'failed'
          ? 'failed'
          : `${result.count} ${result.count === 1 ? 'difference' : 'differences'}`)
        : 'not run';
      count.style.cssText = `flex:0 0 auto;font-size:10px;color:${result && result.status === 'failed' ? '#bf2600' : '#6b778c'};`;

      // The ticket this comparison updates, or a way to attach one after a
      // reload (comparisons are page-session state, so the link is not).
      const ticket = document.createElement('span');
      ticket.dataset.qaDiffTicket = comparison.id;
      ticket.style.cssText = 'flex:0 0 auto;font-size:10px;';
      if (comparison.ticketKey) {
        const link = document.createElement('a');
        link.href = ticketHref(comparison.ticketKey);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = comparison.ticketKey;
        link.title = 'Open this ticket in Jira';
        link.style.cssText = 'color:#0052cc;text-decoration:none;font-weight:600;';
        ticket.appendChild(link);
      } else {
        const attachable = pageTickets.filter((item) => item.tool === entry.tool.id);
        if (attachable.length > 0) {
          const select = document.createElement('select');
          select.dataset.qaDiffLink = comparison.id;
          select.title = 'Update an existing ticket instead of creating one';
          select.style.cssText = 'padding:0 2px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#42526e;font:inherit;font-size:10px;';
          const fresh = document.createElement('option');
          fresh.value = '';
          fresh.textContent = 'New ticket';
          select.appendChild(fresh);
          attachable.forEach((item) => {
            const option = document.createElement('option');
            option.value = item.key;
            option.textContent = item.key;
            select.appendChild(option);
          });
          select.addEventListener('change', (event) => {
            event.stopPropagation();
            comparison.ticketKey = select.value || null;
            renderList();
          });
          ticket.appendChild(select);
        }
      }

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.dataset.qaDiffRemove = comparison.id;
      remove.textContent = '\u00d7';
      remove.title = 'Remove this comparison';
      remove.style.cssText = 'padding:0 5px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#42526e;font:inherit;font-size:10px;cursor:pointer;';
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        const at = comparisons.findIndex((candidate) => candidate.id === comparison.id);
        if (at !== -1) comparisons.splice(at, 1);
        counts.delete(comparison.id);
        renderList();
      });

      row.appendChild(label);
      row.appendChild(count);
      row.appendChild(ticket);
      row.appendChild(remove);
      list.appendChild(row);
    });
    list.hidden = comparisons.length === 0;
  }

  function commit() {
    const target = currentTarget();
    const reference = field.value().trim();
    if (!reference) return false;
    counter += 1;
    comparisons.push({
      id: `c${counter}`,
      label: target ? shortLabel(target.text) : 'Whole page',
      target: target
        ? { text: target.text, range: target.range, anchor: target.anchor }
        : null,
      reference,
    });
    field.clear();
    const tracker = typeof getTracker === 'function' ? getTracker() : null;
    // Drop the native selection too, or a pending `selectionchange` can put the
    // just-committed passage straight back into the chip.
    try {
      if (window.getSelection) window.getSelection().removeAllRanges();
    } catch (e) {
      // Nothing to clear.
    }
    if (tracker) tracker.clear();
    renderChip();
    renderList();
    return true;
  }

  add.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!commit()) {
      hint.textContent = 'Paste the expected copy first.';
      return;
    }
    hint.textContent = '';
  });

  clearChip.addEventListener('click', (event) => {
    event.stopPropagation();
    const tracker = typeof getTracker === 'function' ? getTracker() : null;
    if (tracker) tracker.clear();
    renderChip();
  });

  // The composer is content, not a header: clicking inside it must not collapse
  // the tool row.
  root.addEventListener('click', (event) => event.stopPropagation());

  root.appendChild(list);
  root.appendChild(chipRow);
  root.appendChild(field.element);
  root.appendChild(add);
  root.appendChild(caption);
  root.appendChild(hint);
  renderList();
  renderChip();

  return {
    element: root,
    isStaging: () => Boolean(currentTarget()),
    comparisons: () => comparisons.map((comparison) => ({
      id: comparison.id,
      label: comparison.label,
      ticketKey: comparison.ticketKey || null,
    })),
    setTicket(workRef, key) {
      const comparison = comparisons.find((item) => item.id === workRef);
      if (comparison) comparison.ticketKey = key || null;
      renderList();
    },
    setTickets(tickets) {
      pageTickets = Array.isArray(tickets) ? tickets : [];
      // Attach by label: re-adding the same document after a reload finds the
      // ticket it was raised to before.
      comparisons.forEach((comparison) => {
        if (comparison.ticketKey) return;
        const match = pageTickets.find((item) => (
          item.tool === entry.tool.id && item.label === comparison.label
        ));
        if (match) comparison.ticketKey = match.key;
      });
      renderList();
    },
    collect() {
      commit();
      return {
        comparisons: comparisons.map((comparison) => ({
          id: comparison.id,
          label: comparison.label,
          target: comparison.target,
          reference: comparison.reference,
        })),
      };
    },
    onResult(result) {
      counts.clear();
      (result && Array.isArray(result.comparisons) ? result.comparisons : []).forEach((entryResult) => {
        counts.set(entryResult.id, entryResult);
      });
      renderList();
    },
    subscribe() {
      const tracker = typeof getTracker === 'function' ? getTracker() : null;
      if (tracker) unsubscribe = tracker.subscribe(renderChip);
    },
    destroy() {
      unsubscribe();
    },
  };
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
  'copy-diff': (result) => {
    const previews = (result && result.previews) || {};
    return {
      summary: summariseDiff(result),
      note: (result && result.note) || '',
      rows: ((result && result.findings) || []).map((finding, index) => {
        const preview = previews[finding.key] || null;
        const section = (finding && finding.evidence && finding.evidence.section) || '';
        return {
          id: `d${index}`,
          text: diffRowText(finding),
          status: severityOf(finding),
          finding,
          group: section,
          lines: diffLines(finding),
          anchor: preview ? preview.anchor : null,
          rawActual: preview ? preview.rawActual : '',
        };
      }),
    };
  },
  spelling: plainView(summariseSpelling, (finding) => `${finding.message} \u2014 ${finding.target}`),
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
    if (Number.isFinite(raw) && raw >= WIDTH.min && raw <= maxWidth()) return Math.round(raw);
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

export function createQaLauncher({
  host,
  runTool,
  onRaise,
  onRaiseGroup,
  decisions,
  canDecide,
  ticketUrl,
  loadProjects,
} = {}) {
  if (!host) return null;

  // A ticket key is only useful as a link; the host supplies the Jira base.
  const ticketHref = typeof ticketUrl === 'function' ? ticketUrl : () => '#';

  const decisionStore = decisions && typeof decisions === 'object' ? decisions : null;
  const canKeep = () => (typeof canDecide === 'function' ? canDecide() !== false : true);

  // Its own preview instance: the compose form owns the other one, and a shared
  // show()/hide() pair would let the two previews cancel each other.
  const preview = createTextPreview();

  let selectionTracker = null;
  function getTracker() {
    if (!selectionTracker) selectionTracker = createSelectionTracker();
    return selectionTracker;
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'jiratack-qa-launcher';
  button.textContent = 'QA';
  button.title = 'QA tools';
  button.setAttribute('aria-expanded', 'false');
  // Lower right, clear of the body column: a reviewer reading the page should
  // not have to look past JiraTack's own chrome.
  button.style.cssText = `position:fixed;right:16px;bottom:44px;z-index:2147483647;padding:5px 10px;border:1px solid #dfe1e6;border-radius:6px;background:#fff;color:#172b4d;color-scheme:light;${FONT}font-weight:700;cursor:pointer;pointer-events:auto;box-shadow:0 2px 8px rgba(9,30,66,.2);`;

  function placeLauncher() {
    let offset = 16;
    const sidebar = document.getElementById('jiratack-sidebar');
    if (sidebar) {
      const rect = sidebar.getBoundingClientRect();
      if (rect.width > 0 && rect.left > 0) {
        offset = Math.max(16, Math.round(window.innerWidth - rect.left + 16));
      }
    }
    button.style.right = `${offset}px`;
    button.style.left = 'auto';
  }

  const panel = document.createElement('div');
  panel.id = 'jiratack-qa-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'QA tools');
  panel.dataset.qaWidth = String(readWidth());
  panel.style.cssText = `position:fixed;left:8px;bottom:80px;z-index:2147483647;width:${readWidth()}px;max-width:calc(100vw - 16px);max-height:calc(100vh - 100px);display:none;flex-direction:column;border:1px solid #dfe1e6;border-radius:8px;background:#fff;color:#172b4d;color-scheme:light;${FONT}${SHADOW}pointer-events:auto;`;

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid #f4f5f7;font-weight:700;';
  head.appendChild(document.createTextNode('QA tools'));

  const widthLabel = document.createElement('span');
  widthLabel.dataset.qaWidthLabel = 'true';
  widthLabel.textContent = `${readWidth()} px`;
  widthLabel.style.cssText = 'margin-left:auto;margin-right:8px;color:#6b778c;font-size:10px;font-weight:400;';

  const wide = document.createElement('button');
  wide.type = 'button';
  wide.dataset.qaWide = 'true';
  wide.textContent = 'Wide';
  wide.title = 'Widen for a side-by-side diff';
  wide.style.cssText = 'margin-right:8px;padding:1px 6px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#42526e;font:inherit;font-size:10px;font-weight:400;cursor:pointer;';

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '\u00d7';
  close.setAttribute('aria-label', 'Close QA tools');
  close.style.cssText = 'border:none;background:transparent;color:#42526e;font:inherit;font-size:16px;line-height:1;cursor:pointer;';

  head.appendChild(widthLabel);
  head.appendChild(wide);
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

  const epicLine = document.createElement('span');
  epicLine.dataset.qaEpic = 'true';
  epicLine.style.cssText = 'margin-left:8px;font-size:10px;';
  epicLine.hidden = true;
  foot.appendChild(epicLine);

  foot.appendChild(entryFootButton);

  const rows = new Map();

  /**
   * Per-tool input controls, parallel to VIEWS (and to PREVIEWS).
   *
   * `collect()` returns whatever shape the tool's run expects. A tool without an
   * entry runs with no input, which is every scan.
   */
  const INPUTS = {
    'copy-diff': (entry) => {
      const composer = createDiffComposer({ entry, getTracker, ticketUrl: ticketHref });
      composer.element.dataset.qaInput = entry.tool.id;
      composer.subscribe();
      return composer;
    },
  };

  // Q17: the canvas ignore list is shared config, loaded by the host.
  let ignoredItems = [];
  let ignoredSet = new Set();
  let projects = [];
  let projectsSnapshot = [];
  let projectsLive = null;
  let defaultProject = null;
  let projectsMintedAt = null;
  let raising = false;
  let epicKey = null;
  let updateExistingEl = null;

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

  let restoreWidth = readWidth();

  function setWidth(next, persist) {
    const clamped = Math.max(WIDTH.min, Math.min(maxWidth(), Math.round(next)));
    panel.style.width = `${clamped}px`;
    panel.dataset.qaWidth = String(clamped);
    widthLabel.textContent = `${clamped} px`;
    grip.setAttribute('aria-valuemax', String(maxWidth()));
    grip.setAttribute('aria-valuenow', String(clamped));
    wide.textContent = clamped >= maxWidth() - 1 ? 'Restore' : 'Wide';
    if (persist) storeWidth(clamped);
    return clamped;
  }

  wide.addEventListener('click', () => {
    const current = Number(panel.dataset.qaWidth);
    if (current >= maxWidth() - 1) {
      setWidth(restoreWidth, true);
      return;
    }
    restoreWidth = current;
    // The maximised width is not persisted: reopening at 90vw would leave no
    // page to review on the next visit.
    setWidth(maxWidth(), false);
  });

  // --- resize grip (D51) ---------------------------------------------------
  const grip = document.createElement('div');
  grip.dataset.qaGrip = 'true';
  grip.tabIndex = 0;
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'vertical');
  grip.setAttribute('aria-label', 'Resize QA tools');
  grip.setAttribute('aria-valuemin', String(WIDTH.min));
  grip.setAttribute('aria-valuemax', String(maxWidth()));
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
    else if (event.key === 'End') next = maxWidth();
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

    button.textContent = totals.kept > 0 ? `QA \u00b7 ${totals.kept}` : 'QA';
    button.title = totals.kept > 0 ? `QA tools \u00b7 ${totals.kept} to add` : 'QA tools';

    if (entryFootButton) {
      entryFootButton.hidden = totals.kept === 0 || !canKeep();
      const noun = totals.kept === 1 ? 'finding' : 'findings';
      entryFootButton.textContent = `Add ${totals.kept} ${noun} to Jira`;
    }
  }

  /**
   * The picker shows what Jira offers this user now when the extension can ask
   * it, and the connection's snapshot otherwise. `projectsLive` being set is
   * also what tells the dialog it no longer needs the reconnect hint.
   */
  function applyProjects() {
    projects = projectsLive && projectsLive.length > 0 ? projectsLive.slice() : projectsSnapshot.slice();
    if (!projects.includes(defaultProject)) defaultProject = projects[0] || null;
  }

  function refreshProjects() {
    if (typeof loadProjects !== 'function') return;
    loadProjects()
      .then((list) => {
        if (!Array.isArray(list) || list.length === 0) return;
        projectsLive = list;
        applyProjects();
        // The bar may already be open; rebuild it with the live list.
        if (!raiseBar.hidden) openRaiseBar();
        console.log(`[JiraTack] QA projects (live): ${projects.join(', ')}`);
      })
      .catch(() => {
        // Keep the snapshot; the dialog says where it came from.
      });
  }

  function renderTicketLinks() {
    Array.from(rows.values()).forEach((entry) => {
      if (!entry.ticketLink) return;
      const show = Boolean(entry.ticketKey) && entry.tool.id !== 'copy-diff';
      entry.ticketLink.hidden = !show;
      entry.ticketLink.textContent = show ? entry.ticketKey : '';
      if (show) {
        entry.ticketLink.href = ticketHref(entry.ticketKey);
        entry.ticketLink.title = 'Open this ticket in Jira';
      }
    });
  }

  function renderEpicLine() {
    epicLine.textContent = '';
    epicLine.hidden = !epicKey;
    if (!epicKey) return;
    const link = document.createElement('a');
    link.href = ticketHref(epicKey);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `Epic ${epicKey}`;
    link.title = 'Open the QA epic in Jira';
    link.style.cssText = 'color:#0052cc;text-decoration:none;';
    epicLine.appendChild(link);
  }

  // --- raise as QA group (2c) ---------------------------------------------
  function viewportCentrePosition() {
    const width = Math.max(1, document.documentElement.scrollWidth || window.innerWidth);
    const height = Math.max(1, document.documentElement.scrollHeight || window.innerHeight);
    const x = window.scrollX + window.innerWidth / 2;
    const y = window.scrollY + window.innerHeight / 2;
    return `${((x / width) * 100).toFixed(1)},${((y / height) * 100).toFixed(1)}`;
  }

  /**
   * One work item per comparison for copy diff, one per tool otherwise. Each
   * carries the ticket it updates, when the panel knows one and the reviewer
   * left "update existing" ticked.
   */
  function raisePayload(projectKey) {
    const updateExisting = updateExistingEl ? updateExistingEl.checked : true;
    const work = [];

    Array.from(rows.values()).forEach((entry) => {
      const kept = keptRowsOf(entry);
      const accepted = (entry.rows || []).filter((row) => kindOf(entry, row) === DECISION.STET).length;

      if (entry.tool.id === 'copy-diff'
        && entry.input
        && typeof entry.input.comparisons === 'function') {
        entry.input.comparisons().forEach((comparison) => {
          const rowsFor = kept.filter((row) => (
            row.finding
            && row.finding.evidence
            && row.finding.evidence.comparison === comparison.id
          ));
          if (rowsFor.length === 0 && !comparison.ticketKey) return;
          work.push({
            workRef: comparison.id,
            tool: entry.tool.id,
            toolName: entry.tool.name,
            label: comparison.label,
            status: rowsFor.length > 0 ? 'raised' : 'clean',
            raised: rowsFor.length,
            accepted: 0,
            updateKey: updateExisting ? (comparison.ticketKey || null) : null,
            findings: rowsFor.map((row) => row.finding).filter(Boolean),
          });
        });
        return;
      }

      const ran = entry.kind === 'done' || entry.kind === 'failed';
      const status = ran
        ? (entry.kind === 'failed' ? 'failed' : (kept.length > 0 ? 'raised' : 'clean'))
        : 'not-run';
      if (kept.length === 0 && !entry.ticketKey) return;
      work.push({
        workRef: entry.tool.id,
        tool: entry.tool.id,
        toolName: entry.tool.name,
        label: '',
        status,
        raised: kept.length,
        accepted,
        updateKey: updateExisting ? (entry.ticketKey || null) : null,
        findings: kept.map((row) => row.finding).filter(Boolean),
      });
    });

    return { projectKey, pinPosition: viewportCentrePosition(), work };
  }

  async function submitRaise(projectKey) {
    if (raising || typeof onRaiseGroup !== 'function') return;
    Array.from(rows.values()).forEach(hidePreview);
    raising = true;
    raiseBar.textContent = '';

    const status = document.createElement('div');
    status.dataset.qaRaiseStatus = 'true';
    status.textContent = 'Creating the ticket\u2026';
    status.style.cssText = 'font-size:11px;color:#42526e;';
    raiseBar.appendChild(status);

    try {
      const result = await onRaiseGroup(raisePayload(projectKey));
      const epic = result && result.epic;
      const tasks = (result && result.tasks) || [];
      const failed = (result && result.failed) || [];

      // The response is the only place the panel learns the ticket keys.
      tasks.forEach((task) => {
        if (!task.key) return;
        if (task.tool === 'copy-diff' && task.workRef) {
          const entry = rows.get('copy-diff');
          if (entry && entry.input && typeof entry.input.setTicket === 'function') {
            entry.input.setTicket(task.workRef, task.key);
          }
          return;
        }
        const entry = rows.get(task.tool);
        if (entry) entry.ticketKey = task.key;
      });
      if (epic && epic.key) {
        epicKey = epic.key;
        renderEpicLine();
      }
      renderTicketLinks();

      const created = tasks.filter((task) => task.created).length;
      const updated = tasks.filter((task) => task.updated).length;
      status.dataset.qaRaiseStatus = 'done';
      status.style.color = '#064';
      status.textContent = `${created} created · ${updated} updated`;
      if (epic && epic.key) {
        status.appendChild(document.createTextNode(' · '));
        const link = document.createElement('a');
        link.href = ticketHref(epic.key);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = epic.key;
        link.style.cssText = 'font-size:11px;color:#0052cc;';
        status.appendChild(link);
      }
      if (failed.length > 0) {
        const warning = document.createElement('div');
        warning.dataset.qaRaiseFailed = 'true';
        warning.textContent = `${failed.length} task${failed.length === 1 ? '' : 's'} failed: `
          + failed.map((item) => item.label || item.tool).join(', ');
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
    title.textContent = 'Add the kept findings to Jira';
    title.style.cssText = 'font-size:11px;font-weight:700;color:#172b4d;';

    // Update is the default when a work item already has a ticket; unticking
    // creates a fresh one. Items without a ticket always create.
    const hasAnyTicket = Array.from(rows.values()).some((entry) => {
      if (entry.tool.id === 'copy-diff'
        && entry.input
        && typeof entry.input.comparisons === 'function') {
        return entry.input.comparisons().some((comparison) => comparison.ticketKey);
      }
      return Boolean(entry.ticketKey);
    });
    const updateWrap = document.createElement('label');
    updateWrap.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11px;color:#42526e;';
    updateExistingEl = document.createElement('input');
    updateExistingEl.type = 'checkbox';
    updateExistingEl.dataset.qaUpdate = 'true';
    updateExistingEl.checked = hasAnyTicket;
    updateWrap.appendChild(updateExistingEl);
    updateWrap.appendChild(document.createTextNode('Update existing tickets where they exist'));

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

    // The project list is a snapshot taken when this browser connected. A space
    // created since then is invisible until the connection is refreshed, and
    // saying so beats silently omitting it.
    const projectHint = document.createElement('div');
    projectHint.dataset.qaProjectHint = 'true';
    const minted = projectsMintedAt
      ? new Date(projectsMintedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : 'an earlier session';
    projectHint.textContent = `Connection lists ${projects.length} project${projects.length === 1 ? '' : 's'} (from ${minted}). Missing one? Reconnect.`;
    projectHint.title = `Projects this browser can raise into, as resolved when the JiraTack connection was made (${minted}): ${projects.join(', ')}. A space created or shared since then needs a reconnect (dashboard: Connect this browser) or a freshly generated canvas link.`;
    projectHint.style.cssText = 'font-size:10px;color:#6b778c;';

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;';

    const submit = document.createElement('button');
    submit.type = 'button';
    submit.dataset.qaRaiseSubmit = 'true';
    submit.textContent = 'Add to Jira';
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
    raiseBar.appendChild(updateWrap);
    raiseBar.appendChild(field);
    if (projects.length > 0 && !projectsLive) raiseBar.appendChild(projectHint);
    raiseBar.appendChild(actions);
  }

  function kindOf(entry, row) {
    return decisionFor(entry.decisions, row.key);
  }

  function renderDecisionLine(entry) {
    if (entry.rows.length > 0 && !canKeep()) {
      entry.decisionText.textContent = 'Select a canvas to record decisions';
      entry.decisionLine.style.color = '#974f0c';
      if (entry.saveNote) entry.saveNote.textContent = '';
      if (entry.reviewButton) entry.reviewButton.hidden = true;
      renderMuted(entry);
      renderPrompt(entry);
      updateFoot();
      return;
    }
    const counts = tally((entry.rows || []).map((row) => ({ key: row.key, rule: row.rule })), entry.decisions);
    const parts = [`${counts.open} open`];
    if (counts.kept > 0) parts.push(`${counts.kept} to add`);
    if (counts.stet > 0) parts.push(`${counts.stet} left as is`);
    if (counts.suppressed > 0) parts.push(`${counts.suppressed} hidden by rule`);
    if (entry.saveError) parts.push('not saved');
    entry.decisionText.textContent = entry.rows.length > 0 ? parts.join(' \u00b7 ') : '';
    entry.decisionLine.style.color = entry.saveError ? '#bf2600' : '#6b778c';
    if (entry.saveNote) {
      entry.saveNote.textContent = entry.saveError
        ? `\u2014 ${entry.saveErrorMessage || 'the decision store refused it'}`
        : '';
    }
    entry.decisionText.title = entry.saveError ? entry.saveErrorMessage : '';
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
    const chips = [{ id: 'all', label: `All (${rowsTotal})` }]
      .concat(['error', 'warning', 'suggestion', 'info']
        .filter((status) => statuses[status] > 0)
        .map((status) => ({
          id: status,
          label: `${status === 'info' ? 'Unverified' : `${status[0].toUpperCase()}${status.slice(1)}s`} (${statuses[status]})`,
        })))
      .concat(decisions.kept > 0 ? [{ id: 'kept', label: `To add (${decisions.kept})` }] : [])
      .concat(decisions.stet > 0 ? [{ id: 'stet', label: `Left as is (${decisions.stet})` }] : [])
      .concat(decisions.open > 0 && decisions.open < rowsTotal
        ? [{ id: 'open', label: `Open (${decisions.open})` }]
        : []);

    // A bare row of counts reads as status text, not as controls.
    const prefix = document.createElement('span');
    prefix.textContent = 'Filter';
    prefix.title = 'Narrow the rows below';
    prefix.style.cssText = 'align-self:center;margin-right:6px;font-size:10px;color:#6b778c;';
    entry.filters.appendChild(prefix);

    chips.forEach((chip) => {
      const chipEl = document.createElement('button');
      chipEl.type = 'button';
      chipEl.dataset.qaFilter = `${entry.tool.id}:${chip.id}`;
      chipEl.textContent = chip.label;
      chipEl.title = chip.id === 'all' ? 'Show every finding' : `Show only: ${chip.label}`;
      const active = (entry.filter || 'all') === chip.id;
      chipEl.style.cssText = `margin:0 4px 4px 0;padding:1px 7px;border:1px solid ${active ? '#0052cc' : '#dfe1e6'};border-radius:10px;background:${active ? '#deebff' : '#fff'};color:${active ? '#0747a6' : '#42526e'};font:inherit;font-size:10px;cursor:pointer;`;
      chipEl.addEventListener('click', (event) => {
        event.stopPropagation();
        entry.filter = chip.id;
        renderChips(entry);
        renderRows(entry);
        if (entry.previewOn) showPreview(entry);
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
    else if (entry.previewOn) showPreview(entry);
  }

  // --- on-page preview -----------------------------------------------------
  /**
   * Rows the page may show. "Leave as is" is excluded: the reviewer has just
   * said the page is correct, so drawing a redline over it would contradict
   * the decision they made.
   */
  function previewableRows(entry) {
    return visibleRows(entry)
      .filter((row) => kindOf(entry, row) !== DECISION.STET)
      .filter((row) => !isRuleSuppressed(entry.decisions, row.rule))
      .filter((row) => !ignoredSet.has(ignoredTermOf(row.finding)));
  }

  function setPreviewNote(entry, message) {
    entry.previewMessage = message || '';
    if (!entry.previewNote) return;
    entry.previewNote.textContent = entry.previewMessage;
    entry.previewNote.hidden = !entry.previewMessage;
  }

  function hidePreview(entry) {
    entry.previewOn = false;
    if (entry.previewToggle) {
      entry.previewToggle.setAttribute('aria-pressed', 'false');
      entry.previewToggle.textContent = 'View on page';
      entry.previewToggle.style.borderColor = '#dfe1e6';
      entry.previewToggle.style.background = '#fff';
      entry.previewToggle.style.color = '#42526e';
    }
    setPreviewNote(entry, '');
    preview.hide();
  }

  function showPreview(entry) {
    if (!entry.previewOn) return false;

    // Every row the page may show, not just the one under the cursor: a
    // paragraph with three changed sentences should show all three, otherwise
    // the page reads as if only the first change exists.
    const specs = previewableRows(entry)
      .map((row) => PREVIEWS[entry.tool.id](row))
      .filter(Boolean);

    if (specs.length === 0) {
      preview.hide();
      setPreviewNote(entry, 'Nothing to show on the page.');
      return false;
    }

    const shown = preview.showMany(specs);
    if (shown === 0) {
      setPreviewNote(entry, 'These sentences are no longer on the page.');
      return false;
    }

    const missing = specs.length - shown;
    setPreviewNote(
      entry,
      missing > 0
        ? `${missing} of ${specs.length} could not be shown on the page.`
        : '',
    );
    return true;
  }

  function setPreview(entry, on) {
    if (!on) {
      hidePreview(entry);
      return;
    }
    // One preview at a time: two overlays would fight over the same layer.
    Array.from(rows.values()).forEach((other) => {
      if (other !== entry && other.previewOn) hidePreview(other);
    });
    entry.previewOn = true;
    if (entry.previewToggle) {
      entry.previewToggle.setAttribute('aria-pressed', 'true');
      entry.previewToggle.textContent = 'Hide on page';
      entry.previewToggle.style.borderColor = '#0052cc';
      entry.previewToggle.style.background = '#deebff';
      entry.previewToggle.style.color = '#0747a6';
    }
    const shown = showPreview(entry);
    // The panel now runs to 90vw. Collapse to the corner icon so the preview is
    // actually visible; reopening keeps the preview running.
    if (shown) setOpen(false);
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
    text.style.cssText = 'flex:1 1 auto;word-break:break-word;min-width:0;';
    if (Array.isArray(row.lines) && row.lines.length > 0) {
      // A row may carry structured lines instead of a string: the current and
      // proposed copy, changed words marked. They sit side by side when the
      // panel is wide and stack when it is not, which is why the container
      // wraps rather than using a fixed grid.
      const columns = document.createElement('div');
      columns.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';
      row.lines.forEach((line) => {
        const lineEl = document.createElement('div');
        lineEl.dataset.qaLine = line.kind;
        lineEl.style.cssText = `flex:1 1 220px;min-width:0;padding-left:6px;border-left:2px solid ${line.kind === 'proposed' ? '#79f2c0' : '#ffbdad'};`;
        const caption = document.createElement('div');
        caption.textContent = line.kind === 'proposed' ? 'Proposed' : 'Current';
        caption.style.cssText = 'font-size:9px;text-transform:uppercase;letter-spacing:.04em;color:#6b778c;';
        const body = document.createElement('div');
        (line.segments || []).forEach((segment) => {
          if (segment.kind === 'removed' || segment.kind === 'added') {
            const span = document.createElement('span');
            span.textContent = segment.text;
            span.dataset.qaSeg = segment.kind;
            span.style.cssText = segment.kind === 'removed'
              ? 'color:#bf2600;text-decoration:line-through;background:rgba(191,38,0,.08);'
              : 'color:#006644;background:#e3fcef;';
            body.appendChild(span);
          } else {
            body.appendChild(document.createTextNode(segment.text));
          }
        });
        lineEl.appendChild(caption);
        lineEl.appendChild(body);
        columns.appendChild(lineEl);
      });
      text.appendChild(columns);
    } else {
      text.textContent = row.text;
    }
    rowEl.appendChild(text);

    const tools = document.createElement('span');
    tools.style.cssText = 'display:flex;gap:3px;flex:0 0 auto;';

    if (canKeep()) {
      const keep = document.createElement('button');
      keep.type = 'button';
      keep.dataset.qaKeep = row.key;
      keep.textContent = 'Add to ticket';
      keep.title = 'Add this finding to the ticket';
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
      stet.textContent = 'Leave as is';
      stet.title = 'Leave the page as it is; do not add this to the ticket';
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
      raise.textContent = 'Create ticket';
      raise.title = 'Create one ticket from this finding with the full form';
      raise.style.cssText = 'padding:1px 6px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#0052cc;font:inherit;font-size:10px;cursor:pointer;';
      raise.addEventListener('click', (event) => {
        event.stopPropagation();
        onRaise({ tool: entry.tool, finding: row.finding });
      });
      tools.appendChild(raise);
    }

    rowEl.appendChild(tools);

    // Clicking a row moves the on-page preview to it, so kept and stetted
    // differences stay inspectable after they leave the review queue. It is
    // content, not a header, so it must not also collapse the tool row.
    rowEl.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!entry.previewOn) return;
      if (event.target && event.target.closest && event.target.closest('button')) return;
      // Every difference is already drawn; a click locates this one.
      const spec = PREVIEWS[entry.tool.id](row);
      if (spec) preview.reveal(spec);
    });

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
    // A single-section document would only repeat its own opening line above
    // every row, so headings appear only when there is more than one section.
    const groupCount = new Set(shown.map((row) => row.group).filter(Boolean)).size;
    let lastGroup = null;
    shown.forEach((row) => {
      // A tool may group its rows (copy diff groups by document section). The
      // heading is generic so a second grouped tool needs no renderer change.
      if (groupCount > 1 && row.group && row.group !== lastGroup) {
        const heading = document.createElement('div');
        heading.dataset.qaGroup = row.group;
        heading.textContent = row.group;
        heading.title = row.group;
        heading.style.cssText = 'margin:6px 0 2px;font-size:10px;font-weight:700;color:#42526e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        entry.rowsEl.appendChild(heading);
        lastGroup = row.group;
      }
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
    if (entry.previewOn) showPreview(entry);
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
    if (entry.previewOn) showPreview(entry);
  }

  function moveQueue(entry, delta) {
    const pending = openRows(entry);
    if (pending.length === 0) return;
    const index = Math.max(0, pending.findIndex((row) => row.key === entry.queue.currentKey));
    const next = Math.min(pending.length - 1, Math.max(0, index + delta));
    entry.queue.currentKey = pending[next].key;
    renderRows(entry);
    focusCurrent(entry);
    if (entry.previewOn) showPreview(entry);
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
        entry.saveErrorMessage = '';
      } catch (e) {
        const message = e && (e.message || e.code) ? String(e.message || e.code) : 'Could not save';
        console.warn('[JiraTack] QA decision save failed:', message, e);
        entry.saveError = true;
        entry.saveErrorMessage = message;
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
      entry.saveErrorMessage = '';
    } catch (e) {
      const message = e && (e.message || e.code) ? String(e.message || e.code) : 'Could not read decisions';
      console.warn('[JiraTack] QA decisions load failed:', message, e);
      entry.saveError = true;
      entry.saveErrorMessage = message;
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
    if (entry.input && typeof entry.input.onResult === 'function') entry.input.onResult(result);
    renderDecisionLine(entry);
    updateFoot();
    void loadDecisions(entry);
  }

  /** Run, taking the tool's own input control into account. */
  function runFromInput(entry) {
    if (!entry.input || typeof entry.input.collect !== 'function') {
      start(entry);
      return;
    }
    let collected;
    try {
      collected = entry.input.collect();
    } catch (e) {
      collected = { error: String((e && e.message) || e) };
    }
    if (collected && collected.error) {
      entry.rows = [];
      entry.note = '';
      renderChips(entry);
      renderRows(entry);
      // Open the row so the reviewer can see the control the message is about.
      entry.details.hidden = false;
      setState(entry, 'failed', collected.error);
      entry.state.title = collected.error;
      renderDecisionLine(entry);
      updateFoot();
      return;
    }
    start(entry, collected);
  }

  async function start(entry, input) {
    if (entry.running || typeof runTool !== 'function') return;
    hidePreview(entry);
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

      // The ticket this tool updates, once it has one.
      const ticketLink = document.createElement('a');
      ticketLink.dataset.qaTicket = tool.id;
      ticketLink.target = '_blank';
      ticketLink.rel = 'noopener noreferrer';
      ticketLink.hidden = true;
      ticketLink.style.cssText = 'font-size:10px;color:#0052cc;text-decoration:none;font-weight:600;';
      right.appendChild(ticketLink);

      const state = document.createElement('span');
      state.dataset.qaState = tool.id;
      state.textContent = 'Not run';
      state.dataset.qaKind = 'not-run';
      state.style.cssText = 'color:#6b778c;font-size:11px;';
      right.appendChild(state);

      let runButton = null;
      if (tool.implemented) {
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
      // No inline `display` here: `hidden` is what opens and closes this, and an
      // inline `display:none` would outrank the attribute, leaving results,
      // filters and the decision line permanently invisible.
      details.style.cssText = 'margin-top:4px;font-size:11px;color:#42526e;';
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

      // Why a decision did not persist: a two-word badge with no reason is
      // undiagnosable, and the decision is reviewer work.
      const saveNote = document.createElement('span');
      saveNote.dataset.qaSaveError = tool.id;
      saveNote.style.cssText = 'font-size:10px;color:#bf2600;';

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

      // Only tools with a PREVIEWS entry offer an on-page view. It follows the
      // review cursor rather than showing everything at once: one difference
      // in context is the check, a page full of markers is a second list.
      let previewToggle = null;
      if (PREVIEWS[tool.id]) {
        previewToggle = document.createElement('button');
        previewToggle.type = 'button';
        previewToggle.dataset.qaPreview = tool.id;
        previewToggle.textContent = 'View on page';
        previewToggle.setAttribute('aria-pressed', 'false');
        previewToggle.title = 'Show these differences on the page';
        previewToggle.style.cssText = 'padding:1px 7px;border:1px solid #dfe1e6;border-radius:10px;background:#fff;color:#42526e;font:inherit;font-size:10px;cursor:pointer;';
        previewToggle.addEventListener('click', (event) => {
          event.stopPropagation();
          setPreview(entry, !entry.previewOn);
        });
      }

      const previewNote = document.createElement('span');
      previewNote.dataset.qaPreviewNote = tool.id;
      previewNote.style.cssText = 'font-size:10px;color:#6b778c;';
      previewNote.hidden = true;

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
        saveNote,
        unmute,
        prompt,
        reviewButton,
        previewToggle,
        previewNote,
        ticketLink,
        ticketKey: null,
        filters,
        rowsEl,
        input: null,
        previewOn: false,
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
        saveErrorMessage: '',
        reviewing: false,
        queue: { currentKey: null, currentEl: null },
        accountId: null,
        stetCounts: new Map(),
        dismissedIgnore: new Set(),
        promptTerm: null,
      };

      decisionLine.appendChild(decisionText);
      decisionLine.appendChild(saveNote);
      if (previewToggle) decisionLine.appendChild(previewToggle);
      decisionLine.appendChild(previewNote);
      decisionLine.appendChild(reviewButton);
      decisionLine.appendChild(unmute);
      decisionLine.appendChild(prompt);

      // A tool with an input control supplies its own element and collect().
      // It lives inside the expanded area: a 130 px textarea on every collapsed
      // tool would bury the list.
      if (INPUTS[tool.id]) {
        entry.input = INPUTS[tool.id](entry);
        details.insertBefore(entry.input.element, details.firstChild);
      }

      row.appendChild(details);

      if (runButton) {
        runButton.addEventListener('click', (event) => {
          event.stopPropagation();
          runFromInput(entry);
        });
      }
      if (cancelButton) {
        cancelButton.addEventListener('click', (event) => {
          event.stopPropagation();
          cancel(entry);
        });
      }

      // Results are collapsed by default; clicking the row reveals them. A tool
      // with an input control can be opened before it has ever run, so the
      // reviewer can reach the composer.
      row.addEventListener('click', (event) => {
        if (event.target && event.target.closest
          && event.target.closest('button, textarea, input, select')) return;
        if (details.hidden && entry.rows.length === 0 && !entry.note && !entry.input) return;
        details.hidden = !details.hidden;
        if (!details.hidden) {
          try {
            row.scrollIntoView({ block: 'nearest' });
          } catch (e) {
            // Scrolling is an improvement, not a requirement.
          }
        }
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
    if (open) {
      if (Number(panel.dataset.qaWidth) > maxWidth()) setWidth(maxWidth(), false);
      panel.style.width = `${Number(panel.dataset.qaWidth)}px`;
      refreshProjects();
    }
    // Closing deliberately leaves an on-page preview running: the reviewer
    // closes the panel precisely so they can see the page.
    placeLauncher();
  }

  button.addEventListener('click', () => setOpen(!open));
  close.addEventListener('click', () => setOpen(false));
  setOpen(false);
  placeLauncher();

  function onResize() {
    placeLauncher();
    if (open && Number(panel.dataset.qaWidth) > maxWidth()) setWidth(maxWidth(), false);
  }
  window.addEventListener('resize', onResize);

  return {
    // The page-world SDK asks this so the "Suggest edit" pill does not compete
    // with the diff target chip for the same selection.
    isCapturingSelection() {
      if (!open) return false;
      return Array.from(rows.values()).some((entry) => (
        entry.input
        && typeof entry.input.isStaging === 'function'
        && entry.input.isStaging()
        && !entry.details.hidden
      ));
    },
    // The host is hidden rather than removed so reopening is free.
    setEnabled(enabled) {
      host.style.display = enabled ? '' : 'none';
      if (!enabled) {
        // A preview left running by a disabled pack would be an orphan overlay.
        Array.from(rows.values()).forEach(hidePreview);
        setOpen(false);
      }
      placeLauncher();
    },
    setOpen,
    isOpen: () => open,
    width: () => Number(panel.dataset.qaWidth),
    setIgnored,
    // Links and the per-comparison ticket selector, from qaGetTickets.
    setTickets(data) {
      const epic = data && data.epic;
      const tickets = Array.isArray(data && data.tickets) ? data.tickets : [];
      epicKey = epic && epic.key ? epic.key : null;
      renderEpicLine();

      const byTool = new Map();
      tickets.forEach((ticket) => {
        if (!ticket.label) byTool.set(ticket.tool, ticket.key);
      });
      Array.from(rows.values()).forEach((entry) => {
        if (entry.tool.id === 'copy-diff') return;
        entry.ticketKey = byTool.get(entry.tool.id) || null;
      });
      const diff = rows.get('copy-diff');
      if (diff && diff.input && typeof diff.input.setTickets === 'function') {
        diff.input.setTickets(tickets.filter((ticket) => ticket.tool === 'copy-diff'));
      }
      renderTicketLinks();
    },
    setProjects(list, selected, mintedAt) {
      projectsSnapshot = Array.isArray(list)
        ? list.filter((key) => typeof key === 'string' && key)
        : [];
      defaultProject = selected || projectsSnapshot[0] || null;
      projectsMintedAt = Number.isFinite(Number(mintedAt)) ? Number(mintedAt) : null;
      applyProjects();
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
        hidePreview(entry);
        if (entry.input && typeof entry.input.destroy === 'function') entry.input.destroy();
      });
      preview.hide();
      if (selectionTracker) selectionTracker.destroy();
      window.removeEventListener('resize', onResize);
      button.remove();
      panel.remove();
    },
  };
}

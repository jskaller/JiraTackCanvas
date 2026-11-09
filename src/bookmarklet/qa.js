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
 * Rendering is table-driven (tranche 2a). Each tool supplies a view that turns
 * its result into `{ summary, rows }`; the renderer owns the filters, row
 * actions, timestamps and collapse behaviour. Adding a tool must never mean
 * editing the renderer.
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

const MAX_ROWS = 50;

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
        finding: { message: row.classification, url: row.url, status: row.status },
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

  const foot = document.createElement('div');
  foot.dataset.qaFoot = 'true';
  foot.style.cssText = 'padding:8px 10px;border-top:1px solid #f4f5f7;color:#6b778c;font-size:11px;';
  foot.textContent = 'Nothing runs until you start it.';

  const rows = new Map();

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

  function updateFoot() {
    const done = Array.from(rows.values()).filter((entry) => entry.kind === 'done' || entry.kind === 'failed');
    if (done.length === 0) {
      foot.textContent = 'Nothing runs until you start it.';
      return;
    }
    const withFindings = done.filter((entry) => (entry.rows || []).length > 0).length;
    foot.textContent = `${done.length} of ${QA_TOOLS.length} run \u00b7 ${withFindings} with findings`;
  }

  // --- rows and filters ----------------------------------------------------
  function statusCounts(entry) {
    const counts = { error: 0, warning: 0, suggestion: 0, info: 0 };
    (entry.rows || []).forEach((row) => {
      counts[row.status] = (counts[row.status] || 0) + 1;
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
    const counts = statusCounts(entry);
    const chips = [{ id: 'all', label: `All ${rowsTotal}`, count: rowsTotal }]
      .concat(['error', 'warning', 'suggestion', 'info']
        .filter((status) => counts[status] > 0)
        .map((status) => ({
          id: status,
          label: `${status === 'info' ? 'unverified' : `${status}s`} ${counts[status]}`,
          count: counts[status],
        })));

    chips.forEach((chip) => {
      const buttonEl = document.createElement('button');
      buttonEl.type = 'button';
      buttonEl.dataset.qaFilter = `${entry.tool.id}:${chip.id}`;
      buttonEl.textContent = chip.label;
      const active = (entry.filter || 'all') === chip.id;
      buttonEl.style.cssText = `margin:0 4px 4px 0;padding:1px 7px;border:1px solid ${active ? '#0052cc' : '#dfe1e6'};border-radius:10px;background:${active ? '#deebff' : '#fff'};color:${active ? '#0747a6' : '#42526e'};font:inherit;font-size:10px;cursor:pointer;`;
      buttonEl.addEventListener('click', (event) => {
        event.stopPropagation();
        entry.filter = chip.id;
        renderChips(entry);
        renderRows(entry);
      });
      entry.filters.appendChild(buttonEl);
    });
    entry.filters.hidden = false;
  }

  function renderRows(entry) {
    entry.rowsEl.textContent = '';
    const filter = entry.filter || 'all';
    const all = entry.rows || [];
    const visible = filter === 'all' ? all : all.filter((row) => row.status === filter);

    if (all.length === 0) {
      entry.rowsEl.hidden = true;
      entry.details.hidden = !entry.note;
      return;
    }

    const shown = visible.slice(0, MAX_ROWS);
    shown.forEach((row) => {
      const rowEl = document.createElement('div');
      rowEl.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;gap:6px;padding:2px 0 2px 6px;border-left:2px solid transparent;';
      rowEl.style.borderLeftColor = STATUS_COLOURS[row.status] || '#dfe1e6';
      rowEl.dataset.qaStatus = row.status;

      const text = document.createElement('span');
      text.textContent = row.text;
      text.style.cssText = 'word-break:break-all;min-width:0;';
      rowEl.appendChild(text);

      if (row.finding && typeof onRaise === 'function') {
        const raise = document.createElement('button');
        raise.type = 'button';
        raise.dataset.qaRaise = entry.tool.id;
        raise.textContent = 'Raise';
        raise.style.cssText = 'flex:0 0 auto;padding:1px 6px;border:1px solid #dfe1e6;border-radius:3px;background:#fff;color:#0052cc;font:inherit;font-size:10px;cursor:pointer;';
        raise.addEventListener('click', (event) => {
          event.stopPropagation();
          onRaise({ tool: entry.tool, finding: row.finding });
        });
        rowEl.appendChild(raise);
      }

      entry.rowsEl.appendChild(rowEl);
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
      updateFoot();
      return;
    }

    const view = VIEWS[entry.tool.id] || defaultView;
    const viewResult = view(result) || { summary: 'Done', rows: [] };
    entry.rows = Array.isArray(viewResult.rows) ? viewResult.rows : [];
    entry.filter = 'all';
    entry.note = viewResult.note || '';
    entry.resultAt = new Date();
    entry.resultUrl = window.location.href;

    setState(entry, 'done', viewResult.summary || 'Done');
    renderMeta(entry);
    entry.noteEl.textContent = entry.note;
    entry.noteEl.hidden = !entry.note;
    renderChips(entry);
    renderRows(entry);
    updateFoot();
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
    entry.noteEl.textContent = '';
    entry.noteEl.hidden = true;
    renderChips(entry);
    entry.rowsEl.textContent = '';
    entry.rowsEl.hidden = true;
    entry.meta.textContent = '';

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

      const filters = document.createElement('div');
      filters.dataset.qaFilters = tool.id;
      filters.style.cssText = 'display:flex;flex-wrap:wrap;padding:2px 0 4px;';
      filters.hidden = true;

      const rowsEl = document.createElement('div');
      rowsEl.dataset.qaRows = tool.id;
      rowsEl.style.cssText = 'max-height:220px;overflow:auto;';

      details.appendChild(noteEl);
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
      };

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
    destroy() {
      Array.from(rows.values()).forEach((entry) => {
        if (entry.timer) window.clearInterval(entry.timer);
      });
      button.remove();
      panel.remove();
    },
  };
}

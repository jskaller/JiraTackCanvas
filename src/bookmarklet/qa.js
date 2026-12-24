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

import { NETWORK_RULE_BY_ID, summariseNetwork } from './qaNetwork.js';
import { MISSING_ASSET_RULE_BY_ID, summariseMissingAssets } from './qaAssets.js';
import { LINK_RULE_BY_ID, summariseLinks } from './qaLinks.js';
import { HYGIENE_RULE_BY_ID, summariseHygiene } from './qaHygiene.js';
import { STYLE_GUIDE_RULE_BY_ID, summariseStyleGuide } from './qaStyleGuide.js';
import { READABILITY_RULE_BY_ID, summariseReadability } from './qaReadability.js';
import {
  accessibilityDetail,
  accessibilityNote,
  impactLabel,
  summariseAccessibility,
} from './qaAccessibility.js';
import { summariseGrammar } from './qaGrammar.js';
import { GRAMMAR_CATEGORY_BY_ID, GRAMMAR_RULE_BY_ID } from '../shared/qaGrammarRules.js';
import { LARGE_ASSET_RULE_BY_ID, summariseLargeAssets } from './qaLargeAssets.js';
import { summariseDiff } from './qaDiff.js';
import { SPELLING_RULE_BY_ID, summariseSpelling } from './qaSpelling.js';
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
import { createElementPreview } from './qaElementPreview.js';
import { isOwnNode } from './qaDom.js';
import { createQaSwitch } from './qaSwitch.js';
import { createSelectionTracker } from './selectionTracker.js';
import { button as qaButton, chip as qaChip, badge as qaBadge } from './qaUi.js';
import { normalizeUrl } from '../shared/urlNormalize.js';
import { buildQaDescriptionText } from '../shared/qaDescriptionText.js';
import { MAX_ATTACHMENTS_PER_TICKET } from '../shared/attachmentLimits.js';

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
  error: 'var(--jt-danger-text)',
  warning: 'var(--jt-warning-text)',
  suggestion: 'var(--jt-text-muted)',
  info: 'var(--jt-primary)',
};

const DECISION_COLOURS = {
  kept: 'var(--jt-primary)',
  stet: 'var(--jt-text-faint)',
};

// Rendering cap, not a scan cap: every finding is marked and in the review
// queue, this only bounds how many row elements exist at once. 50 was low
// enough that a full-page run looked truncated.
const MAX_ROWS = 500;
// Every mark is a DOM node and a range. A page with thousands of findings is
// a dictionary problem, not a typo problem; mark a large sample and say so
// rather than freezing the page.
const MAX_MARKS = 800;
const SAVE_DELAY = 600;

function severityOf(finding) {
  const severity = finding && finding.severity;
  if (severity === 'error' || severity === 'warning' || severity === 'suggestion' || severity === 'info') {
    return severity;
  }
  return 'warning';
}

function severityLabel(status) {
  if (status === 'error') return 'Error';
  if (status === 'suggestion') return 'Suggestion';
  if (status === 'info') return 'Info';
  return 'Warning';
}

/** Group rows in the tool's rule order while keeping each group's own order. */
function sortByRule(findings, order) {
  return [...findings].sort((a, b) => {
    const ai = order.indexOf(a && a.rule);
    const bi = order.indexOf(b && b.rule);
    return (ai === -1 ? order.length : ai) - (bi === -1 ? order.length : bi);
  });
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
/**
 * Tools whose rows write one finding at a time.
 *
 * "Add to ticket" used to be a triage decision, with a separate send at the
 * bottom; two buttons with the same words, and a ticket whose target the panel
 * often did not know. Here a click is the whole interaction, and the button
 * says what actually happened.
 */
const IMMEDIATE_TOOLS = new Set(['spelling']);

// Tools whose rows point at a real element on the page and therefore carry a
// Locate on Page action (accessibility nodes, large-asset images).
const LOCATABLE_TOOLS = new Set(['accessibility', 'assets']);

const PREVIEWS = {
  // Spelling marks every finding in place, numbered; there is no replacement
  // text, so the spec is built from the row rather than from a diff.
  spelling: () => null,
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
  area.style.cssText = 'width:100%;box-sizing:border-box;padding:5px 6px;border:1px solid var(--jt-border);border-radius:4px;background:var(--jt-surface);color:var(--jt-text);font:inherit;font-size:var(--jt-text-xs);line-height:1.45;min-height:132px;resize:vertical;';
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
  pick.style.cssText = 'padding:1px 6px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';

  const count = document.createElement('span');
  count.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-text-faint);';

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
  chip.style.cssText = 'flex:1 1 auto;min-width:0;padding:3px 6px;border:1px dashed var(--jt-border);border-radius:3px;background:var(--jt-surface-sunken);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

  const clearChip = document.createElement('button');
  clearChip.type = 'button';
  clearChip.dataset.qaDiffClear = 'true';
  clearChip.textContent = '\u00d7';
  clearChip.title = 'Clear the target';
  clearChip.hidden = true;
  clearChip.style.cssText = 'padding:1px 6px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';

  chipRow.appendChild(chip);
  chipRow.appendChild(clearChip);

  const field = createReferenceField({ placeholder: 'Paste the reference document, or the expected copy for this passage' });

  const add = document.createElement('button');
  add.type = 'button';
  add.dataset.qaDiffAdd = 'true';
  add.textContent = '+ Add comparison';
  add.style.cssText = 'align-self:flex-start;padding:2px 8px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';

  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-text-faint);';

  const caption = document.createElement('div');
  caption.textContent = 'Run diffs every comparison into one result set.';
  caption.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-text-faint);';

  let unsubscribe = () => {};

  function currentTarget() {
    const tracker = typeof getTracker === 'function' ? getTracker() : null;
    return tracker ? tracker.current() : null;
  }

  function renderChip() {
    const target = currentTarget();
    if (!target) {
      chip.textContent = 'Whole page \u2014 or select text to narrow it';
      chip.style.color = 'var(--jt-text-faint)';
      clearChip.hidden = true;
      return;
    }
    const words = target.text.split(/\s+/).filter(Boolean).length;
    chip.textContent = `\u201c${shortLabel(target.text)}\u201d \u00b7 ${words} words`;
    chip.title = target.text;
    chip.style.color = 'var(--jt-text)';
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
      label.style.cssText = 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--jt-text-xs);color:var(--jt-text-muted);';

      const count = document.createElement('span');
      const result = counts.get(comparison.id);
      count.textContent = result
        ? (result.status === 'failed'
          ? 'failed'
          : `${result.count} ${result.count === 1 ? 'difference' : 'differences'}`)
        : 'not run';
      count.style.cssText = `flex:0 0 auto;font-size:var(--jt-text-xs);color:${result && result.status === 'failed' ? 'var(--jt-danger-text)' : 'var(--jt-text-faint)'};`;

      // The ticket this comparison updates, or a way to attach one after a
      // reload (comparisons are page-session state, so the link is not).
      const ticket = document.createElement('span');
      ticket.dataset.qaDiffTicket = comparison.id;
      ticket.style.cssText = 'flex:0 0 auto;font-size:var(--jt-text-xs);';
      if (comparison.ticketKey) {
        const link = document.createElement('a');
        link.href = ticketHref(comparison.ticketKey);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = comparison.ticketKey;
        link.title = 'Open this ticket in Jira';
        link.style.cssText = 'color:var(--jt-primary);text-decoration:none;font-weight:600;';
        ticket.appendChild(link);
      } else {
        const attachable = pageTickets.filter((item) => item.tool === entry.tool.id);
        if (attachable.length > 0) {
          const select = document.createElement('select');
          select.dataset.qaDiffLink = comparison.id;
          select.title = 'Update an existing ticket instead of creating one';
          select.style.cssText = 'padding:0 2px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);';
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
      remove.style.cssText = 'padding:0 5px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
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

const LINK_RULE_ORDER = [
  'broken', 'server-error', 'rate-limited', 'unreachable', 'timeout', 'unverified',
];
const NETWORK_RULE_ORDER = ['http-4xx', 'http-5xx'];
const ASSET_RULE_ORDER = ['image', 'media', 'stylesheet'];
const HYGIENE_RULE_ORDER = [
  'lang', 'duplicate-id', 'heading-order', 'deprecated-tag',
  'inline-handler', 'javascript-href', 'unlabelled-field', 'broken-anchor',
];
const STYLE_GUIDE_RULE_ORDER = ['colour', 'font', 'size'];

const VIEWS = {
  network: (result) => {
    const findings = sortByRule(
      Array.isArray(result && result.findings) ? result.findings : [],
      NETWORK_RULE_ORDER,
    );
    return {
      summary: summariseNetwork(result),
      note: result && result.unknown > 0
        ? `${result.unknown} response(s) could not be read (cross-origin without Timing-Allow-Origin).`
        : '',
      rows: findings.map((finding, index) => {
        const ruleId = finding.rule || (finding.status >= 500 ? 'http-5xx' : 'http-4xx');
        const rule = NETWORK_RULE_BY_ID.get(ruleId) || {
          label: ruleId, category: '', description: '',
        };
        const status = severityOf(finding);
        const initiator = finding.initiatorType ? `${finding.initiatorType} request` : '';
        const reason = [finding.message, initiator].filter(Boolean).join(' \u00b7 ');
        return {
          id: `n${index}`,
          text: finding.url,
          subtext: reason,
          status,
          finding: { ...finding, rule: ruleId },
          wrap: true,
          group: rule.label,
          groupKey: ruleId,
          groupRule: ruleId,
          groupNoun: 'request',
          groupChip: severityLabel(status),
          groupChipStatus: status,
          groupMeta: rule.category,
          groupFix: rule.description,
          context: [rule.label, reason, finding.url].filter(Boolean).join(' \u00b7 '),
        };
      }),
    };
  },
  'missing-assets': (result) => {
    const findings = sortByRule(
      Array.isArray(result && result.findings) ? result.findings : [],
      ASSET_RULE_ORDER,
    );
    return {
      summary: summariseMissingAssets(result),
      rows: findings.map((finding, index) => {
        const ruleId = finding.rule || 'image';
        const rule = MISSING_ASSET_RULE_BY_ID.get(ruleId) || {
          label: ruleId, category: '', description: '',
        };
        const status = severityOf(finding);
        const url = String(finding.url || '');
        const name = finding.filename || url;
        return {
          id: `ma${index}`,
          text: name,
          subtext: finding.message || rule.label,
          selector: url,
          status,
          finding: { ...finding, rule: ruleId },
          wrap: true,
          group: rule.label,
          groupKey: ruleId,
          groupRule: ruleId,
          groupNoun: 'asset',
          groupChip: severityLabel(status),
          groupChipStatus: status,
          groupMeta: rule.category,
          groupFix: rule.description,
          context: [finding.message, finding.tag, url].filter(Boolean).join(' \u00b7 '),
        };
      }),
    };
  },
  links: (result) => {
    const flagged = sortByRule(
      ((result && result.results) || []).filter(
        (row) => row.classification !== 'ok' && row.classification !== 'redirect',
      ).map((row) => ({ ...row, rule: row.classification })),
      LINK_RULE_ORDER,
    );
    return {
      summary: summariseLinks(result),
      rows: flagged.map((row, index) => {
        const ruleId = row.classification || 'broken';
        const rule = LINK_RULE_BY_ID.get(ruleId) || {
          label: ruleId, category: 'Link status', description: '',
        };
        const status = LINK_STATUS[ruleId] || 'warning';
        const detail = row.status
          ? `HTTP ${row.status}`
          : (ruleId === 'timeout' ? 'Request timed out' : ruleId === 'unreachable' ? 'No response' : rule.label);
        return {
          id: `l${index}`,
          text: row.url,
          subtext: detail,
          status,
          // The URL is the target: two broken links are two different findings.
          finding: {
            id: `${ruleId}:${row.url}`,
            rule: ruleId,
            keyParts: [row.url, ruleId],
            message: row.classification,
            target: row.url,
            url: row.url,
            status: row.status,
          },
          wrap: true,
          group: rule.label,
          groupKey: ruleId,
          groupRule: ruleId,
          groupNoun: 'link',
          groupChip: severityLabel(status),
          groupChipStatus: status,
          groupMeta: rule.category,
          groupFix: rule.description,
          context: [rule.label, detail, row.url].filter(Boolean).join(' \u00b7 '),
        };
      }),
    };
  },
  hygiene: (result) => {
    const findings = sortByRule(
      Array.isArray(result && result.findings) ? result.findings : [],
      HYGIENE_RULE_ORDER,
    );
    return {
      summary: summariseHygiene(result),
      rows: findings.map((finding, index) => {
        const ruleId = finding.rule || 'issue';
        const rule = HYGIENE_RULE_BY_ID.get(ruleId) || {
          label: ruleId, category: '', description: '',
        };
        const status = severityOf(finding);
        const target = String(finding.target || '');
        return {
          id: `h${index}`,
          text: finding.message || rule.label,
          selector: target,
          status,
          finding,
          wrap: true,
          group: rule.label,
          groupKey: ruleId,
          groupRule: ruleId,
          groupNoun: 'issue',
          groupChip: severityLabel(status),
          groupChipStatus: status,
          groupMeta: rule.category,
          groupFix: rule.description,
          context: [finding.message, rule.label, target].filter(Boolean).join(' \u00b7 '),
        };
      }),
    };
  },
  'style-guide': (result) => {
    const findings = sortByRule(
      Array.isArray(result && result.findings) ? result.findings : [],
      STYLE_GUIDE_RULE_ORDER,
    );
    return {
      summary: summariseStyleGuide(result),
      rows: findings.map((finding, index) => {
        const ruleId = finding.rule || 'colour';
        const rule = STYLE_GUIDE_RULE_BY_ID.get(ruleId) || {
          label: ruleId, category: '', description: '',
        };
        const status = severityOf(finding);
        const count = Number(finding.count) || 1;
        const name = finding.label && finding.value
          ? `${finding.label} ${finding.value}`
          : (finding.message || rule.label);
        const suffix = `Not in the style guide \u00b7 ${count} ${count === 1 ? 'element' : 'elements'}`;
        return {
          id: `sg${index}`,
          text: name,
          subtext: suffix,
          selector: finding.target || '',
          status,
          finding,
          wrap: true,
          group: rule.label,
          groupKey: ruleId,
          groupRule: ruleId,
          groupNoun: 'value',
          groupChip: severityLabel(status),
          groupChipStatus: status,
          groupMeta: rule.category,
          groupFix: rule.description,
          context: [finding.message, rule.label, finding.target].filter(Boolean).join(' \u00b7 '),
        };
      }),
    };
  },
  readability: (result) => {
    const findings = Array.isArray(result && result.findings) ? result.findings : [];
    return {
      summary: summariseReadability(result),
      rows: findings.map((finding, index) => {
        const ruleId = finding.rule || 'hard-block';
        const rule = READABILITY_RULE_BY_ID.get(ruleId) || {
          label: ruleId, category: '', description: '',
        };
        const status = severityOf(finding);
        const evidence = (finding && finding.evidence) || {};
        const sentence = String(evidence.sentence || '').replace(/\s+/g, ' ').trim();
        const sentenceGrade = evidence.sentenceGrade !== null && evidence.sentenceGrade !== undefined
          ? ` (grade ${evidence.sentenceGrade})`
          : '';
        const reason = sentence
          ? `Worst sentence${sentenceGrade}: \u201c${sentence}\u201d`
          : '';
        const target = String(finding.target || '');
        return {
          id: `r${index}`,
          text: finding.message || rule.label,
          subtext: reason,
          selector: target,
          status,
          finding,
          wrap: true,
          group: rule.label,
          groupKey: ruleId,
          groupRule: ruleId,
          groupNoun: 'block',
          groupChip: severityLabel(status),
          groupChipStatus: status,
          groupMeta: rule.category,
          groupFix: rule.description,
          context: [finding.message, sentence, target].filter(Boolean).join(' \u00b7 '),
        };
      }),
    };
  },
  accessibility: (result) => {
    const findings = Array.isArray(result && result.findings) ? result.findings : [];
    return {
      summary: summariseAccessibility(result),
      note: accessibilityNote(result),
      noteTone: 'muted',
      detail: accessibilityDetail(result),
      rows: findings.map((finding, index) => {
        const evidence = (finding && finding.evidence) || {};
        const title = finding.message || evidence.help || finding.rule || 'Accessibility issue';
        const reason = evidence.reason || evidence.fix || finding.fix || '';
        const fix = evidence.fix || finding.fix || '';
        const selector = evidence.selector || finding.target || '';
        const impact = evidence.impact || '';
        const wcag = evidence.wcag || '';
        const contextParts = [title, reason, fix && fix !== reason ? fix : '', selector]
          .filter(Boolean);
        return {
          id: `a${index}`,
          // What the element is, in human words; the selector is secondary.
          text: evidence.label || title,
          subtext: reason || fix,
          selector,
          status: severityOf(finding),
          finding,
          // Accessibility rows have facts worth reading in full; let them
          // wrap rather than hiding them behind ellipsis/tooltips.
          wrap: true,
          group: title,
          groupKey: finding.rule,
          groupRule: finding.rule,
          groupMeta: wcag ? `WCAG ${wcag}` : '',
          groupChip: impact ? impactLabel(impact) : '',
          groupChipStatus: severityOf(finding),
          groupHelpUrl: evidence.helpUrl || '',
          groupFix: fix,
          context: contextParts.join(' \u00b7 '),
        };
      }),
    };
  },
  grammar: (result) => {
    const findings = Array.isArray(result && result.findings) ? result.findings : [];
    return {
      summary: summariseGrammar(result),
      rows: findings.map((finding, index) => {
        const rule = GRAMMAR_RULE_BY_ID.get(finding.rule) || null;
        const category = rule && GRAMMAR_CATEGORY_BY_ID.get(rule.category);
        const evidence = (finding && finding.evidence) || {};
        const sentence = String(evidence.sentence || '').replace(/\s+/g, ' ').trim();
        const status = severityOf(finding);
        const severity = status === 'error' ? 'Error' : status === 'suggestion' ? 'Suggestion' : 'Warning';
        const groupLabel = rule ? rule.label : (finding.rule || 'Common grammar');
        const description = rule ? rule.description : '';
        const contextParts = [finding.message, sentence, groupLabel].filter(Boolean);
        return {
          id: `g${index}`,
          text: finding.message || groupLabel,
          subtext: sentence || finding.target || '',
          status,
          finding,
          // Like accessibility: facts wrap in full and actions sit on their own
          // line under the card rather than squeezing the text into a column.
          wrap: true,
          group: groupLabel,
          groupKey: finding.rule || groupLabel,
          groupRule: finding.rule || '',
          groupNoun: 'finding',
          groupChip: severity,
          groupChipStatus: status,
          groupMeta: category ? category.label : '',
          groupFix: description,
          context: contextParts.join(' \u00b7 '),
        };
      }),
    };
  },
  assets: (result) => {
    const findings = Array.isArray(result && result.findings) ? result.findings : [];
    const asSentence = (value) => {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      if (!text) return '';
      const capitalised = `${text[0].toUpperCase()}${text.slice(1)}`;
      return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`;
    };
    return {
      summary: summariseLargeAssets(result),
      rows: findings.map((finding, index) => {
        const evidence = (finding && finding.evidence) || {};
        const ruleId = (finding && finding.rule) || 'oversized';
        const rule = LARGE_ASSET_RULE_BY_ID.get(ruleId) || {
          label: ruleId,
          category: '',
          description: '',
        };
        const status = severityOf(finding);
        const severity = status === 'error' ? 'Error' : status === 'suggestion' ? 'Suggestion' : 'Warning';
        const filename = evidence.filename || String(evidence.src || (finding && finding.url) || rule.label);
        const url = String(evidence.src || (finding && finding.url) || '');
        const reason = asSentence(finding && finding.message);
        const fix = asSentence(finding && finding.fix);
        const contextParts = [finding && finding.message, finding && finding.fix, filename, url]
          .filter(Boolean);
        return {
          id: `as${index}`,
          // Filename first: that is what a developer greps for in the repo.
          text: filename,
          subtext: [reason, fix].filter(Boolean).join(' '),
          selector: url,
          status,
          finding,
          // Like accessibility, grammar and diff: grouped severity-tinted rule
          // boxes with wrapped outlined cards and actions on their own row.
          wrap: true,
          group: rule.label,
          groupKey: ruleId,
          groupRule: ruleId,
          groupNoun: 'asset',
          groupChip: severity,
          groupChipStatus: status,
          groupMeta: rule.category,
          groupFix: rule.description,
          context: contextParts.join(' \u00b7 '),
        };
      }),
    };
  },
  'copy-diff': (result) => {
    const previews = (result && result.previews) || {};
    const comparisons = Array.isArray(result && result.comparisons) ? result.comparisons : [];
    const comparisonById = new Map(comparisons.map((entry) => [entry.id, entry]));
    const findings = Array.isArray(result && result.findings) ? result.findings : [];
    const sections = new Set(
      findings
        .map((finding) => finding && finding.evidence && finding.evidence.section)
        .filter(Boolean),
    );
    const diffRule = (ruleId) => (
      ruleId === 'casing'
        ? {
          label: 'Capitalisation only',
          description: 'The words match the reference; only capitalisation differs.',
        }
        : {
          label: 'Wording differs',
          description: 'The page wording differs from the reference supplied by the reviewer.',
        }
    );
    return {
      summary: summariseDiff(result),
      note: (result && result.note) || '',
      rows: findings.map((finding, index) => {
        const preview = previews[finding.key] || null;
        const evidence = (finding && finding.evidence) || {};
        const section = evidence.section || '';
        const ruleInfo = diffRule(finding && finding.rule);
        const status = severityOf(finding);
        const comparison = comparisonById.get(evidence.comparison) || null;
        const contextParts = [finding && finding.message, section, comparison && comparison.label]
          .filter(Boolean);
        return {
          id: `d${index}`,
          text: diffRowText(finding),
          status,
          finding,
          // Like accessibility and grammar: wrapped issue card inside a
          // severity-tinted rule box, with actions on their own row.
          wrap: true,
          group: ruleInfo.label,
          groupKey: (finding && finding.rule) || 'wording',
          groupRule: (finding && finding.rule) || '',
          groupNoun: 'difference',
          groupChip: status === 'suggestion' ? 'Suggestion' : 'Warning',
          groupChipStatus: status,
          groupMeta: '',
          groupFix: ruleInfo.description,
          // Section names matter when one reference has several sections; a
          // single-section comparison would only repeat its own text.
          subtext: sections.size > 1 && section ? `Section: ${section}` : '',
          lines: diffLines(finding),
          anchor: preview ? preview.anchor : null,
          rawActual: preview ? preview.rawActual : '',
          context: contextParts.join(' \u00b7 '),
        };
      }),
    };
  },
  spelling: (result) => {
    const findings = Array.isArray(result && result.findings) ? result.findings : [];
    return {
      summary: summariseSpelling(result),
      note: spellingWarning(result) || (result && result.note) || '',
      detail: spellingDetail(result),
      rows: findings.map((finding, index) => {
        const evidence = (finding && finding.evidence) || {};
        const ruleId = finding.rule || 'dictionary';
        const rule = SPELLING_RULE_BY_ID.get(ruleId) || {
          label: ruleId, category: '', description: '',
        };
        const sentence = String(evidence.sentence || '').replace(/\s+/g, ' ').trim();
        const status = severityOf(finding);
        // What to look for, and how far down the page it is. A reader in Jira
        // has neither the page nor a selector, so this is the locator.
        const reason = [finding.placement, sentence ? `\u201c${sentence}\u201d` : '']
          .filter(Boolean)
          .join(' \u00b7 ');
        return {
          id: `s${index}`,
          text: finding.message,
          subtext: reason,
          status,
          finding,
          // Like accessibility: wrapped outlined cards inside the rule box,
          // with the review actions on their own row.
          wrap: true,
          group: rule.label,
          groupKey: ruleId,
          groupRule: ruleId,
          groupNoun: 'misspelling',
          groupChip: severityLabel(status),
          groupChipStatus: status,
          groupMeta: rule.category,
          groupFix: rule.description,
          context: [finding.message, finding.placement, sentence].filter(Boolean).join(' \u00b7 '),
        };
      }),
    };
  },
};

/**
 * The dictionary facts behind a spelling run, on one line.
 *
 * The user's question after a run is not "how many" but "checked with what":
 * "84,172 words" next to "17% unrecognised" is the whole diagnosis.
 */
function spellingDetail(result) {
  if (!result) return '';
  const parts = [];
  if (result.dictionaryName) {
    const words = Number(result.dictionaryWords) > 0
      ? ` \u00b7 ${Number(result.dictionaryWords).toLocaleString('en-US')} words`
      : '';
    parts.push(`${result.dictionaryName}${words}${result.packEncoding ? ` (${result.packEncoding})` : ''}`);
  }
  const plural = (count, one, many) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;
  if (Number(result.blocks) > 0) parts.push(plural(Number(result.blocks), 'block', 'blocks'));
  if (Number(result.checked) > 0) parts.push(`${Number(result.checked).toLocaleString('en-US')} words checked`);
  if (Number(result.names) > 0) parts.push(plural(Number(result.names), 'name', 'names'));
  if (Number(result.checked) > 0) {
    parts.push(`${Math.round((Number(result.unknown) || 0) / result.checked * 100)}% unrecognised`);
  }
  return parts.join(' \u00b7 ');
}

/**
 * Say it when the dictionary is not covering the page. Under the hard stop
 * (a wrong language) this is the quiet version: still useful, still actionable.
 */
function spellingWarning(result) {
  if (result && Array.isArray(result.packMissing) && result.packMissing.length > 0) {
    const missed = result.packMissing.slice(0, 4).map((word) => `"${word}"`).join(', ');
    return `This dictionary does not know ${missed} — it may be incomplete.`;
  }
  if (result && result.packEncoding) {
    return `This dictionary declares ${result.packEncoding}, but the stored copy may have been read as UTF-8 when it was uploaded. Accented words are the ones affected. Re-upload the pack in QA settings.`;
  }
  const checked = Number(result && result.checked) || 0;
  const unknown = Number(result && result.unknown) || 0;
  if (checked < 40 || unknown / checked <= 0.15) return '';
  const share = Math.round((unknown / checked) * 100);
  const name = (result && result.dictionaryName) || 'selected';
  return `${share}% of the words on this page are not in the ${name} dictionary. Check the language with Dictionaries\u2026, or the pack may be too small for this page.`;
}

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

function pageLabel(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname || '/'}`;
  } catch (e) {
    return String(url || '');
  }
}

function clockTime(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function createQaLauncher({
  host,
  runTool,
  decisions,
  canDecide,
  ticketUrl,
  loadProjects,
  loadTicket,
  onToggleFinding,
  onApplyDictionaries,
  onDownloadLanguage,
  dictionary,
  bindContainer,
  onOpenChange,
  onWidthChange,
  onResult,
  listEpics,
  findUsers,
  reviewerName,
  qaCreateMeta,
  saveDraft,
  submitTicket,
  attachFile,
  capturePageScreenshot,
} = {}) {
  if (!host) return null;

  // A ticket key is only useful as a link; the host supplies the Jira base.
  const ticketHref = typeof ticketUrl === 'function' ? ticketUrl : () => '#';

  const decisionStore = decisions && typeof decisions === 'object' ? decisions : null;
  const canKeep = () => (typeof canDecide === 'function' ? canDecide() !== false : true);

  // Its own preview instance: the compose form owns the other one, and a shared
  // show()/hide() pair would let the two previews cancel each other.
  const preview = createTextPreview();
  const elementPreview = createElementPreview();

  let selectionTracker = null;
  function getTracker() {
    if (!selectionTracker) selectionTracker = createSelectionTracker();
    return selectionTracker;
  }

  // The QA/Tickets switch lives in the dock header, in both views. There is no
  // floating launcher: the control never moves, so "where do I switch?" has one
  // answer.

  const panel = document.createElement('div');
  panel.id = 'jiratack-qa-panel';
  const canvasNotice = document.createElement('div');
  canvasNotice.className = 'jt-qa-canvas-notice';
  canvasNotice.dataset.qaCanvasNotice = 'true';
  canvasNotice.setAttribute('role', 'status');
  canvasNotice.hidden = true;
  canvasNotice.textContent = 'Open a canvas first. QA tickets and decisions are tied to a canvas and page. Close QA tools, choose a canvas in Tickets (or Switch Canvas), then reopen QA tools.';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'QA tools');
  panel.dataset.qaWidth = String(readWidth());
  // One surface on the right (D53): the QA workspace takes the place of the
  // ticket sidebar while it is open, rather than floating over the page in the
  // opposite corner from the thing it describes.
  panel.style.cssText = `position:fixed;right:0;top:0;bottom:0;z-index:2147483647;width:${readWidth()}px;max-width:100vw;height:100vh;display:none;flex-direction:column;border-left:1px solid var(--jt-border);border-radius:0;background:var(--jt-surface);color:var(--jt-text);color-scheme:light;${FONT}${SHADOW}pointer-events:auto;`;

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:16px 12px 8px;border-bottom:1px solid var(--jt-surface-hover);font-weight:700;';
  const viewSwitch = createQaSwitch({
    active: 'qa',
    onSelect: (view) => {
      if (view === 'tickets') setOpen(false);
    },
  });
  head.appendChild(viewSwitch.element);

  const wide = document.createElement('button');
  wide.type = 'button';
  wide.dataset.qaWide = 'true';
  wide.textContent = 'Wide';
  wide.title = 'Widen for a side-by-side diff';
  wide.className = 'jt-btn';
  wide.style.marginLeft = 'auto';
  wide.style.marginRight = 'var(--jt-space-2)';

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '\u00d7';
  close.setAttribute('aria-label', 'Close QA tools');
  close.className = 'jt-btn jt-btn--ghost';
  close.style.fontSize = '16px';
  close.style.minHeight = '24px';
  close.style.padding = '0 4px';

  head.appendChild(wide);
  head.appendChild(close);

  // Where tickets go. Chosen before a ticket is filed, never invented by a
  // raise, and shown here so the target is never a mystery.
  const containerBar = document.createElement('div');
  containerBar.dataset.qaContainer = 'true';
  containerBar.style.cssText = 'padding:4px 12px;border-top:1px solid var(--jt-surface-hover);background:var(--jt-surface-sunken);font-size:var(--jt-text-xs);color:var(--jt-text-muted);max-height:60vh;overflow-y:auto;';

  const containerRowEl = document.createElement('div');
  containerRowEl.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';

  const containerText = document.createElement('span');
  containerText.dataset.qaContainerText = 'true';
  containerText.style.cssText = 'flex:1 1 auto;min-width:0;';

  const containerButton = document.createElement('button');
  containerButton.type = 'button';
  containerButton.dataset.qaContainerOpen = 'true';
  containerButton.textContent = 'Create / join an epic';
  containerButton.style.cssText = 'padding:4px 10px;min-height:26px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text);font:inherit;font-size:var(--jt-text-sm);cursor:pointer;';

  const containerSheet = document.createElement('div');
  containerSheet.dataset.qaContainerSheet = 'true';
  containerSheet.hidden = true;
  containerSheet.style.cssText = 'display:none;flex-direction:column;gap:6px;padding-top:7px;';

  containerRowEl.appendChild(containerText);
  containerRowEl.appendChild(containerButton);
  containerBar.appendChild(containerRowEl);
  containerBar.appendChild(containerSheet);

  const list = document.createElement('div');
  list.className = 'jt-tool-list';
  list.style.cssText = 'overflow-y:auto;overflow-x:hidden;padding:0;flex:1 1 auto;min-height:0;';

  // Workspace mode (D82): one tool takes the panel, with a way back to the
  // list. Rows are hidden rather than moved, so every existing handler, input
  // control and result node keeps working untouched.
  const workspaceBar = document.createElement('div');
  workspaceBar.dataset.qaWorkspace = 'true';
  workspaceBar.hidden = true;
  workspaceBar.className = 'jt-workspace-bar';
  workspaceBar.style.cssText = 'display:none;align-items:center;flex-wrap:wrap;gap:6px 8px;padding:8px 12px;border-bottom:1px solid var(--jt-surface-hover);background:var(--jt-surface);';

  const backButton = qaButton({ label: '\u2190 All tools', dataset: { qaBack: 'true' } });

  const workspaceTitle = document.createElement('span');
  workspaceTitle.className = 'jt-workspace-title';
  workspaceTitle.dataset.qaWorkspaceTitle = 'true';

  const peekButton = qaButton({ label: 'Hide Sidebar', dataset: { qaPeek: 'true' } });
  peekButton.title = 'Hide the QA sidebar to see the page; your findings stay here';
  peekButton.addEventListener('click', (event) => {
    event.stopPropagation();
    enterPeek();
  });

  const viewTicketButton = qaButton({
    label: 'View Ticket',
    variant: 'primary',
    dataset: { qaViewTicket: 'true' },
  });
  viewTicketButton.classList.add('jt-view-ticket');
  viewTicketButton.title = 'View the actual Jira ticket and its creation settings';
  viewTicketButton.addEventListener('click', (event) => {
    event.stopPropagation();
    const active = activeToolId ? rows.get(activeToolId) : null;
    if (active) openTicketOverlay(active);
  });

  workspaceBar.appendChild(backButton);
  workspaceBar.appendChild(workspaceTitle);
  workspaceBar.appendChild(peekButton);
  workspaceBar.appendChild(viewTicketButton);

  let activeToolId = null;
  let peeked = false;
  let peekRestoreButton = null;
  let peekReturnFocus = null;
  let peekToast = null;
  let peekToastTimer = null;

  function clearPeekRestore() {
    if (!peekRestoreButton) return;
    try { peekRestoreButton.remove(); } catch (e) { /* already gone */ }
    peekRestoreButton = null;
  }

  function clearPeekToast() {
    if (peekToastTimer !== null) {
      window.clearTimeout(peekToastTimer);
      peekToastTimer = null;
    }
    if (!peekToast) return;
    try { peekToast.remove(); } catch (e) { /* already gone */ }
    peekToast = null;
  }

  function showPeekToast(message) {
    clearPeekToast();
    const toast = document.createElement('div');
    toast.className = 'jt-peek-toast';
    toast.dataset.qaPeekToast = 'true';
    toast.setAttribute('role', 'status');
    toast.textContent = message;
    host.appendChild(toast);
    peekToast = toast;
    peekToastTimer = window.setTimeout(() => {
      if (peekToast === toast) clearPeekToast();
    }, 5000);
  }

  /**
   * Temporarily hide the dock without discarding the workspace or the run, so
   * the reviewer can see an element the dock happens to sit over (D117/D143).
   * A floating restore control brings the same workspace back; auto-hide also
   * explains itself with a toast so the disappearing panel is never a mystery.
   */
  function enterPeek(options = {}) {
    if (peeked || !open) return;
    peeked = true;
    peekReturnFocus = document.activeElement && typeof document.activeElement.focus === 'function'
      ? document.activeElement
      : null;
    panel.style.display = 'none';
    if (typeof onWidthChange === 'function') onWidthChange();
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.dataset.qaPeekRestore = 'true';
    restore.className = 'jt-btn jt-btn--primary jt-peek-restore';
    restore.textContent = 'Show Sidebar';
    restore.title = 'Show the QA sidebar again';
    restore.addEventListener('click', (event) => {
      event.stopPropagation();
      exitPeek();
    });
    host.appendChild(restore);
    peekRestoreButton = restore;
    if (options && options.reason === 'locate') {
      const raw = String(options.label || '').replace(/\s+/g, ' ').trim();
      const short = raw.length > 60 ? `${raw.slice(0, 59).trimEnd()}\u2026` : raw;
      showPeekToast(short
        ? `Sidebar hidden so ${short} fits beside it \u2014 use Show Sidebar to bring it back.`
        : 'Sidebar hidden so the element fits beside it \u2014 use Show Sidebar to bring it back.');
    }
    try {
      restore.focus({ preventScroll: true });
    } catch (e) {
      restore.focus();
    }
    if (elementPreview && typeof elementPreview.refresh === 'function') {
      window.requestAnimationFrame(() => elementPreview.refresh());
    }
  }

  function exitPeek() {
    if (!peeked) return;
    peeked = false;
    clearPeekRestore();
    clearPeekToast();
    panel.style.display = open ? 'flex' : 'none';
    if (typeof onWidthChange === 'function') onWidthChange();
    const target = peekReturnFocus;
    peekReturnFocus = null;
    if (target && target.isConnected && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch (e) {
        target.focus();
      }
    } else if (peekButton && typeof peekButton.focus === 'function') {
      try { peekButton.focus({ preventScroll: true }); } catch (e) { peekButton.focus(); }
    }
    if (elementPreview && typeof elementPreview.refresh === 'function') {
      window.requestAnimationFrame(() => elementPreview.refresh());
    }
  }

  /** One tool at a time, with the rest of the list out of the way. */
  function openWorkspace(entry) {
    if (!entry) return;
    activeToolId = entry.tool.id;
    if (entry.wizard) entry.wizard.active = true;
    workspaceBar.hidden = false;
    workspaceBar.style.display = 'flex';
    workspaceTitle.textContent = entry.tool.name;
    rows.forEach((other, id) => {
      other.row.hidden = id !== activeToolId;
      if (id !== activeToolId) applyRowTint(other, false);
    });
    entry.details.hidden = false;
    entry.row.classList.add('jt-row--workspace');
    applyRowTint(entry, true);
    rows.forEach(applyMode);
    // View Ticket is the workspace's primary read-only control: place it
    // beside the title ahead of metadata/Rerun, with Hide Sidebar after it.
    if (workspaceTitle.nextSibling) workspaceBar.insertBefore(viewTicketButton, workspaceTitle.nextSibling);
    else workspaceBar.appendChild(viewTicketButton);
    workspaceBar.appendChild(peekButton);
    if (entry.wizard) {
      renderWizardChrome(entry);
      renderWizardLayout(entry);
    }
    try {
      entry.row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch (e) {
      // Scrolling is an improvement, not a requirement.
    }
    window.requestAnimationFrame(() => updateScrollCue(entry));
  }

  function closeWorkspace() {
    activeToolId = null;
    detailState = null;
    if (reviewState) reviewDone();
    closeTicketOverlay();
    locatedState = null;
    elementPreview.hide();
    rows.forEach((entry) => {
      entry.paintedKey = null;
      paintCurrent(entry);
      if (entry.wizard) {
        entry.wizard.active = false;
        if (entry.wizard.wizardRefs && entry.wizard.wizardRefs.back) {
          entry.wizard.wizardRefs.back.hidden = true;
        }
      }
    });
    workspaceBar.hidden = true;
    workspaceBar.style.display = 'none';
    rows.forEach((entry) => {
      entry.row.hidden = false;
      entry.row.classList.remove('jt-row--workspace');
      entry.details.hidden = true;
      applyRowTint(entry, false);
    });
    rows.forEach(applyMode);
    // The detail bar belongs to a finding inside its tool workspace. Returning
    // to the tool index clears the selection and hides the bar; leaving it
    // mounted at the list level showed a stale finding (#10) under the list.
    renderDetailBar();
  }

  backButton.addEventListener('click', (event) => {
    event.stopPropagation();
    closeWorkspace();
  });

  // One-at-a-time review: the finding under the cursor, with the page in view.
  const reviewBar = document.createElement('div');
  reviewBar.dataset.qaReviewBar = 'true';
  reviewBar.hidden = true;
  reviewBar.className = 'jt-detail-bar';
  reviewBar.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-text);';

  const foot = document.createElement('div');
  foot.dataset.qaFoot = 'true';
  foot.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 12px;border-top:1px solid var(--jt-surface-hover);color:var(--jt-text-faint);font-size:var(--jt-text-xs);';

  const footText = document.createElement('span');
  footText.textContent = 'Nothing runs until you start it.';

  foot.appendChild(footText);

  const epicLine = document.createElement('span');
  epicLine.dataset.qaEpic = 'true';
  epicLine.style.cssText = 'margin-left:8px;font-size:var(--jt-text-xs);';
  epicLine.hidden = true;
  foot.appendChild(epicLine);

  const ticketOverlay = document.createElement('div');
  ticketOverlay.className = 'jt-ticket-overlay';
  ticketOverlay.dataset.qaTicketOverlay = 'true';
  ticketOverlay.hidden = true;
  ticketOverlay.style.display = 'none';

  let ticketOverlayEntry = null;
  let ticketOverlayKey = null;
  let ticketOverlayTicket = null;
  let ticketOverlayLoading = false;
  let ticketOverlayError = '';
  let ticketOverlayRequest = 0;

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
  let pendingToggle = null;
  let epicKey = null;
  let container = null;
  // D125: wizard schema caches last for the page session, per project/type.
  const projectMetaCache = new Map();
  const fieldMetaCache = new Map();
  const epicListCache = new Map();
  let dictionaryWords = [];
  let dictionaryEntries = new Map();
  let dictionaryEnabled = true;
  let activePacks = [];
  let pageLanguage = null;
  let dictionaryOptions = {
    languages: [],
    packs: [],
    languageId: null,
    packIds: [],
    manualLanguage: false,
    manualPacks: false,
  };
  let reviewState = null;
  // A row clicked outside a review queue: the detail bar shows it and the
  // queue's keys stay disarmed (D86).
  let detailState = null;
  let locatedState = null;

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
    const changed = panel.dataset.qaWidth !== String(clamped);
    panel.style.width = `${clamped}px`;
    panel.dataset.qaWidth = String(clamped);
    grip.setAttribute('aria-valuemax', String(maxWidth()));
    grip.setAttribute('aria-valuenow', String(clamped));
    wide.textContent = clamped >= maxWidth() - 1 ? 'Restore' : 'Wide';
    if (persist) storeWidth(clamped);
    // The page reserves space for whichever panel is open (D78). Without this
    // the reservation kept the old width: shrinking left a gap between the
    // page and the dock, widening let the page run underneath it.
    if (changed && typeof onWidthChange === 'function') onWidthChange(clamped);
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
  grip.style.cssText = 'position:absolute;top:0;left:-4px;width:8px;height:100%;cursor:col-resize;background:transparent;';

  let drag = null;
  grip.addEventListener('pointerdown', (event) => {
    drag = { startX: event.clientX, startWidth: Number(panel.dataset.qaWidth) };
    if (grip.setPointerCapture) grip.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  grip.addEventListener('pointermove', (event) => {
    if (!drag) return;
    // Dragging left widens a right-hand dock.
    const next = setWidth(drag.startWidth + (drag.startX - event.clientX), false);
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
    if (event.key === 'ArrowLeft') next = Number(panel.dataset.qaWidth) + WIDTH.step;
    else if (event.key === 'ArrowRight') next = Number(panel.dataset.qaWidth) - WIDTH.step;
    else if (event.key === 'Home') next = WIDTH.min;
    else if (event.key === 'End') next = maxWidth();
    if (next === null) return;
    event.preventDefault();
    const applied = setWidth(next, true);
    grip.setAttribute('aria-valuenow', String(applied));
  });

  // --- state line ----------------------------------------------------------
  /**
   * The open tool is tinted: with twelve rows, "which one am I reading?" should
   * not be a question the layout refuses to answer.
   */
  function applyRowTint(entry, open) {
    if (!entry || !entry.row) return;
    const submitted = Boolean(entry.wizard && entry.wizard.submitted && entry.ticketKey);
    if (submitted) {
      entry.row.style.background = 'var(--jt-success-wash)';
      entry.row.style.boxShadow = open ? 'inset 2px 0 0 var(--jt-primary)' : '';
      return;
    }
    entry.row.style.background = open ? 'var(--jt-surface-hover)' : '';
    entry.row.style.boxShadow = open ? 'inset 2px 0 0 var(--jt-primary)' : '';
  }

  function setState(entry, kind, text) {
    entry.kind = kind;
    entry.stateText = text;
    entry.state.dataset.qaKind = kind;
    entry.state.style.color = kind === 'failed' ? 'var(--jt-danger-text)'
      : kind === 'done' ? 'var(--jt-text)'
        : 'var(--jt-text-muted)';
    if (entry.cancelButton) entry.cancelButton.hidden = kind !== 'running';
    if (entry.runButton) {
      entry.runButton.hidden = kind === 'running';
      // One label that flips (D82): no second button, no dead space before the
      // first run, and no "which one do I press".
      entry.runButton.textContent = (kind === 'done' || kind === 'failed') ? 'Rerun scan' : 'Run scan';
    }
    applyMode(entry);
  }

  /** Keep the row's status line hidden when it has no badges or ticket link. */
  function syncRowStatus(entry) {
    if (!entry || !entry.statusLine) return;
    const nodes = [entry.wizardBadge, entry.badge, entry.ticketLink];
    entry.statusLine.hidden = !nodes.some((node) => node && !node.hidden);
  }

  /**
   * The index is a list, not a report (D84). It shows a quiet badge — how many
   * findings, or Failed — and nothing else; the summary sentence, the run time
   * and the page path belong to the tool's own workspace, where there is room
   * and where the reviewer went to read them.
   */
  function applyMode(entry) {
    if (!entry || !entry.badge) return;
    const inWorkspace = activeToolId === entry.tool.id;
    const kind = entry.kind || 'not-run';

    entry.badge.hidden = inWorkspace || kind === 'not-run';
    entry.badge.textContent = badgeText(entry);
    entry.badge.dataset.qaKind = kind;
    entry.badge.classList.toggle('jt-badge--failed', kind === 'failed');

    // Always populated, so a restored result is readable without opening the
    // tool; only its visibility follows the mode.
    entry.state.dataset.qaKind = kind;
    entry.state.hidden = !inWorkspace;
    entry.meta.hidden = !inWorkspace || !entry.resultAt;
    entry.headBlock.hidden = !inWorkspace;
    // The workspace bar already says "Spelling"; repeating it beside Rerun
    // reads as a second heading (D86).
    entry.nameEl.hidden = inWorkspace;
    if (inWorkspace) renderHeadline(entry);
    mountWorkspaceExtras(entry, inWorkspace);
    if (entry.wizard) {
      renderWizardChrome(entry);
      renderWizardLayout(entry);
    }
    syncRowStatus(entry);
  }

  /**
   * Show/hide the index row header. `hidden` alone is not enough: the row line
   * has an inline `display:flex`, which outranks the UA `[hidden]` rule, so
   * the list's Scan button leaked into the workspace above the wizard (D141).
   */
  function showRowHead(entry, visible) {
    if (!entry || !entry.line) return;
    entry.line.hidden = !visible;
    entry.line.style.display = visible ? 'flex' : 'none';
  }

  /**
   * The workspace bar owns the run controls: when and where on the left, Run
   * beside them, not on a detached row above the headline (D123). In the index
   * the same nodes sit in the tool's row so Run/Badge stay one control set.
   */
  function mountWorkspaceExtras(entry, inWorkspace) {
    if (!entry || !entry.line || !entry.right) return;
    if (inWorkspace) {
      showRowHead(entry, false);
      if (entry.workspaceMounted === true) return;
      workspaceBar.appendChild(entry.meta);
      if (entry.ticketLink) workspaceBar.appendChild(entry.ticketLink);
      entry.workspaceMounted = true;
      syncRowStatus(entry);
      return;
    }
    if (entry.workspaceMounted !== true) {
      showRowHead(entry, true);
      return;
    }
    entry.headBlock.insertBefore(entry.meta, entry.detailToggle);
    if (entry.ticketLink) entry.statusLine.insertBefore(entry.ticketLink, entry.statusLine.firstChild);
    entry.workspaceMounted = false;
    showRowHead(entry, true);
    syncRowStatus(entry);
  }

  /** A count, not a sentence: the index answers "anything here?". */
  function badgeText(entry) {
    const kind = entry.kind || 'not-run';
    if (kind === 'failed') return 'Failed';
    if (kind === 'cancelled') return 'Cancelled';
    if (kind === 'running') return 'Running\u2026';
    if (kind !== 'done') return '';
    const count = (entry.rows || []).length;
    if (count === 0) return 'Clean';
    return `${count} ${count === 1 ? 'finding' : 'findings'}`;
  }

  function renderMeta(entry) {
    if (!entry.resultAt) {
      entry.meta.textContent = '';
      entry.meta.title = '';
      return;
    }
    const path = pageLabel(entry.resultUrl);
    const stale = Boolean(entry.resultUrl)
      && normalizeUrl(entry.resultUrl) !== normalizeUrl(window.location.href);
    // When and where. What was read — coverage, dictionary, skipped names —
    // is provenance, so it belongs behind Details (D86), not in the meta line.
    entry.meta.textContent = `${clockTime(entry.resultAt)} on ${path || 'this page'}${stale ? ' \u00b7 another page' : ''}`;
    entry.meta.title = stale ? `These results belong to ${entry.resultUrl}` : (entry.resultUrl || '');
    entry.meta.style.color = stale ? 'var(--jt-warning-text)' : 'var(--jt-text-faint)';
    renderHeadline(entry);
  }

  /**
   * The headline is the first thing a run has to say ("24 misspellings"); the
   * remainder — places, blocks, skipped names, the dictionary — is evidence of
   * coverage, and evidence is what Details is for (D86).
   */
  function renderHeadline(entry) {
    const text = String(entry.stateText || '');
    let head = text;
    let rest = '';
    if (entry.kind === 'done') {
      const parts = text.split(' \u00b7 ');
      head = parts.shift() || text;
      rest = parts.filter(Boolean).join(' \u00b7 ');
    }
    entry.state.textContent = head;

    // The summary tail and the tool's own detail overlap ("72 blocks" appears
    // in both), so identical segments are stated once.
    const segments = [];
    const seen = new Set();
    const add = (value) => {
      const text = String(value || '').trim();
      if (text && !seen.has(text)) {
        seen.add(text);
        segments.push(text);
      }
    };
    (rest ? rest.split(' \u00b7 ') : []).forEach(add);
    (entry.detail ? String(entry.detail).split(' \u00b7 ') : []).forEach(add);
    // A list that is on is the normal state; it is stated in Details. When it
    // is off the row says so, because that changes what the run reported.
    if (IMMEDIATE_TOOLS.has(entry.tool.id) && dictionaryEnabled) {
      add(`Custom Terms (${dictionaryWords.length})`);
    }
    entry.detailBody.textContent = segments.join(' \u00b7 ');
    entry.detailToggle.hidden = segments.length === 0;
    entry.detailToggle.textContent = entry.showDetail ? 'Details \u25be' : 'Details \u25b8';
    entry.detailToggle.setAttribute('aria-expanded', entry.showDetail ? 'true' : 'false');
    entry.detailBody.hidden = !entry.showDetail || segments.length === 0;
  }

  function raiseTotals() {
    const entries = Array.from(rows.values());
    const kept = entries.reduce((sum, entry) => (
      sum + (entry.rows || []).filter((row) => isOnTicket(entry, row)).length
    ), 0);
    const accepted = entries.reduce((sum, entry) => sum + (entry.rows || [])
      .filter((row) => kindOf(entry, row) === DECISION.STET).length, 0);
    const tools = entries.filter((entry) => (entry.rows || []).length > 0 || entry.kind !== 'not-run');
    return { kept, accepted, tools: tools.length };
  }

  /** A visible cue when the findings list has more content below the fold. */
  function updateScrollCue(entry) {
    if (!entry || !entry.rowsEl || !entry.scrollCue) return;
    const el = entry.rowsEl;
    const hasMore = !el.hidden && el.scrollHeight - el.scrollTop - el.clientHeight > 6;
    entry.scrollCue.hidden = !hasMore;
  }

  function updateFoot() {
    const done = Array.from(rows.values()).filter((entry) => entry.kind === 'done' || entry.kind === 'failed');
    const totals = raiseTotals();
    if (done.length === 0) {
      footText.textContent = 'Nothing runs until you start it.';
    } else {
      const withFindings = done.filter((entry) => (entry.rows || []).length > 0).length;
      const parts = [`${done.length} of ${QA_TOOLS.length} tools run`, `${withFindings} with findings`];
      if (totals.kept > 0) parts.push(`${totals.kept} on ticket`);
      footText.textContent = parts.join(' \u00b7 ');
    }

    viewSwitch.setCount(totals.kept);
    const sidebarSwitch = document.querySelector('#jiratack-sidebar [data-qa-switch-view="qa"]');
    if (sidebarSwitch) {
      sidebarSwitch.textContent = totals.kept > 0 ? `QA tools \u00b7 ${totals.kept}` : 'QA tools';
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
        console.log(`[JiraTack] QA projects (live): ${projects.join(', ')}`);
      })
      .catch(() => {
        // Keep the snapshot; the dialog says where it came from.
      });
  }

  /** The ticket keys this tool currently owns (copy diff has one per comparison). */
  function ticketKeysOfEntry(entry) {
    const keys = [];
    if (entry.tool.id === 'copy-diff'
      && entry.input
      && typeof entry.input.comparisons === 'function') {
      entry.input.comparisons().forEach((comparison) => {
        if (!comparison.ticketKey) return;
        if (!keys.some((item) => item.key === comparison.ticketKey)) {
          keys.push({ key: comparison.ticketKey, label: comparison.label || '' });
        }
      });
    }
    if (entry.wizard && Array.isArray(entry.wizard.submittedRecords)) {
      entry.wizard.submittedRecords.forEach((record) => {
        if (!record || !record.key) return;
        if (!keys.some((item) => item.key === record.key)) {
          keys.push({ key: record.key, label: record.label || '' });
        }
      });
    }
    if (entry.ticketKey && !keys.some((item) => item.key === entry.ticketKey)) {
      keys.unshift({ key: entry.ticketKey, label: '' });
    }
    return keys;
  }

  function formatTicketWhen(iso) {
    if (!iso) return '';
    try {
      const date = new Date(iso);
      if (!Number.isFinite(date.getTime())) return String(iso);
      return date.toLocaleString([], {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      });
    } catch (e) {
      return String(iso);
    }
  }

  function loadTicketOverlayDetails(key) {
    const request = ++ticketOverlayRequest;
    ticketOverlayLoading = true;
    ticketOverlayError = '';
    ticketOverlayTicket = null;
    renderTicketOverlay();
    if (typeof loadTicket !== 'function') {
      ticketOverlayLoading = false;
      ticketOverlayError = 'Ticket details cannot be read in this mode.';
      renderTicketOverlay();
      return;
    }
    Promise.resolve()
      .then(() => loadTicket(key))
      .then((ticket) => {
        if (request !== ticketOverlayRequest || !ticketOverlayEntry || ticketOverlayKey !== key) return;
        ticketOverlayLoading = false;
        ticketOverlayTicket = ticket && typeof ticket === 'object' ? ticket : null;
        if (!ticketOverlayTicket) ticketOverlayError = 'Jira did not return ticket details.';
        renderTicketOverlay();
      })
      .catch((e) => {
        if (request !== ticketOverlayRequest || !ticketOverlayEntry || ticketOverlayKey !== key) return;
        ticketOverlayLoading = false;
        ticketOverlayTicket = null;
        ticketOverlayError = (e && e.message) || 'Could not read the ticket from Jira.';
        renderTicketOverlay();
      });
  }

  function selectTicketOverlayKey(key) {
    if (!key || key === ticketOverlayKey) return;
    ticketOverlayKey = key;
    ticketOverlayTicket = null;
    ticketOverlayError = '';
    loadTicketOverlayDetails(key);
  }

  function openTicketOverlay(entry) {
    if (!entry) return;
    ticketOverlayEntry = entry;
    const keys = ticketKeysOfEntry(entry);
    ticketOverlayKey = keys.length > 0 ? keys[0].key : null;
    ticketOverlayTicket = null;
    ticketOverlayError = '';
    ticketOverlayLoading = false;
    closeContainerSheet();
    renderTicketOverlay();
    ticketOverlay.hidden = false;
    ticketOverlay.style.display = 'flex';
    if (ticketOverlayKey) loadTicketOverlayDetails(ticketOverlayKey);
  }

  function closeTicketOverlay() {
    if (!ticketOverlayEntry) return;
    ticketOverlayRequest += 1;
    ticketOverlayEntry = null;
    ticketOverlayKey = null;
    ticketOverlayTicket = null;
    ticketOverlayLoading = false;
    ticketOverlayError = '';
    ticketOverlay.hidden = true;
    ticketOverlay.style.display = 'none';
    ticketOverlay.textContent = '';
  }

  function renderJiraTicket(ticket) {
    const card = document.createElement('div');
    card.className = 'jt-jira-ticket';
    card.dataset.qaTicketDetail = 'true';

    const top = document.createElement('div');
    top.className = 'jt-jira-top';
    const summary = document.createElement('div');
    summary.className = 'jt-jira-summary';
    summary.dataset.qaTicketSummary = 'true';
    summary.textContent = String(ticket.summary || '(no summary)');
    top.appendChild(summary);

    const open = document.createElement('a');
    open.className = 'jt-btn jt-btn--primary jt-jira-open';
    open.href = ticketHref(ticket.key || ticketOverlayKey);
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    open.textContent = 'Open in Jira \u2197';
    open.title = 'Open this ticket in Jira';
    top.appendChild(open);
    card.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'jt-jira-meta';
    const project = ticket.project && typeof ticket.project === 'object'
      ? [ticket.project.key, ticket.project.name].filter(Boolean).join(' \u00b7 ')
      : String(ticket.project || '');
    const when = formatTicketWhen(ticket.updated);
    [
      ['Status', ticket.status && ticket.status.name],
      ['Assignee', ticket.assignee || 'Unassigned'],
      ['Reporter', ticket.reporter || '\u2014'],
      ['Priority', ticket.priority || '\u2014'],
      ['Type', ticket.issueType || '\u2014'],
      ['Project', project || '\u2014'],
      ['Updated', when || '\u2014'],
    ].forEach(([label, value]) => {
      if (!value) return;
      const row = document.createElement('div');
      row.className = 'jt-jira-fact';
      const keyEl = document.createElement('span');
      keyEl.className = 'jt-jira-fact-label';
      keyEl.textContent = label;
      const valEl = document.createElement('span');
      valEl.className = 'jt-jira-fact-value';
      valEl.dataset.qaTicketFact = String(label).toLowerCase();
      valEl.textContent = String(value);
      row.appendChild(keyEl);
      row.appendChild(valEl);
      meta.appendChild(row);
    });
    card.appendChild(meta);

    if (Array.isArray(ticket.labels) && ticket.labels.length > 0) {
      const labels = document.createElement('div');
      labels.className = 'jt-jira-labels';
      labels.textContent = `Labels: ${ticket.labels.join(', ')}`;
      card.appendChild(labels);
    }

    const descLabel = document.createElement('div');
    descLabel.className = 'jt-ticket-section';
    descLabel.textContent = 'Description';
    card.appendChild(descLabel);
    const description = document.createElement('div');
    description.className = 'jt-jira-description';
    description.dataset.qaTicketDescription = 'true';
    description.textContent = String(ticket.descriptionText || '').trim() || 'No description.';
    card.appendChild(description);
    return card;
  }

  function renderTicketOverlay() {
    const entry = ticketOverlayEntry;
    if (!entry) return;
    ticketOverlay.textContent = '';

    const head = document.createElement('div');
    head.className = 'jt-ticket-head';
    const heading = document.createElement('div');
    heading.className = 'jt-ticket-heading';
    const title = document.createElement('div');
    title.className = 'jt-ticket-title';
    title.textContent = ticketOverlayKey
      ? `Ticket \u00b7 ${ticketOverlayKey}`
      : `Ticket \u00b7 ${entry.tool.name}`;
    heading.appendChild(title);
    if (ticketOverlayKey) {
      const sub = document.createElement('div');
      sub.className = 'jt-ticket-subtitle';
      sub.textContent = entry.tool.name;
      heading.appendChild(sub);
    }
    const backControl = qaButton({
      label: '\u2190 Back',
      variant: 'ghost',
      title: 'Back to the workspace',
      dataset: { qaTicketClose: 'true' },
      onClick: closeTicketOverlay,
    });
    backControl.classList.add('jt-ticket-back');
    backControl.setAttribute('aria-label', 'Back to the workspace');
    head.appendChild(backControl);
    head.appendChild(heading);
    ticketOverlay.appendChild(head);

    const body = document.createElement('div');
    body.className = 'jt-ticket-body';

    const onRows = (entry.rows || []).filter((row) => isOnTicket(entry, row));
    const keys = ticketKeysOfEntry(entry);
    if (!ticketOverlayKey && keys.length > 0) ticketOverlayKey = keys[0].key;

    if (keys.length > 1) {
      const tabs = document.createElement('div');
      tabs.className = 'jt-ticket-tabs';
      keys.forEach((item) => {
        const active = item.key === ticketOverlayKey;
        const button = qaButton({
          label: item.label ? `${item.key} \u00b7 ${item.label}` : item.key,
          variant: active ? 'primary' : 'ghost',
          title: active ? 'Showing this ticket' : 'Show this ticket',
          dataset: { qaTicketTab: item.key },
          onClick: () => selectTicketOverlayKey(item.key),
        });
        button.classList.add('jt-ticket-tab');
        if (active) button.classList.add('jt-ticket-tab--active');
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
        tabs.appendChild(button);
      });
      body.appendChild(tabs);
    }

    const status = document.createElement('div');
    status.className = 'jt-ticket-status';
    if (keys.length > 0) {
      const noun = onRows.length === 1 ? 'finding' : 'findings';
      status.appendChild(document.createTextNode(`${onRows.length} ${noun} on `));
      keys.forEach((item, index) => {
        if (index > 0) status.appendChild(document.createTextNode(', '));
        const link = document.createElement('a');
        link.href = ticketHref(item.key);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = item.label ? `${item.key} (${item.label})` : item.key;
        link.title = 'Open this ticket in Jira';
        status.appendChild(link);
      });
    } else {
      status.textContent = 'No ticket yet \u2014 review the scan and send it to create one.';
    }
    body.appendChild(status);

    if (ticketOverlayKey) {
      const jiraHead = document.createElement('div');
      jiraHead.className = 'jt-ticket-section';
      jiraHead.textContent = 'Jira ticket';
      body.appendChild(jiraHead);
      if (ticketOverlayLoading) {
        const loading = document.createElement('div');
        loading.className = 'jt-ticket-loading';
        loading.dataset.qaTicketLoading = 'true';
        loading.textContent = `Loading ${ticketOverlayKey} from Jira\u2026`;
        body.appendChild(loading);
      } else if (ticketOverlayError) {
        const err = document.createElement('div');
        err.className = 'jt-ticket-error';
        err.dataset.qaTicketError = 'true';
        err.textContent = `Could not load ${ticketOverlayKey}: ${ticketOverlayError}`;
        body.appendChild(err);
        const retry = qaButton({
          label: 'Try again',
          variant: 'ghost',
          dataset: { qaTicketRetry: 'true' },
          onClick: () => loadTicketOverlayDetails(ticketOverlayKey),
        });
        retry.classList.add('jt-ticket-retry');
        body.appendChild(retry);
      } else if (ticketOverlayTicket) {
        body.appendChild(renderJiraTicket(ticketOverlayTicket));
      }
    }

    const onHead = document.createElement('div');
    onHead.className = 'jt-ticket-section';
    onHead.textContent = keys.length > 0 ? `On this ticket \u00b7 ${onRows.length}` : `Staged findings \u00b7 ${onRows.length}`;
    body.appendChild(onHead);

    if (onRows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'jt-ticket-empty';
      empty.textContent = keys.length > 0
        ? 'No findings have been added to the ticket yet.'
        : 'No findings are staged yet.';
      body.appendChild(empty);
    } else {
      const groups = new Map();
      onRows.forEach((row) => {
        const group = row.group || '';
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(row);
      });
      groups.forEach((groupRows, group) => {
        if (group) {
          const groupHead = document.createElement('div');
          groupHead.className = 'jt-ticket-group';
          groupHead.textContent = group;
          body.appendChild(groupHead);
        }
        groupRows.forEach((row) => {
          const item = document.createElement('div');
          item.className = 'jt-ticket-finding';
          item.dataset.qaTicketFinding = row.key;
          const text = document.createElement('div');
          text.className = 'jt-ticket-finding-text';
          text.textContent = String(row.text || '');
          item.appendChild(text);
          if (row.subtext) {
            const sub = document.createElement('div');
            sub.className = 'jt-ticket-finding-sub';
            sub.textContent = String(row.subtext);
            item.appendChild(sub);
          }
          body.appendChild(item);
        });
      });
    }

    ticketOverlay.appendChild(body);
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
      syncRowStatus(entry);
    });
  }

  function renderEpicLine() {
    epicLine.textContent = '';
    epicLine.hidden = true;
    return;
    // Legacy container line is intentionally not rendered (D125).
    // eslint-disable-next-line no-unreachable
    epicLine.hidden = !epicKey;
    if (!epicKey) return;
    const link = document.createElement('a');
    link.href = ticketHref(epicKey);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `Epic ${epicKey}`;
    link.title = 'Open the QA epic in Jira';
    link.style.cssText = 'color:var(--jt-primary);text-decoration:none;';
    epicLine.appendChild(link);
  }

  // --- the container: where tickets go (D52) -------------------------------
  const FIELD_STYLE = 'padding:2px 5px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text);font:inherit;font-size:var(--jt-text-xs);';

  function renderContainer() {
    if (!container) {
      containerText.textContent = 'No container yet \u2014 a ticket will ask where it goes.';
      containerText.title = 'Choose an epic, or a project for standalone tasks, before filing a ticket.';
      containerButton.textContent = 'Create / join an epic \u25be';
      return;
    }
    const parts = [];
    if (container.mode === 'epic') {
      parts.push(`Epic ${container.epicKey}`);
      if (container.projectKey) parts.push(container.projectKey);
    } else {
      parts.push(`Project ${container.projectKey}`);
      parts.push('no epic');
    }
    parts.push(
      container.assigneeName
        ? `assigned to ${container.assigneeName}`
        : (container.assigneeId ? 'assigned' : 'unassigned'),
    );
    containerText.textContent = parts.join(' \u00b7 ');
    containerText.title = `Tickets are raised into ${container.mode === 'epic' ? `epic ${container.epicKey}` : `project ${container.projectKey}`}. Changing it starts a new round; tickets already in Jira are left untouched.`;
    containerButton.textContent = 'Change \u25be';
  }

  function applyContainer(next) {
    const changedRound = Boolean(next) && next.roundId !== (container && container.roundId);
    container = next || null;
    epicKey = container && container.epicKey ? container.epicKey : null;
    renderContainer();
    renderEpicLine();
    if (changedRound) {
      // A new round has no associated work: every row starts unticketed. The
      // old tickets are not touched, which is the point.
      Array.from(rows.values()).forEach((entry) => {
        entry.ticketKey = null;
        entry.onTicket = new Set();
        if (entry.tool.id === 'copy-diff'
          && entry.input
          && typeof entry.input.comparisons === 'function'
          && typeof entry.input.setTicket === 'function') {
          entry.input.comparisons().forEach((comparison) => {
            if (comparison.ticketKey) entry.input.setTicket(comparison.id, null);
          });
        }
        renderRows(entry);
        renderDecisionLine(entry);
      });
      renderTicketLinks();
      updateFoot();
      renderTicketOverlay();
    }
  }

  function closeContainerSheet({ keepPending = false } = {}) {
    containerSheet.hidden = true;
    // `hidden` loses to the inline display below, so the sheet collapsed to an
    // empty strip instead of disappearing.
    containerSheet.style.display = 'none';
    containerSheet.textContent = '';
    if (!keepPending) pendingToggle = null;
    renderContainer();
  }

  function openContainerSheet() {
    containerSheet.textContent = '';
    containerSheet.hidden = false;
    containerSheet.style.display = 'flex';
    renderContainer();
    containerButton.textContent = 'Cancel \u25b4';

    if (typeof bindContainer !== 'function') {
      const note = document.createElement('div');
      note.textContent = 'Open a canvas first.';
      note.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-warning-text);';
      containerSheet.appendChild(note);
      return;
    }

    // The decision comes first: where the tickets go. Then the project that
    // owns it. A single dropdown made three behaviours look like one setting.
    const modeWrap = document.createElement('div');
    modeWrap.style.cssText = 'display:flex;flex-direction:column;gap:3px;';

    const modeCaption = document.createElement('span');
    modeCaption.textContent = 'Tickets go to';
    modeCaption.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-text-subtle);';

    const segments = document.createElement('div');
    segments.dataset.qaContainerSegments = 'true';
    segments.style.cssText = 'display:flex;border:1px solid var(--jt-border);border-radius:4px;overflow:hidden;';

    let mode = container && container.mode === 'project'
      ? 'project'
      : (container && container.epicKey ? 'epic-join' : 'epic-create');

    const projectOnlyWrap = document.createElement('label');
    projectOnlyWrap.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:4px;font-size:var(--jt-text-xs);color:var(--jt-text-muted);cursor:pointer;';
    const projectOnly = document.createElement('input');
    projectOnly.type = 'checkbox';
    projectOnly.dataset.qaContainerProjectOnly = 'true';
    projectOnly.checked = mode === 'project';
    projectOnlyWrap.appendChild(projectOnly);
    projectOnlyWrap.appendChild(document.createTextNode('File tasks without an epic'));

    const segmentButtons = {};
    [['epic-create', 'Create a new epic'], ['epic-join', 'Join an existing epic']].forEach(([id, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.qaContainerMode = id;
      button.textContent = label;
      button.style.cssText = 'flex:1 1 0;padding:4px 6px;border:none;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);font-weight:600;cursor:pointer;';
      button.addEventListener('click', () => {
        if (projectOnly.checked) return;
        mode = id;
        paintMode();
      });
      segmentButtons[id] = button;
      segments.appendChild(button);
    });

    modeWrap.appendChild(modeCaption);
    modeWrap.appendChild(segments);
    modeWrap.appendChild(projectOnlyWrap);

    const projectWrap = document.createElement('div');
    projectWrap.style.cssText = 'display:flex;flex-direction:column;gap:2px;';
    const projectCaption = document.createElement('span');
    projectCaption.textContent = 'Project';
    projectCaption.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-text-subtle);';
    projectWrap.appendChild(projectCaption);
    if (projects.length > 0) {
      const projectSelect = document.createElement('select');
      projectSelect.dataset.qaContainerProject = 'true';
      projectSelect.style.cssText = FIELD_STYLE;
      projects.forEach((key) => {
        const option = document.createElement('option');
        option.value = key;
        option.textContent = key;
        if (key === ((container && container.projectKey) || defaultProject)) option.selected = true;
        projectSelect.appendChild(option);
      });
      projectWrap.appendChild(projectSelect);
    } else {
      // A bookmarklet has no live list; the server still authorises the key.
      const projectInput = document.createElement('input');
      projectInput.dataset.qaContainerProject = 'true';
      projectInput.placeholder = 'PROJECT';
      projectInput.value = (container && container.projectKey) || defaultProject || '';
      projectInput.style.cssText = FIELD_STYLE;
      projectWrap.appendChild(projectInput);
    }

    const epicWrap = document.createElement('div');
    epicWrap.style.cssText = 'display:none;flex-direction:column;gap:3px;';
    const epicSelect = document.createElement('select');
    epicSelect.dataset.qaContainerEpic = 'true';
    epicSelect.style.cssText = FIELD_STYLE;
    const epicInput = document.createElement('input');
    epicInput.dataset.qaContainerEpicKey = 'true';
    epicInput.placeholder = 'Or paste an epic key (ET-1)';
    epicInput.style.cssText = FIELD_STYLE;
    if (container && container.epicKey) epicInput.value = container.epicKey;
    epicWrap.appendChild(epicSelect);
    epicWrap.appendChild(epicInput);

    // A live picker, not a text box resolved on save: the names come from
    // Jira's assignable users for this project as you type, so what you pick is
    // what will be set.
    const assigneeWrap = document.createElement('div');
    assigneeWrap.style.cssText = 'position:relative;display:flex;flex-direction:column;gap:2px;';
    const assigneeCaption = document.createElement('span');
    assigneeCaption.textContent = 'Assign tickets to';
    assigneeCaption.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-text-subtle);';

    const assigneeBox = document.createElement('div');
    assigneeBox.style.cssText = 'position:relative;display:flex;gap:4px;align-items:center;';

    const assignee = document.createElement('input');
    assignee.dataset.qaContainerAssignee = 'true';
    assignee.placeholder = 'Start typing a name (optional)';
    assignee.autocomplete = 'off';
    assignee.style.cssText = `${FIELD_STYLE}flex:1 1 auto;`;
    if (container && container.assigneeName) assignee.value = container.assigneeName;

    const clearAssignee = document.createElement('button');
    clearAssignee.type = 'button';
    clearAssignee.textContent = 'Clear';
    clearAssignee.hidden = !assignee.value;
    clearAssignee.style.cssText = 'padding:2px 7px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';

    const assigneeList = document.createElement('div');
    assigneeList.dataset.qaAssigneeList = 'true';
    assigneeList.setAttribute('role', 'listbox');
    assigneeList.hidden = true;
    // Absolute, so opening it does not shove Save and the tool list down.
    assigneeList.style.cssText = 'position:absolute;top:calc(100% + 3px);left:0;right:0;z-index:20;max-height:180px;overflow:auto;border:1px solid var(--jt-border);border-radius:4px;background:var(--jt-surface);box-shadow:0 6px 16px rgba(9,30,66,.22);';

    assigneeBox.appendChild(assignee);
    assigneeBox.appendChild(clearAssignee);
    assigneeBox.appendChild(assigneeList);
    assigneeWrap.appendChild(assigneeCaption);
    assigneeWrap.appendChild(assigneeBox);

    let chosenAssignee = container && container.assigneeId
      ? {
        accountId: container.assigneeId,
        displayName: container.assigneeName || container.assigneeId,
      }
      : null;
    let assigneeTimer = null;

    function hideAssigneeList() {
      assigneeList.hidden = true;
      assigneeList.textContent = '';
    }

    function renderAssigneeList(users) {
      assigneeList.textContent = '';
      if (!users || users.length === 0) {
        const empty = document.createElement('div');
        empty.dataset.qaAssigneeEmpty = 'true';
        empty.textContent = `No assignable users match "${String(assignee.value || '').trim()}".`;
        empty.style.cssText = 'padding:6px 8px;font-size:var(--jt-text-xs);color:var(--jt-text-faint);';
        assigneeList.appendChild(empty);
        assigneeList.hidden = false;
        return;
      }
      users.forEach((user) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.dataset.qaAssigneeOption = user.accountId;
        option.style.cssText = 'display:flex;align-items:center;gap:7px;width:100%;text-align:left;padding:5px 8px;border:none;border-bottom:1px solid var(--jt-surface-hover);background:var(--jt-surface);color:var(--jt-text);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
        const avatar = document.createElement('span');
        avatar.style.cssText = 'flex:0 0 auto;width:18px;height:18px;border-radius:50%;overflow:hidden;background:var(--jt-primary-wash);color:var(--jt-primary-text);font:600 9px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;text-align:center;';
        if (user.avatarUrl) {
          const image = document.createElement('img');
          image.src = user.avatarUrl;
          image.alt = '';
          image.width = 18;
          image.height = 18;
          image.style.cssText = 'display:block;width:18px;height:18px;border-radius:50%;object-fit:cover;';
          avatar.appendChild(image);
        } else {
          avatar.textContent = String(user.displayName || user.accountId || '?')
            .split(/\s+/).map((part) => part.charAt(0)).join('').slice(0, 2).toUpperCase();
        }
        option.appendChild(avatar);
        option.appendChild(document.createTextNode(user.displayName || user.accountId));
        // mousedown would blur the input and close the list before the click.
        option.addEventListener('mousedown', (event) => event.preventDefault());
        option.addEventListener('click', (event) => {
          event.stopPropagation();
          chosenAssignee = { accountId: user.accountId, displayName: user.displayName || user.accountId };
          assignee.value = chosenAssignee.displayName;
          clearAssignee.hidden = false;
          hideAssigneeList();
          error.hidden = true;
        });
        assigneeList.appendChild(option);
      });
      assigneeList.hidden = false;
    }

    function searchAssignableUsers() {
      const projectKey = String(currentProject() || '').trim().toUpperCase();
      const query = String(assignee.value || '').trim();
      if (typeof findUsers !== 'function' || !projectKey || query.length < 2) {
        hideAssigneeList();
        return;
      }
      Promise.resolve(findUsers(projectKey, query))
        .then((users) => {
          // A later keystroke wins; an older response must not reopen the list.
          if (String(assignee.value || '').trim() !== query) return;
          renderAssigneeList(Array.isArray(users) ? users : []);
        })
        .catch(() => hideAssigneeList());
    }

    assignee.addEventListener('input', () => {
      chosenAssignee = null;
      clearAssignee.hidden = !assignee.value;
      if (assigneeTimer) window.clearTimeout(assigneeTimer);
      assigneeTimer = window.setTimeout(searchAssignableUsers, 220);
    });
    assignee.addEventListener('blur', () => {
      window.setTimeout(hideAssigneeList, 120);
    });
    clearAssignee.addEventListener('click', (event) => {
      event.stopPropagation();
      chosenAssignee = null;
      assignee.value = '';
      clearAssignee.hidden = true;
      hideAssigneeList();
    });

    const error = document.createElement('div');
    error.dataset.qaContainerError = 'true';
    error.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-danger-text);';
    error.hidden = true;

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;';
    const save = document.createElement('button');
    save.type = 'button';
    save.dataset.qaContainerSave = 'true';
    save.textContent = 'Save';
    save.style.cssText = 'padding:2px 10px;border:1px solid var(--jt-primary);border-radius:3px;background:var(--jt-primary);color:var(--jt-surface);font:inherit;font-size:var(--jt-text-xs);font-weight:600;cursor:pointer;';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'padding:2px 10px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
    cancel.addEventListener('click', (event) => {
      event.stopPropagation();
      closeContainerSheet();
    });
    actions.appendChild(save);
    actions.appendChild(cancel);

    function showError(message) {
      error.textContent = message;
      error.hidden = false;
    }

    let epicRequest = 0;
    async function refreshEpics() {
      // Always reset: a stale list from another project is worse than none.
      epicRequest += 1;
      const request = epicRequest;
      epicSelect.textContent = '';
      const projectKey = String(currentProject() || '').trim().toUpperCase();
      if (!projectKey) return;
      const loading = document.createElement('option');
      loading.value = '';
      loading.textContent = 'Loading epics\u2026';
      epicSelect.appendChild(loading);
      if (typeof listEpics !== 'function') return;
      try {
        const epics = await listEpics(projectKey);
        if (request !== epicRequest) return;
        // Completed epics are not a place to file new work, even if the query
        // ever returns one.
        const open = epics.filter((epic) => !/^done$/i.test(String(epic.statusCategory || '')));
        epicSelect.textContent = '';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = open.length > 0 ? 'Choose an epic' : `No open epics in ${projectKey}`;
        epicSelect.appendChild(placeholder);
        open.forEach((epic) => {
          const option = document.createElement('option');
          option.value = epic.key;
          option.textContent = `${epic.key} \u00b7 ${epic.summary || 'Epic'}`;
          epicSelect.appendChild(option);
        });
        if (container && container.epicKey && open.some((epic) => epic.key === container.epicKey)) {
          epicSelect.value = container.epicKey;
        }
      } catch (e) {
        if (request !== epicRequest) return;
        epicSelect.textContent = '';
      }
    }

    function paintMode() {
      const project = projectOnly.checked;
      if (project) mode = 'project';
      else if (mode === 'project') mode = 'epic-create';
      Object.entries(segmentButtons).forEach(([id, button]) => {
        const on = !project && mode === id;
        button.disabled = project;
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
        button.style.background = on ? '#0c66e4' : '#fff';
        button.style.color = on ? '#ffffff' : (project ? '#a5adba' : 'var(--jt-text-muted)');
        button.style.fontWeight = on ? '700' : '600';
      });
      const joining = !project && mode === 'epic-join';
      // Inline display, because `hidden` loses to an inline style.
      epicWrap.style.display = joining ? 'flex' : 'none';
      if (joining) refreshEpics();
    }

    function currentProject() {
      const control = projectWrap.querySelector('[data-qa-container-project]');
      return control ? control.value : '';
    }

    projectOnly.addEventListener('change', paintMode);
    projectWrap.addEventListener('change', () => {
      if (mode === 'epic-join' && !projectOnly.checked) refreshEpics();
    });

    save.addEventListener('click', async (event) => {
      event.stopPropagation();
      error.hidden = true;
      const projectKey = String(currentProject() || '').trim().toUpperCase();
      if (!projectKey) {
        showError('Choose a project first.');
        return;
      }
      const payload = { projectKey };
      if (projectOnly.checked || mode === 'project') {
        payload.mode = 'project';
      } else {
        payload.mode = 'epic';
        payload.action = mode === 'epic-join' ? 'join' : 'create';
        if (payload.action === 'join') {
          payload.epicKey = String(epicSelect.value || epicInput.value || '').trim().toUpperCase();
          if (!payload.epicKey) {
            showError('Choose an epic, or paste its key.');
            return;
          }
        }
      }
      const assigneeText = String(assignee.value || '').trim();
      if (assigneeText && !chosenAssignee) {
        // Text with no choice behind it would silently mean "unassigned".
        showError('Choose a name from the list, or clear the field.');
        return;
      }
      if (chosenAssignee) {
        payload.assigneeId = chosenAssignee.accountId;
        payload.assigneeName = chosenAssignee.displayName;
      }
      save.disabled = true;
      save.textContent = 'Saving\u2026';
      try {
        const result = await bindContainer(payload);
        applyContainer((result && result.container) || null);
        closeContainerSheet({ keepPending: true });
        const pending = pendingToggle;
        pendingToggle = null;
        if (pending) toggleFindingRow(pending.entry, pending.row);
      } catch (e) {
        showError((e && e.message) || 'Could not save the container.');
      } finally {
        save.disabled = false;
        save.textContent = 'Save';
      }
    });

    containerSheet.appendChild(modeWrap);
    containerSheet.appendChild(projectWrap);
    containerSheet.appendChild(epicWrap);
    containerSheet.appendChild(assigneeWrap);
    containerSheet.appendChild(error);
    containerSheet.appendChild(actions);
    paintMode();
  }

  containerButton.addEventListener('click', (event) => {
    event.stopPropagation();
    if (containerSheet.hidden) openContainerSheet();
    else closeContainerSheet();
  });

  // --- D125: per-tool scan wizard -------------------------------------------
  // Two accordions (Ticket + Scan) inside each tool's workspace. The ticket
  // form defines the ticket without creating anything; the scan stages
  // findings; the ticket accordion reopens in review mode with an editable
  // generated description and attachments; Submit is the only Jira write.
  // Language stays plain: Project, Assign to, Parent epic, Staged, Reviewed,
  // Submitted. No container/round/bind vocabulary reaches the UI.

  function pagePathOf(url) {
    try {
      const parsed = new URL(url || window.location.href);
      const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
      return path || '/';
    } catch (e) {
      return '/';
    }
  }

  function defaultSummaryFor(tool) {
    const head = `[${pagePathOf(window.location.href)}] [${tool ? tool.name : 'QA'}]`;
    return head.length <= 250 ? head : `${head.slice(0, 249)}\u2026`;
  }

  function defaultTicketFor(tool) {
    return {
      projectKey: '',
      issueTypeId: '',
      issueTypeName: '',
      summary: defaultSummaryFor(tool),
      parent: { mode: 'none', epicKey: '', newEpicSummary: '' },
      values: {},
    };
  }

  function createWizardState(tool) {
    return {
      active: false,
      opened: false,
      open: null,
      ticketMode: 'setup',
      ticket: defaultTicketFor(tool),
      stagedFindings: new Map(),
      skippedWords: [],
      scanAt: null,
      cycleAt: null,
      scanCompleted: false,
      descriptionText: '',
      descriptionEdited: false,
      descriptionStale: false,
      lastGeneratedText: '',
      attachments: [],
      attachmentCaptureStarted: false,
      screenshotFailed: false,
      submitting: false,
      submitError: '',
      setupError: '',
      savedError: '',
      focusSummaryPending: false,
      meta: null,
      metaLoading: false,
      metaError: '',
      metaToken: 0,
      schema: null,
      schemaLoading: false,
      schemaError: '',
      fieldsToken: 0,
      epicList: null,
      epicLoading: false,
      epicError: '',
      epicToken: 0,
      submitted: false,
      submittedRecords: [],
      submittedFindingKeys: new Set(),
      submittedBaseline: '',
      submittedLabel: 'Submitted',
      dirty: false,
      initialized: false,
      saveTimer: null,
      saveSeq: 0,
    };
  }

  function normalizeTicketFromServer(input, tool) {
    const base = defaultTicketFor(tool);
    if (!input || typeof input !== 'object') return base;
    const parent = input.parent && typeof input.parent === 'object' ? input.parent : {};
    return {
      projectKey: typeof input.projectKey === 'string' ? input.projectKey.toUpperCase() : '',
      issueTypeId: typeof input.issueTypeId === 'string' ? input.issueTypeId : '',
      issueTypeName: typeof input.issueTypeName === 'string' ? input.issueTypeName : '',
      summary: typeof input.summary === 'string' ? input.summary : base.summary,
      parent: {
        mode: parent.mode === 'existing' || parent.mode === 'create' ? parent.mode : 'none',
        epicKey: typeof parent.epicKey === 'string' ? parent.epicKey : '',
        newEpicSummary: typeof parent.newEpicSummary === 'string' ? parent.newEpicSummary : '',
      },
      values: input.values && typeof input.values === 'object' ? { ...input.values } : {},
    };
  }

  function assigneeDisplayOf(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object') return value.displayName || value.accountId || '';
    return '';
  }

  function assigneeAccountOf(value) {
    if (!value) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'object') {
      const id = value.accountId != null ? value.accountId : value.id;
      return id == null ? '' : String(id).trim();
    }
    return '';
  }

  function valueIsBlank(value) {
    if (value == null) return true;
    if (typeof value === 'string') return value.trim().length === 0;
    if (Array.isArray(value)) return value.length === 0;
    if (typeof value === 'object') return Object.keys(value).length === 0;
    return false;
  }

  function stableJson(value) {
    if (value == null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }

  function labelForRow(entry, row) {
    if (!entry || entry.tool.id !== 'copy-diff' || !row || !row.finding) return '';
    const id = row.finding.evidence && row.finding.evidence.comparison;
    if (!id || !entry.input || typeof entry.input.comparisons !== 'function') return '';
    const hit = entry.input.comparisons().find((comparison) => comparison.id === id);
    return hit ? String(hit.label || '') : '';
  }

  function stagedEntriesOf(entry) {
    const out = [];
    const w = entry.wizard;
    const seen = new Set();
    (entry.rows || []).forEach((row) => {
      if (!row || !row.finding || !entry.onTicket.has(row.key) || seen.has(row.key)) return;
      seen.add(row.key);
      out.push({ label: labelForRow(entry, row), finding: row.finding });
    });
    w.stagedFindings.forEach((saved, key) => {
      if (!entry.onTicket.has(key) || seen.has(key) || !saved || !saved.finding) return;
      seen.add(key);
      out.push({ label: saved.label || '', finding: saved.finding });
    });
    return out;
  }

  function wizardStateOf(entry) {
    if (!entry || !entry.wizard) return 'not-started';
    const w = entry.wizard;
    if (w.submitted && entry.ticketKey) return 'submitted';
    if (w.scanCompleted || w.scanAt) return 'reviewed';
    if (w.dirty || w.stagedFindings.size > 0 || w.descriptionEdited) return 'draft';
    return 'not-started';
  }

  function baselineString(entry) {
    const w = entry.wizard;
    const staged = stagedEntriesOf(entry)
      .map((item) => `${item.label || ''}|${item.finding && item.finding.key}`)
      .sort();
    return stableJson({
      ticket: {
        projectKey: w.ticket.projectKey,
        issueTypeId: w.ticket.issueTypeId,
        issueTypeName: w.ticket.issueTypeName,
        summary: w.ticket.summary,
        parent: w.ticket.parent,
        values: w.ticket.values,
      },
      staged,
      descriptionText: w.descriptionText,
      descriptionEdited: w.descriptionEdited,
    });
  }

  function isDirtySinceSubmit(entry) {
    const w = entry && entry.wizard;
    if (!w || !w.submitted) return false;
    if (!w.submittedBaseline) return true;
    return baselineString(entry) !== w.submittedBaseline;
  }

  function markWizardDirty(entry, { save = true } = {}) {
    const w = entry && entry.wizard;
    if (!w) return;
    w.dirty = true;
    if (save) scheduleWizardDraftSave(entry);
    renderWizardChrome(entry);
    if (w.ticketMode === 'review' && w.wizardRefs && w.wizardRefs.submitButton) {
      renderReviewMeta(entry);
    }
  }

  function scheduleWizardDraftSave(entry) {
    const w = entry && entry.wizard;
    if (!w || typeof saveDraft !== 'function') return;
    if (w.saveTimer) window.clearTimeout(w.saveTimer);
    w.saveTimer = window.setTimeout(() => {
      w.saveTimer = null;
      void saveWizardDraftNow(entry);
    }, 550);
  }

  function draftSnapshotOf(entry) {
    const w = entry.wizard;
    return {
      ticket: {
        projectKey: w.ticket.projectKey,
        issueTypeId: w.ticket.issueTypeId,
        issueTypeName: w.ticket.issueTypeName,
        summary: w.ticket.summary,
        parent: { ...w.ticket.parent },
        values: { ...w.ticket.values },
      },
      staged: stagedEntriesOf(entry).map((item) => ({ label: item.label || '', finding: item.finding })),
      skippedWords: w.skippedWords.slice(),
      descriptionText: w.descriptionText,
      descriptionEdited: w.descriptionEdited,
      scanAt: w.scanAt,
      cycleAt: w.cycleAt,
    };
  }

  async function saveWizardDraftNow(entry) {
    const w = entry && entry.wizard;
    if (!w || typeof saveDraft !== 'function') return;
    if (w.saveTimer) {
      window.clearTimeout(w.saveTimer);
      w.saveTimer = null;
    }
    const seq = ++w.saveSeq;
    try {
      await saveDraft(entry.tool.id, draftSnapshotOf(entry));
      if (seq === w.saveSeq) {
        w.savedError = '';
      }
    } catch (e) {
      if (seq !== w.saveSeq) return;
      w.savedError = (e && e.message) || 'Could not save draft';
    }
    renderWizardChrome(entry);
  }

  function applyDraftToEntry(entry, draft) {
    if (!draft || typeof draft !== 'object') return;
    const w = entry.wizard;
    if (draft.ticket) {
      w.ticket = normalizeTicketFromServer(draft.ticket, entry.tool);
      if (!w.ticket.summary) w.ticket.summary = defaultSummaryFor(entry.tool);
    }
    w.skippedWords = Array.isArray(draft.skippedWords)
      ? draft.skippedWords.map((word) => String(word || '').slice(0, 40)).filter(Boolean).slice(0, 20)
      : [];
    w.stagedFindings = new Map();
    entry.onTicket = new Set();
    (Array.isArray(draft.staged) ? draft.staged : []).forEach((item) => {
      const finding = item && item.finding;
      if (!finding || !finding.key) return;
      entry.onTicket.add(finding.key);
      w.stagedFindings.set(finding.key, { finding, label: typeof item.label === 'string' ? item.label : '' });
    });
    w.scanAt = typeof draft.scanAt === 'string' ? draft.scanAt : null;
    w.cycleAt = typeof draft.cycleAt === 'string' ? draft.cycleAt : null;
    w.scanCompleted = Boolean(w.scanAt);
    w.descriptionText = typeof draft.descriptionText === 'string' ? draft.descriptionText : '';
    w.descriptionEdited = draft.descriptionEdited === true;
    w.descriptionStale = false;
    w.lastGeneratedText = '';
    w.dirty = true;
    w.draftUpdatedAt = draft.updatedAt || null;
    if (!w.submitted) w.ticketMode = w.scanCompleted ? 'review' : 'setup';
    w.initialized = false;
  }

  function applySubmittedToEntry(entry, records) {
    if (!Array.isArray(records) || records.length === 0) return;
    const w = entry.wizard;
    const sorted = records.slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const primary = sorted[0];
    w.submittedRecords = sorted;
    entry.ticketKey = primary.key || null;
    w.submitted = Boolean(entry.ticketKey);
    w.ticket = normalizeTicketFromServer(primary.ticket, entry.tool);
    w.stagedFindings = new Map();
    entry.onTicket = new Set();
    sorted.forEach((record) => {
      (Array.isArray(record.staged) ? record.staged : []).forEach((item) => {
        const finding = item && item.finding;
        if (!finding || !finding.key) return;
        entry.onTicket.add(finding.key);
        if (!w.stagedFindings.has(finding.key)) {
          w.stagedFindings.set(finding.key, { finding, label: typeof item.label === 'string' ? item.label : '' });
        }
      });
    });
    w.skippedWords = Array.isArray(primary.skippedWords) ? primary.skippedWords.slice() : [];
    w.descriptionText = typeof primary.descriptionText === 'string' ? primary.descriptionText : '';
    w.descriptionEdited = primary.descriptionEdited === true;
    w.scanAt = typeof primary.scanAt === 'string' ? primary.scanAt : null;
    w.cycleAt = typeof primary.cycleAt === 'string' ? primary.cycleAt : null;
    w.scanCompleted = true;
    w.submittedFindingKeys = new Set(entry.onTicket);
    w.submittedBaseline = baselineString(entry);
    w.submittedLabel = 'Submitted';
    w.ticketMode = 'review';
    w.initialized = false;
    if (entry.tool.id === 'copy-diff' && entry.input && typeof entry.input.setTickets === 'function') {
      const comps = typeof entry.input.comparisons === 'function' ? entry.input.comparisons() : [];
      const tickets = sorted.map((record) => ({ key: record.key, tool: entry.tool.id, label: record.label || '' }));
      comps.forEach((comp) => {
        const hit = tickets.find((ticket) => ticket.label === comp.label);
        if (hit && typeof entry.input.setTicket === 'function') entry.input.setTicket(comp.id, hit.key);
      });
    }
  }

  function wizardCachedProjectMeta(projectKey) {
    const key = String(projectKey || '').trim().toUpperCase();
    return key ? projectMetaCache.get(key) || null : null;
  }

  async function loadProjectMeta(entry, projectKey) {
    const key = String(projectKey || '').trim().toUpperCase();
    const w = entry.wizard;
    if (!key) return null;
    const cached = projectMetaCache.get(key);
    if (cached) return cached;
    if (typeof qaCreateMeta !== 'function') {
      throw new Error('Ticket fields cannot be read in this mode.');
    }
    const data = await qaCreateMeta({ projectKey: key });
    const meta = {
      projectKey: key,
      issueTypes: Array.isArray(data && data.issueTypes) ? data.issueTypes : [],
      epicType: data && data.epicType ? data.epicType : null,
    };
    projectMetaCache.set(key, meta);
    return meta;
  }

  async function loadTypeFields(entry, projectKey, issueTypeId) {
    const key = `${String(projectKey || '').toUpperCase()}:${String(issueTypeId || '')}`;
    const cached = fieldMetaCache.get(key);
    if (cached) return cached;
    if (typeof qaCreateMeta !== 'function') {
      throw new Error('Ticket fields cannot be read in this mode.');
    }
    const data = await qaCreateMeta({ projectKey, issueTypeId });
    const schema = { fields: Array.isArray(data && data.fields) ? data.fields : [] };
    fieldMetaCache.set(key, schema);
    return schema;
  }

  function refreshProjectMeta(entry, projectKey, { autoType = false } = {}) {
    const w = entry.wizard;
    const key = String(projectKey || '').trim().toUpperCase();
    if (!key) return;
    const token = ++w.metaToken;
    w.metaLoading = true;
    w.metaError = '';
    w.meta = projectMetaCache.get(key) || null;
    renderWizardChrome(entry);
    if (w.open === 'ticket') renderTicketBody(entry);
    Promise.resolve()
      .then(() => loadProjectMeta(entry, key))
      .then(async (meta) => {
        if (token !== w.metaToken || w.ticket.projectKey !== key) return;
        w.meta = meta;
        w.metaLoading = false;
        if (w.ticket.parent.mode === 'create' && (!meta.epicType || !meta.epicType.safe)) {
          w.ticket.parent.mode = 'none';
          w.ticket.parent.epicKey = '';
        }
        if (w.ticket.parent.mode === 'existing' && !meta.epicType) {
          w.ticket.parent.mode = 'none';
          w.ticket.parent.epicKey = '';
        }
        let typeId = w.ticket.issueTypeId;
        if (!meta.issueTypes.some((type) => type.id === typeId)) {
          typeId = '';
          if (autoType && meta.issueTypes.length > 0) {
            const preferred = meta.issueTypes.find((type) => !type.isEpic && !type.subtask && /^task$/i.test(type.name))
              || meta.issueTypes.find((type) => !type.isEpic && !type.subtask)
              || meta.issueTypes[0];
            typeId = preferred.id;
          }
        }
        if (typeId) {
          const type = meta.issueTypes.find((item) => item.id === typeId);
          w.ticket.issueTypeId = typeId;
          w.ticket.issueTypeName = type ? type.name : (w.ticket.issueTypeName || '');
          await refreshTypeFieldsFor(entry, key, typeId);
        } else {
          w.schema = null;
          w.schemaLoading = false;
          renderWizardChrome(entry);
          if (w.open === 'ticket') renderTicketBody(entry);
        }
      })
      .catch((e) => {
        if (token !== w.metaToken) return;
        w.metaLoading = false;
        w.metaError = (e && e.message) || 'Could not read the project ticket types.';
        renderWizardChrome(entry);
        if (w.open === 'ticket') renderTicketBody(entry);
      });
  }

  function refreshTypeFieldsFor(entry, projectKey, typeId) {
    const w = entry.wizard;
    const token = ++w.fieldsToken;
    w.schemaLoading = true;
    w.schemaError = '';
    w.schema = fieldMetaCache.get(`${String(projectKey || '').toUpperCase()}:${String(typeId || '')}`) || null;
    renderWizardChrome(entry);
    if (w.open === 'ticket') renderTicketBody(entry);
    return Promise.resolve()
      .then(() => loadTypeFields(entry, projectKey, typeId))
      .then((schema) => {
        if (token !== w.fieldsToken || w.ticket.projectKey !== projectKey || w.ticket.issueTypeId !== typeId) return;
        w.schema = schema;
        w.schemaLoading = false;
        renderWizardChrome(entry);
        if (w.open === 'ticket') renderTicketBody(entry);
      })
      .catch((e) => {
        if (token !== w.fieldsToken) return;
        w.schemaLoading = false;
        w.schemaError = (e && e.message) || 'Could not read the required fields for this ticket type.';
        renderWizardChrome(entry);
        if (w.open === 'ticket') renderTicketBody(entry);
      });
  }

  function refreshEpicList(entry) {
    const w = entry.wizard;
    const projectKey = w.ticket.projectKey;
    if (!projectKey) return;
    if (epicListCache.has(projectKey)) {
      w.epicList = epicListCache.get(projectKey);
      w.epicLoading = false;
      w.epicError = '';
      return;
    }
    if (typeof listEpics !== 'function') {
      w.epicList = [];
      return;
    }
    const token = ++w.epicToken;
    w.epicLoading = true;
    w.epicError = '';
    renderWizardChrome(entry);
    if (w.open === 'ticket') renderTicketBody(entry);
    Promise.resolve()
      .then(() => listEpics(projectKey))
      .then((list) => {
        if (token !== w.epicToken) return;
        const open = (Array.isArray(list) ? list : []).filter((epic) => !/^done$/i.test(String(epic.statusCategory || '')));
        epicListCache.set(projectKey, open);
        w.epicList = open;
        w.epicLoading = false;
        w.epicError = '';
        renderWizardChrome(entry);
        if (w.open === 'ticket') renderTicketBody(entry);
      })
      .catch((e) => {
        if (token !== w.epicToken) return;
        w.epicLoading = false;
        w.epicError = (e && e.message) || 'Could not read the epics for this project.';
        renderWizardChrome(entry);
        if (w.open === 'ticket') renderTicketBody(entry);
      });
  }

  function ensureWizardDefaults(entry) {
    const w = entry.wizard;
    if (!w.opened) w.opened = true;
    if (!w.ticket.projectKey) {
      const fallback = defaultProject || projects[0] || '';
      if (fallback) {
        w.ticket.projectKey = fallback;
        if (!w.meta && !w.metaLoading && !w.metaError) refreshProjectMeta(entry, fallback, { autoType: true });
      }
    } else if (!w.meta && !w.metaLoading && !w.metaError) {
      refreshProjectMeta(entry, w.ticket.projectKey, { autoType: !w.ticket.issueTypeId });
    } else if (w.ticket.issueTypeId && !w.schema && !w.schemaLoading && !w.schemaError) {
      refreshTypeFieldsFor(entry, w.ticket.projectKey, w.ticket.issueTypeId);
    }
    if (w.ticket.parent.mode === 'existing' && !w.epicList && !w.epicLoading && !w.epicError) {
      refreshEpicList(entry);
    }
  }

  function selectProjectByUser(entry, rawKey) {
    const w = entry.wizard;
    const key = String(rawKey || '').trim().toUpperCase();
    if (key === w.ticket.projectKey && (w.meta || !key)) return;
    w.ticket.projectKey = key;
    w.ticket.issueTypeId = '';
    w.ticket.issueTypeName = '';
    w.ticket.parent = { mode: 'none', epicKey: '', newEpicSummary: '' };
    const summary = w.ticket.summary;
    w.ticket.values = {};
    w.ticket.summary = summary;
    w.schema = null;
    w.schemaError = '';
    w.meta = projectMetaCache.get(key) || null;
    w.metaError = '';
    w.epicList = null;
    w.epicError = '';
    markWizardDirty(entry);
    if (!key) {
      renderWizardChrome(entry);
      if (w.open === 'ticket') renderTicketBody(entry);
      return;
    }
    refreshProjectMeta(entry, key, { autoType: true });
  }

  function selectIssueTypeByUser(entry, typeId) {
    const w = entry.wizard;
    const id = String(typeId || '');
    w.ticket.issueTypeId = id;
    const type = w.meta && w.meta.issueTypes.find((item) => item.id === id);
    w.ticket.issueTypeName = type ? type.name : '';
    if (type && type.isEpic && w.ticket.parent.mode !== 'none') {
      w.ticket.parent = { mode: 'none', epicKey: '', newEpicSummary: '' };
    }
    const summary = w.ticket.summary;
    const labels = w.ticket.values && w.ticket.values.labels;
    w.ticket.values = {};
    if (labels !== undefined) w.ticket.values.labels = labels;
    w.ticket.summary = summary;
    w.schema = null;
    w.schemaError = '';
    markWizardDirty(entry);
    if (!id || !w.ticket.projectKey) {
      renderWizardChrome(entry);
      if (w.open === 'ticket') renderTicketBody(entry);
      return;
    }
    refreshTypeFieldsFor(entry, w.ticket.projectKey, id);
  }

  function toggleWizardAccordion(entry, section) {
    const w = entry.wizard;
    const next = w.open === section ? null : section;
    w.open = next;
    if (next === 'ticket') {
      ensureWizardDefaults(entry);
      if (w.ticketMode === 'setup') renderTicketBody(entry);
      else if (w.ticketMode === 'review') prepareReviewBody(entry);
    }
    renderWizardChrome(entry);
    renderWizardLayout(entry);
  }

  function openWizardSection(entry, section) {
    const w = entry.wizard;
    if (!w) return;
    w.active = true;
    w.opened = true;
    w.open = section;
    if (section === 'ticket') {
      ensureWizardDefaults(entry);
      if (w.ticketMode === 'setup') renderTicketBody(entry);
      else prepareReviewBody(entry);
    }
    renderWizardChrome(entry);
    renderWizardLayout(entry);
  }

  function openWizardForEntry(entry) {
    if (!entry) return;
    if (!canKeep()) {
      syncCanvasGate();
      return;
    }
    if (activeToolId !== entry.tool.id || entry.details.hidden) openWorkspace(entry);
    const w = entry.wizard;
    const state = wizardStateOf(entry);
    w.active = true;
    w.opened = true;
    if (state === 'submitted') {
      w.ticketMode = 'review';
      openWizardSection(entry, 'ticket');
      prepareReviewBody(entry);
    } else if (state === 'reviewed') {
      w.ticketMode = 'review';
      openWizardSection(entry, 'scan');
    } else {
      w.ticketMode = 'setup';
      openWizardSection(entry, 'ticket');
    }
  }

  function openTicketSetup(entry) {
    const w = entry.wizard;
    w.ticketMode = 'setup';
    openWizardSection(entry, 'ticket');
    if (w.wizardRefs && w.wizardRefs.summaryInput) {
      try { w.wizardRefs.summaryInput.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  function openScanSection(entry) {
    openWizardSection(entry, 'scan');
  }

  function acceptedCountOf(entry) {
    return (entry && Array.isArray(entry.rows) ? entry.rows : [])
      .filter((row) => row && row.finding && kindOf(entry, row) === DECISION.STET)
      .length;
  }

  function wizardGeneratedDescription(entry) {
    const w = entry.wizard;
    const entries = stagedEntriesOf(entry);
    const cycleAt = w.cycleAt || w.scanAt || new Date().toISOString();
    return buildQaDescriptionText({
      toolId: entry.tool.id,
      toolName: entry.tool.name,
      label: '',
      findings: entries.map((item) => item.finding),
      cycleAt,
      reviewerName: reviewerName || '',
      accepted: acceptedCountOf(entry),
      skippedWords: w.skippedWords,
    });
  }

  function syncGeneratedDescription(entry, { force = false } = {}) {
    const w = entry.wizard;
    const generated = wizardGeneratedDescription(entry);
    if (w.descriptionEdited && !force) {
      if (w.lastGeneratedText && generated !== w.lastGeneratedText) {
        w.descriptionStale = true;
      }
      return generated;
    }
    w.descriptionText = generated;
    w.lastGeneratedText = generated;
    w.descriptionStale = false;
    const refs = w.wizardRefs;
    if (refs && refs.descInput && refs.descInput.value !== generated) refs.descInput.value = generated;
    return generated;
  }

  function regenerateDescription(entry) {
    const w = entry.wizard;
    const generated = wizardGeneratedDescription(entry);
    w.descriptionText = generated;
    w.lastGeneratedText = generated;
    w.descriptionEdited = false;
    w.descriptionStale = false;
    if (w.wizardRefs && w.wizardRefs.descInput) w.wizardRefs.descInput.value = generated;
    markWizardDirty(entry);
    refreshReviewMeta(entry);
  }

  function attemptSummaryFocus(entry) {
    const w = entry ? entry.wizard : null;
    if (!w || !w.focusSummaryPending || w.open !== 'ticket' || w.ticketMode !== 'review') return false;
    if (w.metaLoading || w.schemaLoading) return false;
    const refs = w.wizardRefs;
    const target = refs && refs.summaryInput;
    if (!target || !target.isConnected) return false;
    if (refs.ticketBody && refs.ticketBody.hidden) return false;
    let style = null;
    try { style = window.getComputedStyle(target); } catch (e) { style = null; }
    if (style && (style.visibility === 'hidden' || style.display === 'none')) return false;
    try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (err) { /* ignore */ } }
    if (document.activeElement === target) {
      w.focusSummaryPending = false;
      return true;
    }
    return false;
  }

  function scheduleSummaryFocusRetry(entry) {
    const w = entry ? entry.wizard : null;
    if (!w || w.focusRetryTimer) return;
    let tries = 0;
    w.focusRetryTimer = window.setTimeout(function retry() {
      w.focusRetryTimer = null;
      if (!w.focusSummaryPending) return;
      if (attemptSummaryFocus(entry)) return;
      tries += 1;
      if (tries < 30) scheduleSummaryFocusRetry(entry);
    }, 80);
  }

  function prepareReviewBody(entry) {
    const w = entry.wizard;
    w.ticketMode = 'review';
    if (!w.descriptionEdited) syncGeneratedDescription(entry);
    else {
      const generated = wizardGeneratedDescription(entry);
      if (w.lastGeneratedText && generated !== w.lastGeneratedText) w.descriptionStale = true;
      if (!w.lastGeneratedText) w.lastGeneratedText = generated;
    }
    if (!w.attachmentCaptureStarted && w.attachments.length === 0) {
      w.attachmentCaptureStarted = true;
      startScreenshotCapture(entry);
    }
    w.focusSummaryPending = true;
    renderTicketBody(entry);
    renderWizardChrome(entry);
    renderWizardLayout(entry);
    if (!attemptSummaryFocus(entry)) scheduleSummaryFocusRetry(entry);
  }

  function openReviewSection(entry) {
    const w = entry.wizard;
    w.ticketMode = 'review';
    openWizardSection(entry, 'ticket');
  }

  function wizardBackStep(entry) {
    const w = entry.wizard;
    if (!w) return;
    if (w.open === 'ticket' && w.ticketMode === 'review') {
      openWizardSection(entry, 'scan');
      return;
    }
    if (w.open === 'scan') {
      openTicketSetup(entry);
      return;
    }
    if (w.open === 'ticket' && w.ticketMode === 'setup') {
      closeWorkspace();
      return;
    }
    if (w.open === 'ticket') {
      openWizardSection(entry, 'scan');
      return;
    }
    closeWorkspace();
  }

  function renderWizardChrome(entry) {
    const w = entry && entry.wizard;
    if (!w) return;
    const refs = w.wizardRefs;
    if (refs) {
      const open = w.open;
      if (refs.ticketBody) refs.ticketBody.hidden = open !== 'ticket';
      if (refs.scanBody) refs.scanBody.hidden = open !== 'scan';
      if (refs.back) refs.back.hidden = !open || activeToolId !== entry.tool.id;
      if (refs.ticketHead) {
        refs.ticketHead.setAttribute('aria-expanded', open === 'ticket' ? 'true' : 'false');
        const caret = refs.ticketHead.querySelector('.jt-accordion-caret');
        if (caret) caret.textContent = open === 'ticket' ? '\u25be' : '\u25b8';
      }
      if (refs.scanHead) {
        refs.scanHead.setAttribute('aria-expanded', open === 'scan' ? 'true' : 'false');
        const caret = refs.scanHead.querySelector('.jt-accordion-caret');
        if (caret) caret.textContent = open === 'scan' ? '\u25be' : '\u25b8';
      }
      if (refs.ticketTitle) {
        refs.ticketTitle.textContent = w.ticketMode === 'review'
          ? (w.submitted ? 'Ticket' : 'Review ticket')
          : '1. Ticket';
      }
      if (refs.scanTitle) refs.scanTitle.textContent = '2. Scan';
      if (refs.ticketSummary) {
        const parts = [];
        if (w.submitted && entry.ticketKey) parts.push(entry.ticketKey);
        parts.push(w.ticket.projectKey || 'No project');
        parts.push(w.ticket.issueTypeName || 'Ticket type');
        const assignee = assigneeDisplayOf(w.ticket.values && w.ticket.values.assignee);
        parts.push(assignee || 'Unassigned');
        if (w.ticket.parent.mode === 'existing' && w.ticket.parent.epicKey) parts.push(`Epic ${w.ticket.parent.epicKey}`);
        else if (w.ticket.parent.mode === 'create') parts.push('New epic');
        refs.ticketSummary.textContent = parts.join(' \u00b7 ');
      }
      if (refs.scanSummary) {
        const rows = entry.rows || [];
        let text;
        if (entry.running) text = 'Running\u2026';
        else if (entry.kind === 'failed') text = 'Failed';
        else if (w.scanCompleted) {
          if (rows.length === 0) text = 'Reviewed \u2014 no findings';
          else {
            const staged = entry.onTicket.size;
            text = `${rows.length} ${rows.length === 1 ? 'finding' : 'findings'}${staged > 0 ? ` \u00b7 ${staged} staged` : ''}`;
          }
        } else if (entry.kind === 'done') {
          text = `${rows.length} ${rows.length === 1 ? 'finding' : 'findings'}`;
        } else text = 'Not run';
        refs.scanSummary.textContent = text;
      }
      if (refs.message) {
        const rows = entry.rows || [];
        const scanDone = w.scanCompleted && !entry.running;
        const showMessage = scanDone && entry.onTicket.size === 0;
        refs.message.hidden = !showMessage;
        if (showMessage && refs.messageText) {
          refs.messageText.textContent = rows.length === 0
            ? `Reviewed for ${entry.tool.name} \u2014 no findings`
            : `Reviewed for ${entry.tool.name} \u2014 no findings to send`;
        }
      }
      if (refs.reviewBar) {
        const rows = entry.rows || [];
        const scanDone = w.scanCompleted && !entry.running;
        const staged = entry.onTicket.size;
        const showBar = scanDone && staged > 0 && rows.length > 0;
        refs.reviewBar.hidden = !showBar;
        if (showBar && refs.reviewButton) {
          refs.reviewButton.textContent = (w.submitted && isDirtySinceSubmit(entry))
            ? `Review changes (${staged} staged)`
            : `Review ticket (${staged} staged)`;
        }
      }
    }
    paintWizardChrome(entry);
  }

  function renderWizardLayout(entry) {
    const w = entry ? entry.wizard : null;
    if (!w) return;
    renderWizardChrome(entry);
    const refs = w.wizardRefs;
    if (!refs) return;
    const inWorkspace = activeToolId === entry.tool.id;
    const open = inWorkspace ? w.open : null;
    if (refs.ticketBody) refs.ticketBody.hidden = open !== 'ticket';
    if (refs.scanBody) refs.scanBody.hidden = open !== 'scan';
    if (refs.back) refs.back.hidden = !open;
    if (refs.el) refs.el.hidden = !inWorkspace;
    if (entry.headBlock) {
      entry.headBlock.hidden = !(inWorkspace && open === 'scan');
    }
    if (open === 'ticket' && w.focusSummaryPending) {
      if (!attemptSummaryFocus(entry) && !w.metaLoading && !w.schemaLoading) scheduleSummaryFocusRetry(entry);
    }
  }

  function syncCanvasGate() {
    const available = canKeep();
    canvasNotice.hidden = available;
    Array.from(rows.values()).forEach((entry) => {
      if (!entry.createButton) return;
      entry.createButton.disabled = !available;
      entry.createButton.title = !available
        ? 'Open a canvas first'
        : (entry.ticketKey
          ? 'Open this ticket form and its submitted ticket'
          : 'Open the ticket form and scan this page');
    });
  }

  function paintWizardChrome(entry) {
    if (!entry) return;
    const state = wizardStateOf(entry);
    entry.wizardState = state;
    if (entry.wizardBadge) {
      entry.wizardBadge.hidden = (!entry.wizard || state === 'not-started' || activeToolId === entry.tool.id);
      entry.wizardBadge.textContent = state === 'draft' ? 'Draft'
        : state === 'reviewed' ? 'Reviewed'
          : state === 'submitted' ? 'Submitted' : '';
      entry.wizardBadge.dataset.qaWizardState = state;
      syncRowStatus(entry);
    }
    if (entry.createButton) {
      const label = entry.ticketKey ? 'Open ticket' : 'Scan';
      if (entry.createButton.textContent !== label) entry.createButton.textContent = label;
      const available = canKeep();
      entry.createButton.disabled = !available;
      entry.createButton.title = !available
        ? 'Open a canvas first'
        : (entry.ticketKey
          ? 'Open this ticket form and its submitted ticket'
          : 'Open the ticket form and scan this page');
    }
    applyRowTint(entry, activeToolId === entry.tool.id);
  }

  function ticketValidation(entry, { includeUnsupported = true } = {}) {
    const w = entry.wizard;
    const t = w.ticket;
    const errors = [];
    const unsupported = [];
    if (!t.projectKey) errors.push('Choose a project.');
    if (!t.issueTypeId) errors.push('Choose a ticket type.');
    if (!String(t.summary || '').trim()) errors.push('Enter a summary.');
    if (t.parent.mode === 'existing' && !t.parent.epicKey) errors.push('Choose an existing epic.');
    if (t.parent.mode === 'create') {
      const epicType = w.meta && w.meta.epicType;
      if (!epicType) errors.push('This project has no epic type.');
      else if (!epicType.safe) {
        const names = Array.isArray(epicType.blockedFields) ? epicType.blockedFields : [];
        errors.push(names.length > 0
          ? `This project's epic type requires ${names.join(', ')}. Create the epic in Jira first, then choose it here.`
          : 'Create the epic in Jira first, then choose it here.');
      }
    }
    const fields = w.schema && Array.isArray(w.schema.fields) ? w.schema.fields : [];
    fields.forEach((field) => {
      if (!field) return;
      if (field.id === 'summary' || field.id === 'project' || field.id === 'issuetype' || field.id === 'parent'
        || field.id === 'reporter' || field.id === 'description' || field.kind === 'auto' || field.kind === 'description') return;
      if (field.id === 'labels') return;
      if (field.kind === 'unsupported') {
        if (field.required) unsupported.push(field.name || field.id);
        return;
      }
      if (!field.required) return;
      if (field.id === 'assignee') {
        if (!assigneeAccountOf(t.values.assignee)) errors.push('Choose an assignee.');
        return;
      }
      if (field.id === 'priority') {
        if (valueIsBlank(t.values.priority)) errors.push(`Choose ${field.name || 'Priority'}.`);
        return;
      }
      if (valueIsBlank(t.values[field.id])) errors.push(`Fill in ${field.name || field.id}.`);
    });
    let blockReason = '';
    if (includeUnsupported && unsupported.length > 0) {
      blockReason = `Jira requires ${unsupported.join(', ')} for this ticket type, and JiraTack cannot set ${unsupported.length === 1 ? 'it' : 'them'} yet. Create the ticket in Jira, or choose another ticket type.`;
    }
    return { errors, unsupported, blockReason };
  }

  function submitBlockReason(entry) {
    const w = entry.wizard;
    if (w.metaLoading || w.schemaLoading) return 'Loading ticket fields\u2026';
    const check = ticketValidation(entry, { includeUnsupported: true });
    if (check.blockReason) return check.blockReason;
    if (check.errors.length > 0) return check.errors[0];
    return '';
  }

  function submitTicketButton(entry, label) {
    const button = qaButton({
      label,
      variant: 'primary',
      dataset: { qaSubmitTicket: entry.tool.id },
      disabled: label !== 'Send to Jira' && label !== 'Update ticket',
    });
    button.style.fontWeight = '600';
    return button;
  }

  function createUserPicker(entry, field) {
    const w = entry.wizard;
    const wrap = document.createElement('div');
    wrap.className = 'jt-field jt-wizard-picker';
    const label = document.createElement('span');
    label.className = 'jt-field-label';
    label.textContent = field.id === 'assignee' ? 'Assign to' : (field.name || field.id);
    if (field.required) {
      const mark = document.createElement('span');
      mark.className = 'jt-wizard-required';
      mark.textContent = ' *';
      label.appendChild(mark);
    }
    wrap.appendChild(label);

    const box = document.createElement('div');
    box.className = 'jt-wizard-picker-box';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'jt-field-input';
    input.autocomplete = 'off';
    input.placeholder = 'Start typing a name (optional)';
    input.dataset.qaField = field.id;
    if (field.id === 'assignee') input.dataset.qaAssigneeInput = 'true';
    input.setAttribute('aria-label', label.textContent.replace(' *', ''));
    const clear = qaButton({ label: 'Clear', variant: 'ghost', dataset: { qaAssigneeClear: field.id } });
    clear.hidden = true;
    const list = document.createElement('div');
    list.className = 'jt-wizard-picker-list';
    list.dataset.qaAssigneeList = field.id;
    list.setAttribute('role', 'listbox');
    list.hidden = true;

    let chosen = w.ticket.values[field.id] || null;
    let timer = null;
    if (chosen) input.value = assigneeDisplayOf(chosen);

    function hideList() {
      list.hidden = true;
      list.textContent = '';
    }

    function renderList(users) {
      list.textContent = '';
      if (!users || users.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'jt-wizard-note';
        empty.textContent = `No assignable users match "${String(input.value || '').trim()}".`;
        list.appendChild(empty);
        list.hidden = false;
        return;
      }
      users.forEach((user) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'jt-wizard-picker-option';
        option.dataset.qaAssigneeOption = user.accountId;
        option.textContent = user.displayName || user.accountId;
        option.addEventListener('mousedown', (event) => event.preventDefault());
        option.addEventListener('click', (event) => {
          event.stopPropagation();
          chosen = { accountId: user.accountId, displayName: user.displayName || user.accountId };
          input.value = chosen.displayName;
          clear.hidden = false;
          hideList();
          w.ticket.values[field.id] = chosen;
          markWizardDirty(entry);
        });
        list.appendChild(option);
      });
      list.hidden = false;
    }

    function searchUsersList() {
      const projectKey = String(w.ticket.projectKey || '').trim().toUpperCase();
      const query = String(input.value || '').trim();
      if (typeof findUsers !== 'function' || !projectKey || query.length < 2) {
        hideList();
        return;
      }
      findUsers(projectKey, query)
        .then((users) => {
          if (String(input.value || '').trim() !== query) return;
          renderList(Array.isArray(users) ? users : []);
        })
        .catch(() => hideList());
    }

    input.addEventListener('input', () => {
      chosen = null;
      w.ticket.values[field.id] = null;
      clear.hidden = !input.value;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(searchUsersList, 220);
      markWizardDirty(entry);
    });
    input.addEventListener('blur', () => {
      window.setTimeout(hideList, 120);
    });
    clear.addEventListener('click', (event) => {
      event.stopPropagation();
      chosen = null;
      w.ticket.values[field.id] = null;
      input.value = '';
      clear.hidden = true;
      hideList();
      markWizardDirty(entry);
    });

    box.appendChild(input);
    box.appendChild(clear);
    box.appendChild(list);
    wrap.appendChild(box);
    return wrap;
  }

  function createFieldWidget(entry, field) {
    const w = entry.wizard;
    if (!field || !field.id) return null;
    if (field.kind === 'description' || field.kind === 'auto') return null;
    if (field.kind === 'user') return createUserPicker(entry, field);

    const wrap = document.createElement('div');
    wrap.className = 'jt-field';
    wrap.dataset.qaFieldWrap = field.id;
    const label = document.createElement('span');
    label.className = 'jt-field-label';
    label.textContent = field.id === 'assignee' ? 'Assign to' : (field.name || field.id);
    if (field.required) {
      const mark = document.createElement('span');
      mark.className = 'jt-wizard-required';
      mark.textContent = ' *';
      label.appendChild(mark);
    }
    wrap.appendChild(label);

    if (field.kind === 'unsupported') {
      const note = document.createElement('div');
      note.className = 'jt-wizard-error';
      note.dataset.qaUnsupportedField = field.id;
      note.textContent = 'Jira requires this field for this ticket type, but JiraTack cannot set it yet.';
      wrap.appendChild(note);
      return wrap;
    }

    const current = w.ticket.values[field.id];

    if (field.kind === 'select') {
      const select = document.createElement('select');
      select.className = 'jt-field-input';
      select.dataset.qaField = field.id;
      select.required = Boolean(field.required);
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = field.required ? 'Choose\u2026' : 'None';
      select.appendChild(placeholder);
      (field.allowedValues || []).forEach((option) => {
        const node = document.createElement('option');
        node.value = option.id || option.value || option.name;
        node.textContent = option.name || option.value || option.id;
        if (current != null && (String(current) === node.value
          || String(current) === option.id
          || String(current) === option.value
          || String(current) === option.name)) {
          node.selected = true;
        }
        select.appendChild(node);
      });
      select.addEventListener('change', () => {
        w.ticket.values[field.id] = select.value || '';
        markWizardDirty(entry);
      });
      wrap.appendChild(select);
      return wrap;
    }

    if (field.kind === 'multiselect') {
      const select = document.createElement('select');
      select.className = 'jt-field-input';
      select.dataset.qaField = field.id;
      select.multiple = true;
      select.size = Math.min(4, Math.max(2, (field.allowedValues || []).length));
      select.required = Boolean(field.required);
      const selected = new Set((Array.isArray(current) ? current : (current ? [current] : [])).map(String));
      (field.allowedValues || []).forEach((option) => {
        const node = document.createElement('option');
        node.value = option.id || option.value || option.name;
        node.textContent = option.name || option.value || option.id;
        if (selected.has(node.value) || selected.has(option.id) || selected.has(option.value)) node.selected = true;
        select.appendChild(node);
      });
      select.addEventListener('change', () => {
        w.ticket.values[field.id] = Array.from(select.selectedOptions).map((option) => option.value);
        markWizardDirty(entry);
      });
      wrap.appendChild(select);
      return wrap;
    }

    if (field.kind === 'labels') {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'jt-field-input';
      input.dataset.qaField = field.id;
      input.placeholder = 'comma, separated';
      input.value = Array.isArray(current) ? current.join(', ') : (typeof current === 'string' ? current : '');
      input.addEventListener('input', () => {
        w.ticket.values[field.id] = input.value;
        markWizardDirty(entry);
      });
      wrap.appendChild(input);
      return wrap;
    }

    if (field.kind === 'date') {
      const input = document.createElement('input');
      input.type = 'date';
      input.className = 'jt-field-input';
      input.dataset.qaField = field.id;
      input.value = typeof current === 'string' ? current : '';
      input.addEventListener('input', () => {
        w.ticket.values[field.id] = input.value;
        markWizardDirty(entry);
      });
      wrap.appendChild(input);
      return wrap;
    }

    const input = document.createElement('input');
    input.type = field.kind === 'number' ? 'number' : 'text';
    input.className = 'jt-field-input';
    input.dataset.qaField = field.id;
    if (field.required) input.required = true;
    input.value = current == null ? '' : String(current);
    input.addEventListener('input', () => {
      w.ticket.values[field.id] = input.value;
      markWizardDirty(entry);
    });
    wrap.appendChild(input);
    return wrap;
  }

  function buildTicketField(entry, field) {
    return createFieldWidget(entry, field);
  }

  function renderReviewMeta(entry) {
    const w = entry.wizard;
    const refs = w.wizardRefs;
    if (!refs) return;
    if (refs.descEdited) {
      refs.descEdited.hidden = !w.descriptionEdited;
    }
    if (refs.descStale) {
      refs.descStale.hidden = !w.descriptionStale;
      refs.descStale.textContent = w.descriptionStale
        ? 'Findings changed after you edited this description. Regenerate from findings?'
        : '';
    }
    if (refs.regenButton) {
      refs.regenButton.hidden = !w.descriptionEdited;
    }
    if (refs.submitError) {
      const reason = w.submitError || '';
      refs.submitError.hidden = !reason;
      refs.submitError.textContent = reason;
    }
    if (refs.submitBlock) {
      const reason = submitBlockReason(entry);
      refs.submitBlock.hidden = !reason || Boolean(w.submitError);
      refs.submitBlock.textContent = reason ? `Send is blocked: ${reason}` : '';
    }
    if (refs.submitButton) {
      const reason = submitBlockReason(entry);
      refs.submitButton.disabled = Boolean(w.submitting || reason);
      refs.submitButton.textContent = w.submitting
        ? (w.submitted ? 'Updating\u2026' : 'Sending\u2026')
        : (w.submitted ? 'Update ticket' : 'Send to Jira');
      refs.submitButton.title = reason || '';
    }
    if (refs.savedError) {
      refs.savedError.hidden = !w.savedError;
      refs.savedError.textContent = w.savedError ? `Draft not saved: ${w.savedError}` : '';
    }
    if (refs.submittedLine) {
      refs.submittedLine.hidden = !(w.submitted && entry.ticketKey);
      if (w.submitted && entry.ticketKey) {
        refs.submittedLine.textContent = '';
        const strong = document.createElement('strong');
        strong.textContent = `${w.submittedLabel || 'Submitted'} \u00b7 `;
        refs.submittedLine.appendChild(strong);
        const link = document.createElement('a');
        link.href = ticketHref(entry.ticketKey);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = entry.ticketKey;
        refs.submittedLine.appendChild(link);
      }
    }
  }

  function refreshReviewMeta(entry) {
    renderReviewMeta(entry);
    renderWizardChrome(entry);
  }

  function buildDescriptionSection(entry) {
    const w = entry.wizard;
    const wrap = document.createElement('div');
    wrap.className = 'jt-wizard-description';
    const label = document.createElement('div');
    label.className = 'jt-field-label';
    label.textContent = 'Description';
    const edited = document.createElement('span');
    edited.className = 'jt-wizard-edited';
    edited.dataset.qaDescEdited = 'true';
    edited.textContent = 'Edited by you';
    edited.hidden = !w.descriptionEdited;
    label.appendChild(edited);
    wrap.appendChild(label);

    const stale = document.createElement('div');
    stale.className = 'jt-wizard-note jt-wizard-warning';
    stale.dataset.qaDescStale = 'true';
    stale.hidden = !w.descriptionStale;
    const staleText = document.createElement('span');
    staleText.textContent = w.descriptionStale
      ? 'Findings changed after you edited this description. Regenerate from findings?'
      : '';
    stale.appendChild(staleText);
    wrap.appendChild(stale);

    const regen = qaButton({
      label: 'Regenerate from findings',
      variant: 'ghost',
      dataset: { qaRegenerate: entry.tool.id },
      onClick: () => regenerateDescription(entry),
    });
    regen.hidden = !w.descriptionEdited;
    wrap.appendChild(regen);

    const textarea = document.createElement('textarea');
    textarea.className = 'jt-field-input jt-wizard-textarea';
    textarea.dataset.qaWizardDescription = entry.tool.id;
    textarea.rows = 10;
    textarea.value = w.descriptionText || '';
    textarea.addEventListener('input', () => {
      w.descriptionText = textarea.value;
      const generated = wizardGeneratedDescription(entry);
      if (textarea.value !== generated) {
        w.descriptionEdited = true;
        w.descriptionStale = false;
        w.lastGeneratedText = generated;
      } else {
        w.descriptionEdited = false;
        w.descriptionStale = false;
      }
      markWizardDirty(entry);
      renderReviewMeta(entry);
      renderWizardChrome(entry);
    });
    wrap.appendChild(textarea);
    w.wizardRefs.descInput = textarea;
    w.wizardRefs.descEdited = edited;
    w.wizardRefs.descStale = stale;
    w.wizardRefs.regenButton = regen;
    return wrap;
  }

  function formatAttachmentName(fileName) {
    return String(fileName || 'attachment').slice(0, 120);
  }

  function renderAttachments(entry) {
    const w = entry.wizard;
    const refs = w.wizardRefs;
    if (!refs || !refs.attachmentsList) return;
    const list = refs.attachmentsList;
    list.textContent = '';
    (w.attachments || []).forEach((att) => {
      const item = document.createElement('div');
      item.className = 'jt-attachment-item';
      item.dataset.qaAttachment = att.id;
      const name = document.createElement('span');
      name.className = 'jt-attachment-name';
      name.textContent = att.name || 'Attachment';
      item.appendChild(name);
      const status = document.createElement('span');
      status.className = 'jt-attachment-status';
      status.dataset.qaAttachmentStatus = att.status || 'ready';
      if (att.status === 'capturing') status.textContent = 'Capturing\u2026';
      else if (att.status === 'reading') status.textContent = 'Reading\u2026';
      else if (att.status === 'uploading') status.textContent = 'Uploading\u2026';
      else if (att.status === 'attached') status.textContent = 'Attached';
      else if (att.status === 'failed') {
        status.textContent = `Failed${att.error ? ` \u2014 ${att.error}` : ''}`;
        status.setAttribute('role', 'alert');
        status.classList.add('jt-attachment-failed');
      } else if (att.status === 'pending') status.textContent = 'Ready';
      else status.textContent = 'Ready';
      item.appendChild(status);
      if (att.status === 'failed' && entry.ticketKey) {
        const retry = qaButton({
          label: 'Retry',
          variant: 'ghost',
          dataset: { qaAttachmentRetry: att.id },
          onClick: () => {
            if (att.kind === 'screenshot' && !att.dataUrl) {
              retryScreenshotCapture(entry, att);
            } else {
              uploadAttachmentItem(entry, att, entry.ticketKey);
            }
          },
        });
        item.appendChild(retry);
      }
      if (att.status !== 'uploading' && att.status !== 'attached' && att.status !== 'capturing') {
        const remove = qaButton({
          label: 'Remove',
          variant: 'ghost',
          dataset: { qaAttachmentRemove: att.id },
          onClick: () => {
            w.attachments = w.attachments.filter((item) => item.id !== att.id);
            renderAttachments(entry);
          },
        });
        item.appendChild(remove);
      }
      list.appendChild(item);
    });
    if (w.screenshotFailed && !w.attachments.some((att) => att.kind === 'screenshot')) {
      const note = document.createElement('div');
      note.className = 'jt-wizard-note jt-wizard-warning';
      note.dataset.qaScreenshotFailed = 'true';
      note.textContent = 'Page screenshot could not be captured. You can still submit and attach files.';
      list.appendChild(note);
    }
    if (refs.attachmentsCount) {
      refs.attachmentsCount.textContent = `${w.attachments.length} of ${MAX_ATTACHMENTS_PER_TICKET} files`;
    }
  }

  function nextAttachmentId(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  function startScreenshotCapture(entry) {
    const w = entry.wizard;
    if (typeof capturePageScreenshot !== 'function') return;
    const item = {
      id: 'screenshot',
      kind: 'screenshot',
      name: 'Page screenshot',
      filename: 'jiratack-page.png',
      mimeType: 'image/png',
      dataUrl: null,
      status: 'capturing',
    };
    w.attachments = w.attachments.filter((att) => att.kind !== 'screenshot');
    w.attachments.unshift(item);
    w.screenshotFailed = false;
    renderAttachments(entry);
    Promise.resolve()
      .then(() => capturePageScreenshot())
      .then((dataUrl) => {
        if (!dataUrl) {
          item.status = 'failed';
          item.error = 'Could not capture this page.';
          w.screenshotFailed = true;
        } else {
          item.dataUrl = dataUrl;
          const mime = /^data:([^;]+)/.exec(dataUrl);
          item.mimeType = mime ? mime[1] : 'image/png';
          const ext = item.mimeType === 'image/jpeg' ? 'jpg' : (item.mimeType === 'image/webp' ? 'webp' : 'png');
          item.filename = `jiratack-page.${ext}`;
          item.status = 'ready';
          item.error = '';
        }
        renderAttachments(entry);
        renderReviewMeta(entry);
        attemptSummaryFocus(entry);
      })
      .catch(() => {
        item.status = 'failed';
        item.error = 'Could not capture this page.';
        w.screenshotFailed = true;
        renderAttachments(entry);
        attemptSummaryFocus(entry);
      });
  }

  function retryScreenshotCapture(entry, att) {
    att.status = 'capturing';
    att.error = '';
    renderAttachments(entry);
    Promise.resolve()
      .then(() => (typeof capturePageScreenshot === 'function' ? capturePageScreenshot() : null))
      .then((dataUrl) => {
        if (!dataUrl) {
          att.status = 'failed';
          att.error = 'Could not capture this page.';
          entry.wizard.screenshotFailed = true;
        } else {
          att.dataUrl = dataUrl;
          const mime = /^data:([^;]+)/.exec(dataUrl);
          att.mimeType = mime ? mime[1] : 'image/png';
          att.filename = `jiratack-page.${att.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`;
          att.status = 'ready';
          att.error = '';
          entry.wizard.screenshotFailed = false;
        }
        renderAttachments(entry);
      })
      .catch(() => {
        att.status = 'failed';
        att.error = 'Could not capture this page.';
        renderAttachments(entry);
      });
  }

  function readFileDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('Could not read the file.'));
      reader.readAsDataURL(file);
    });
  }

  async function addAttachmentFiles(entry, files) {
    const w = entry.wizard;
    const incoming = Array.from(files || []);
    let remaining = MAX_ATTACHMENTS_PER_TICKET - w.attachments.length;
    for (const file of incoming) {
      if (remaining <= 0) break;
      remaining -= 1;
      const item = {
        id: nextAttachmentId('file'),
        kind: 'file',
        name: formatAttachmentName(file.name),
        filename: formatAttachmentName(file.name),
        mimeType: file.type || 'application/octet-stream',
        dataUrl: null,
        status: 'reading',
      };
      w.attachments.push(item);
      renderAttachments(entry);
      try {
        item.dataUrl = await readFileDataUrl(file);
        item.status = 'ready';
      } catch (e) {
        item.status = 'failed';
        item.error = (e && e.message) || 'Could not read the file.';
      }
      renderAttachments(entry);
    }
  }

  function uploadAttachmentItem(entry, att, ticketKey) {
    if (!att || !ticketKey) return;
    if (typeof attachFile !== 'function') {
      att.status = 'failed';
      att.error = 'Attachments are not available in this mode.';
      renderAttachments(entry);
      return;
    }
    if (!att.dataUrl) {
      att.status = 'failed';
      att.error = 'The file has no data to upload.';
      renderAttachments(entry);
      return;
    }
    att.status = 'uploading';
    att.error = '';
    renderAttachments(entry);
    Promise.resolve()
      .then(() => attachFile({
        ticketKey,
        dataUrl: att.dataUrl,
        filename: att.filename || att.name,
        mimeType: att.mimeType || 'application/octet-stream',
      }))
      .then(() => {
        att.status = 'attached';
        att.error = '';
      })
      .catch((e) => {
        att.status = 'failed';
        att.error = (e && e.message) || 'Upload failed.';
      })
      .finally(() => {
        renderAttachments(entry);
        renderReviewMeta(entry);
        renderWizardChrome(entry);
      });
  }

  function startAttachmentUploads(entry, ticketKey) {
    const w = entry.wizard;
    (w.attachments || []).forEach((att) => {
      if (!att.dataUrl || att.status === 'attached' || att.status === 'uploading') return;
      uploadAttachmentItem(entry, att, ticketKey);
    });
  }

  function buildAttachmentsSection(entry) {
    const w = entry.wizard;
    const wrap = document.createElement('div');
    wrap.className = 'jt-wizard-attachments';
    const head = document.createElement('div');
    head.className = 'jt-field-label';
    head.textContent = 'Attachments';
    const count = document.createElement('span');
    count.className = 'jt-wizard-note';
    count.dataset.qaAttachmentCount = 'true';
    count.textContent = `${w.attachments.length} of ${MAX_ATTACHMENTS_PER_TICKET} files`;
    head.appendChild(document.createTextNode(' \u00b7 '));
    head.appendChild(count);
    wrap.appendChild(head);

    const note = document.createElement('div');
    note.className = 'jt-wizard-note';
    note.textContent = 'Uploaded after the ticket exists. A failed upload never blocks the ticket \u2014 retry it here.';
    wrap.appendChild(note);

    const list = document.createElement('div');
    list.className = 'jt-attachment-list';
    list.dataset.qaAttachmentList = true;
    wrap.appendChild(list);

    const attachRow = document.createElement('div');
    attachRow.className = 'jt-wizard-actions';
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.dataset.qaAttachmentInput = entry.tool.id;
    input.hidden = true;
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      input.value = '';
      void addAttachmentFiles(entry, files);
    });
    const attach = qaButton({
      label: 'Attach files',
      dataset: { qaAttachFiles: entry.tool.id },
      onClick: () => {
        if (w.attachments.length >= MAX_ATTACHMENTS_PER_TICKET) return;
        input.click();
      },
    });
    attach.disabled = w.attachments.length >= MAX_ATTACHMENTS_PER_TICKET;
    attachRow.appendChild(attach);
    attachRow.appendChild(input);
    wrap.appendChild(attachRow);

    w.wizardRefs.attachmentsList = list;
    w.wizardRefs.attachmentsCount = count;
    w.wizardRefs.attachButton = attach;
    w.wizardRefs.attachmentInput = input;
    renderAttachments(entry);
    return wrap;
  }

  function renderTicketBody(entry) {
    const w = entry.wizard;
    const refs = w.wizardRefs;
    if (!refs || !refs.ticketBody) return;
    const body = refs.ticketBody;
    body.textContent = '';
    w.wizardRefs.descInput = null;
    w.wizardRefs.descEdited = null;
    w.wizardRefs.descStale = null;
    w.wizardRefs.regenButton = null;
    w.wizardRefs.attachmentsList = null;
    w.wizardRefs.attachmentsCount = null;
    w.wizardRefs.submitButton = null;
    w.wizardRefs.submitBlock = null;
    w.wizardRefs.submitError = null;
    w.wizardRefs.savedError = null;
    w.wizardRefs.submittedLine = null;

    if (!w.initialized) {
      w.initialized = true;
      window.setTimeout(() => {
        if (!entry.wizard.meta && !entry.wizard.metaLoading && !entry.wizard.metaError) {
          ensureWizardDefaults(entry);
        }
      }, 0);
    }
    const review = w.ticketMode === 'review';
    const t = w.ticket;

    const form = document.createElement('div');
    form.className = 'jt-wizard-form';
    form.dataset.qaTicketForm = entry.tool.id;

    if (review && w.submitted) {
      const submittedLine = document.createElement('div');
      submittedLine.className = 'jt-wizard-submitted';
      submittedLine.dataset.qaSubmittedLine = true;
      form.appendChild(submittedLine);
      w.wizardRefs.submittedLine = submittedLine;
    }

    const row1 = document.createElement('div');
    row1.className = 'jt-field-row';

    const projectField = document.createElement('label');
    projectField.className = 'jt-field';
    const projectLabel = document.createElement('span');
    projectLabel.className = 'jt-field-label';
    projectLabel.textContent = 'Project';
    const mark = document.createElement('span');
    mark.className = 'jt-wizard-required';
    mark.textContent = ' *';
    projectLabel.appendChild(mark);
    projectField.appendChild(projectLabel);
    if (review) {
      const readonly = document.createElement('input');
      readonly.type = 'text';
      readonly.className = 'jt-field-input';
      readonly.value = t.projectKey || '';
      readonly.disabled = true;
      readonly.title = 'Go back to Ticket setup to change project or type';
      projectField.appendChild(readonly);
    } else if (projects.length > 0) {
      const select = document.createElement('select');
      select.className = 'jt-field-input';
      select.dataset.qaWizardProject = entry.tool.id;
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Choose a project';
      select.appendChild(placeholder);
      const keys = projects.slice();
      if (t.projectKey && !keys.includes(t.projectKey)) keys.unshift(t.projectKey);
      keys.forEach((key) => {
        const option = document.createElement('option');
        option.value = key;
        option.textContent = key;
        if (key === t.projectKey) option.selected = true;
        select.appendChild(option);
      });
      select.addEventListener('change', () => selectProjectByUser(entry, select.value));
      projectField.appendChild(select);
    } else {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'jt-field-input';
      input.dataset.qaWizardProject = entry.tool.id;
      input.placeholder = 'PROJECT';
      input.value = t.projectKey || '';
      input.addEventListener('change', () => selectProjectByUser(entry, input.value));
      projectField.appendChild(input);
    }
    row1.appendChild(projectField);

    const typeField = document.createElement('label');
    typeField.className = 'jt-field';
    const typeLabel = document.createElement('span');
    typeLabel.className = 'jt-field-label';
    typeLabel.textContent = 'Ticket type';
    const typeMark = document.createElement('span');
    typeMark.className = 'jt-wizard-required';
    typeMark.textContent = ' *';
    typeLabel.appendChild(typeMark);
    typeField.appendChild(typeLabel);
    const typeSelect = document.createElement('select');
    typeSelect.className = 'jt-field-input';
    typeSelect.dataset.qaWizardType = entry.tool.id;
    typeSelect.disabled = review || w.metaLoading || !w.meta;
    if (!w.meta || w.metaLoading) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = w.metaLoading ? 'Loading\u2026' : 'Choose a project first';
      typeSelect.appendChild(option);
    } else {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Choose a ticket type';
      typeSelect.appendChild(placeholder);
      w.meta.issueTypes.forEach((type) => {
        const option = document.createElement('option');
        option.value = type.id;
        option.textContent = type.name + (type.subtask ? ' (sub-task)' : '');
        if (type.id === t.issueTypeId) option.selected = true;
        typeSelect.appendChild(option);
      });
    }
    typeSelect.addEventListener('change', () => selectIssueTypeByUser(entry, typeSelect.value));
    typeField.appendChild(typeSelect);
    row1.appendChild(typeField);
    form.appendChild(row1);

    if (w.metaError) {
      const error = document.createElement('div');
      error.className = 'jt-wizard-error';
      error.textContent = w.metaError;
      form.appendChild(error);
    }
    if (w.schemaError) {
      const error = document.createElement('div');
      error.className = 'jt-wizard-error';
      error.textContent = w.schemaError;
      form.appendChild(error);
    }

    const selectedType = w.meta && w.meta.issueTypes.find((type) => type.id === t.issueTypeId);
    const isEpicTicket = Boolean(selectedType && selectedType.isEpic);
    if (!isEpicTicket) {
      const parentWrap = document.createElement('div');
      parentWrap.className = 'jt-field';
      const parentLabel = document.createElement('span');
      parentLabel.className = 'jt-field-label';
      parentLabel.textContent = 'Parent epic';
      parentWrap.appendChild(parentLabel);
      const epicType = w.meta && w.meta.epicType;
      if (review) {
        const summary = document.createElement('div');
        summary.className = 'jt-wizard-note';
        summary.textContent = t.parent.mode === 'existing' && t.parent.epicKey
          ? `Epic ${t.parent.epicKey}`
          : (t.parent.mode === 'create' ? 'Create a new epic' : 'None \u2014 standalone ticket');
        parentWrap.appendChild(summary);
      } else if (!w.meta || !epicType) {
        const note = document.createElement('div');
        note.className = 'jt-wizard-note';
        note.textContent = w.metaLoading ? 'Loading\u2026' : 'This project has no epic type \u2014 tickets are standalone.';
        parentWrap.appendChild(note);
      } else {
        const parentSelect = document.createElement('select');
        parentSelect.className = 'jt-field-input';
        parentSelect.dataset.qaWizardParentMode = entry.tool.id;
        const options = [
          ['none', 'None'],
          ['existing', 'Existing epic'],
          ['create', 'Create new epic'],
        ];
        options.forEach(([value, text]) => {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = text;
          if (value === 'create' && !epicType.safe) {
            option.disabled = true;
            option.textContent = 'Create new epic (create it in Jira first)';
          }
          if (value === t.parent.mode) option.selected = true;
          parentSelect.appendChild(option);
        });
        parentSelect.addEventListener('change', () => {
          t.parent.mode = parentSelect.value;
          if (t.parent.mode !== 'existing') t.parent.epicKey = '';
          if (t.parent.mode !== 'create') t.parent.newEpicSummary = '';
          if (t.parent.mode === 'existing') refreshEpicList(entry);
          markWizardDirty(entry);
          renderTicketBody(entry);
        });
        parentWrap.appendChild(parentSelect);
        if (t.parent.mode === 'existing') {
          if (w.epicLoading) {
            const loading = document.createElement('div');
            loading.className = 'jt-wizard-note';
            loading.textContent = 'Loading epics\u2026';
            parentWrap.appendChild(loading);
          } else if (w.epicError) {
            const error = document.createElement('div');
            error.className = 'jt-wizard-error';
            error.textContent = w.epicError;
            parentWrap.appendChild(error);
          }
          const epicSelect = document.createElement('select');
          epicSelect.className = 'jt-field-input';
          epicSelect.dataset.qaWizardEpic = entry.tool.id;
          const placeholder = document.createElement('option');
          placeholder.value = '';
          placeholder.textContent = !w.epicList || w.epicList.length === 0
            ? `No open epics in ${t.projectKey}`
            : 'Choose an epic';
          epicSelect.appendChild(placeholder);
          (w.epicList || []).forEach((epic) => {
            const option = document.createElement('option');
            option.value = epic.key;
            option.textContent = `${epic.key} \u00b7 ${epic.summary || 'Epic'}`;
            if (epic.key === t.parent.epicKey) option.selected = true;
            epicSelect.appendChild(option);
          });
          epicSelect.addEventListener('change', () => {
            t.parent.epicKey = epicSelect.value || '';
            markWizardDirty(entry);
            renderWizardChrome(entry);
          });
          parentWrap.appendChild(epicSelect);
          const epicInput = document.createElement('input');
          epicInput.type = 'text';
          epicInput.className = 'jt-field-input';
          epicInput.dataset.qaWizardEpicKey = entry.tool.id;
          epicInput.placeholder = 'Or paste an epic key (e.g. TEST-1)';
          epicInput.value = t.parent.epicKey || '';
          epicInput.addEventListener('input', () => {
            const value = epicInput.value.trim().toUpperCase();
            if (epicInput.value !== value) epicInput.value = value;
            t.parent.epicKey = value;
            markWizardDirty(entry);
            renderWizardChrome(entry);
          });
          parentWrap.appendChild(epicInput);
        }
        if (t.parent.mode === 'create') {
          const epicSummary = document.createElement('input');
          epicSummary.type = 'text';
          epicSummary.className = 'jt-field-input';
          epicSummary.dataset.qaWizardEpicSummary = entry.tool.id;
          epicSummary.placeholder = 'New epic summary (optional)';
          epicSummary.value = t.parent.newEpicSummary || '';
          epicSummary.addEventListener('input', () => {
            t.parent.newEpicSummary = epicSummary.value;
            markWizardDirty(entry);
          });
          parentWrap.appendChild(epicSummary);
        }
        if (!epicType.safe) {
          const note = document.createElement('div');
          note.className = 'jt-wizard-note';
          const names = Array.isArray(epicType.blockedFields) ? epicType.blockedFields : [];
          note.textContent = names.length > 0
            ? `This project's epic type requires ${names.join(', ')} \u2014 create the epic in Jira first, then choose it here.`
            : 'Create the epic in Jira first, then choose it here.';
          parentWrap.appendChild(note);
        }
      }
      form.appendChild(parentWrap);
    }

    const summaryField = document.createElement('label');
    summaryField.className = 'jt-field';
    const summaryLabel = document.createElement('span');
    summaryLabel.className = 'jt-field-label';
    summaryLabel.textContent = 'Summary';
    const summaryMark = document.createElement('span');
    summaryMark.className = 'jt-wizard-required';
    summaryMark.textContent = ' *';
    summaryLabel.appendChild(summaryMark);
    summaryField.appendChild(summaryLabel);
    const summaryInput = document.createElement('input');
    summaryInput.type = 'text';
    summaryInput.className = 'jt-field-input';
    summaryInput.dataset.qaWizardSummary = entry.tool.id;
    summaryInput.value = t.summary || '';
    summaryInput.addEventListener('input', () => {
      t.summary = summaryInput.value;
      markWizardDirty(entry);
    });
    summaryField.appendChild(summaryInput);
    form.appendChild(summaryField);
    w.wizardRefs.summaryInput = summaryInput;

    const fieldsWrap = document.createElement('div');
    fieldsWrap.className = 'jt-wizard-fields';
    if (w.schemaLoading) {
      const loading = document.createElement('div');
      loading.className = 'jt-wizard-note';
      loading.textContent = 'Loading required fields\u2026';
      fieldsWrap.appendChild(loading);
    } else if (w.schema) {
      let hasAssignee = false;
      w.schema.fields.forEach((field) => {
        if (!field || !field.id) return;
        if (field.id === 'summary' || field.id === 'description' || field.id === 'project'
          || field.id === 'issuetype' || field.id === 'parent' || field.id === 'reporter'
          || field.kind === 'auto' || field.kind === 'description') return;
        if (field.id === 'assignee') hasAssignee = true;
        const widget = buildTicketField(entry, field);
        if (widget) fieldsWrap.appendChild(widget);
      });
      if (!hasAssignee) {
        const widget = createUserPicker(entry, {
          id: 'assignee',
          name: 'Assignee',
          required: false,
          kind: 'user',
        });
        fieldsWrap.insertBefore(widget, fieldsWrap.firstChild);
      }
    } else if (w.ticket.issueTypeId && !w.schemaError) {
      const note = document.createElement('div');
      note.className = 'jt-wizard-note';
      note.textContent = 'Ticket fields follow the project ticket type.';
      fieldsWrap.appendChild(note);
    }
    form.appendChild(fieldsWrap);

    if (review) {
      form.appendChild(buildDescriptionSection(entry));
      form.appendChild(buildAttachmentsSection(entry));
      const submittedLineCheck = form.querySelector('[data-qa-submitted-line]');
      if (submittedLineCheck) w.wizardRefs.submittedLine = submittedLineCheck;
      else if (w.wizardRefs.submittedLine && !form.contains(w.wizardRefs.submittedLine)) {
        w.wizardRefs.submittedLine = null;
      }
    }

    const errorBox = document.createElement('div');
    errorBox.className = 'jt-wizard-error';
    errorBox.dataset.qaTicketError = entry.tool.id;
    errorBox.hidden = true;
    errorBox.setAttribute('role', 'alert');
    form.appendChild(errorBox);
    w.wizardRefs.setupErrorBox = errorBox;

    if (review) {
      const submitError = document.createElement('div');
      submitError.className = 'jt-wizard-error';
      submitError.dataset.qaSubmitError = entry.tool.id;
      submitError.hidden = true;
      form.appendChild(submitError);
      w.wizardRefs.submitError = submitError;

      const submitBlock = document.createElement('div');
      submitBlock.className = 'jt-wizard-note jt-wizard-warning';
      submitBlock.dataset.qaSubmitBlocked = entry.tool.id;
      submitBlock.hidden = true;
      form.appendChild(submitBlock);
      w.wizardRefs.submitBlock = submitBlock;

      const savedError = document.createElement('div');
      savedError.className = 'jt-wizard-error';
      savedError.hidden = true;
      form.appendChild(savedError);
      w.wizardRefs.savedError = savedError;

      const actions = document.createElement('div');
      actions.className = 'jt-wizard-actions';
      const submitButton = qaButton({
        label: w.submitted ? 'Update ticket' : 'Send to Jira',
        variant: 'primary',
        dataset: { qaSubmitTicket: entry.tool.id },
        onClick: () => submitWizardTicket(entry),
      });
      submitButton.style.fontWeight = '600';
      actions.appendChild(submitButton);
      form.appendChild(actions);
      w.wizardRefs.submitButton = submitButton;
    } else {
      const actions = document.createElement('div');
      actions.className = 'jt-wizard-actions';
      const setupError = document.createElement('div');
      setupError.className = 'jt-wizard-error';
      setupError.hidden = true;
      actions.appendChild(setupError);
      const cont = qaButton({
        label: 'Continue to scan',
        variant: 'primary',
        dataset: { qaTicketContinue: entry.tool.id },
        onClick: () => continueToScan(entry),
      });
      cont.style.fontWeight = '600';
      actions.appendChild(cont);
      form.appendChild(actions);
      w.wizardRefs.setupErrorBox = setupError;
      if (w.setupError) {
        setupError.hidden = false;
        setupError.textContent = w.setupError;
      }
    }

    body.appendChild(form);
    if (review) {
      renderReviewMeta(entry);
      if (w.focusSummaryPending && !attemptSummaryFocus(entry)) scheduleSummaryFocusRetry(entry);
    }
  }

  function continueToScan(entry) {
    const w = entry.wizard;
    const check = ticketValidation(entry, { includeUnsupported: false });
    if (w.metaLoading || w.schemaLoading) {
      w.setupError = 'Loading ticket fields\u2026';
      renderTicketBody(entry);
      return;
    }
    if (check.errors.length > 0) {
      w.setupError = check.errors[0];
      const refs = w.wizardRefs;
      if (refs && refs.setupErrorBox) {
        refs.setupErrorBox.hidden = false;
        refs.setupErrorBox.textContent = w.setupError;
      }
      return;
    }
    w.setupError = '';
    markWizardDirty(entry);
    w.ticketMode = 'review';
    openWizardSection(entry, 'scan');
    if (w.wizardRefs && w.wizardRefs.scanHead) {
      try { w.wizardRefs.scanHead.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  async function submitWizardTicket(entry) {
    const w = entry.wizard;
    if (w.submitting) return;
    const check = ticketValidation(entry, { includeUnsupported: true });
    const reason = check.blockReason || (check.errors.length > 0 ? check.errors[0] : '');
    if (reason) {
      w.submitError = reason;
      refreshReviewMeta(entry);
      return;
    }
    if (typeof submitTicket !== 'function') {
      w.submitError = 'Submitting is not available in this mode.';
      refreshReviewMeta(entry);
      return;
    }
    if (!w.descriptionText) syncGeneratedDescription(entry);
    w.submitting = true;
    w.submitError = '';
    refreshReviewMeta(entry);
    const payload = {
      tool: entry.tool.id,
      toolName: entry.tool.name,
      ticketKey: entry.ticketKey || undefined,
      ticket: {
        projectKey: w.ticket.projectKey,
        issueTypeId: w.ticket.issueTypeId,
        issueTypeName: w.ticket.issueTypeName,
        summary: w.ticket.summary,
        parent: { ...w.ticket.parent },
        values: { ...w.ticket.values },
      },
      staged: stagedEntriesOf(entry).map((item) => ({ label: item.label || '', finding: item.finding })),
      accepted: acceptedCountOf(entry),
      skippedWords: w.skippedWords.slice(),
      description: { text: w.descriptionText, edited: w.descriptionEdited },
      cycleAt: w.cycleAt || w.scanAt || new Date().toISOString(),
      scanAt: w.scanAt,
    };
    try {
      const result = await submitTicket(payload);
      const data = result || {};
      entry.ticketKey = data.key || entry.ticketKey;
      if (data.ticket) w.ticket = normalizeTicketFromServer(data.ticket, entry.tool);
      w.submitted = Boolean(entry.ticketKey);
      w.submittedRecords = Array.isArray(data.tickets) && data.tickets.length > 0
        ? data.tickets
        : (entry.ticketKey ? [{ key: entry.ticketKey, label: '' }] : []);
      w.submittedFindingKeys = new Set(entry.onTicket);
      w.submittedBaseline = baselineString(entry);
      w.submittedLabel = data.updated && !data.created ? 'Updated' : 'Submitted';
      w.descriptionEdited = w.descriptionEdited;
      w.dirty = false;
      w.submitting = false;
      if (w.saveTimer) {
        window.clearTimeout(w.saveTimer);
        w.saveTimer = null;
      }
      w.saveSeq += 1;
      if (entry.tool.id === 'copy-diff' && entry.input
        && typeof entry.input.comparisons === 'function'
        && typeof entry.input.setTicket === 'function') {
        const tickets = Array.isArray(data.tickets) ? data.tickets : [];
        entry.input.comparisons().forEach((comparison) => {
          const hit = tickets.find((ticket) => (ticket.label || '') === (comparison.label || ''));
          if (hit) entry.input.setTicket(comparison.id, hit.key);
        });
      }
      w.ticketMode = 'review';
      w.open = 'ticket';
      renderWizardChrome(entry);
      renderWizardLayout(entry);
      renderTicketBody(entry);
      renderTicketLinks();
      updateFoot();
      if (ticketOverlayEntry) renderTicketOverlay();
      startAttachmentUploads(entry, entry.ticketKey);
    } catch (e) {
      w.submitting = false;
      w.submitError = (e && e.message) || 'Could not submit the ticket.';
      refreshReviewMeta(entry);
      const refs = w.wizardRefs;
      if (refs && refs.submitError) {
        refs.submitError.hidden = false;
        refs.submitError.textContent = w.submitError;
      }
      if (refs && refs.submitButton) {
        refs.submitButton.disabled = false;
        refs.submitButton.textContent = w.submitted ? 'Update ticket' : 'Send to Jira';
      }
    }
  }

  function mountWizard(entry) {
    const w = entry.wizard;
    const el = document.createElement('div');
    el.className = 'jt-wizard';
    el.dataset.qaWizard = entry.tool.id;

    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'jt-wizard-back';
    back.dataset.qaWizardBack = 'true';
    back.textContent = '\u2190 Back';
    back.hidden = true;
    back.addEventListener('click', (event) => {
      event.stopPropagation();
      wizardBackStep(entry);
    });

    function section(kind, titleText) {
      const sectionEl = document.createElement('section');
      sectionEl.className = 'jt-accordion';
      sectionEl.dataset.qaAccordion = kind;
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'jt-accordion-head';
      head.dataset.qaAccordionHead = kind;
      head.setAttribute('aria-expanded', 'false');
      const title = document.createElement('span');
      title.className = 'jt-accordion-title';
      title.textContent = titleText;
      const summary = document.createElement('span');
      summary.className = 'jt-accordion-summary';
      summary.dataset.qaAccordionSummary = kind;
      const caret = document.createElement('span');
      caret.className = 'jt-accordion-caret';
      caret.textContent = '\u25b8';
      head.appendChild(title);
      head.appendChild(summary);
      head.appendChild(caret);
      head.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleWizardAccordion(entry, kind);
      });
      const body = document.createElement('div');
      body.className = 'jt-accordion-body';
      body.dataset.qaAccordionBody = kind;
      body.hidden = true;
      sectionEl.appendChild(head);
      sectionEl.appendChild(body);
      return { sectionEl, head, title, summary, body };
    }

    const helper = document.createElement('p');
    helper.className = 'jt-wizard-helper';
    helper.dataset.qaWizardHelp = 'true';
    helper.textContent = 'Create a QA ticket in three steps: 1) fill in the ticket details and choose Continue to scan. 2) Run the scan, then use Add to ticket on the findings you want included \u2014 Leave as is keeps the rest out. 3) Open Review ticket to check the description and attachments, then Send to Jira (or Update ticket).';

    const ticketSec = section('ticket', '1. Ticket');
    const scanSec = section('scan', '2. Scan');

    const message = document.createElement('div');
    message.className = 'jt-wizard-message';
    message.dataset.qaReviewedMessage = entry.tool.id;
    message.hidden = true;
    const messageText = document.createElement('span');
    messageText.dataset.qaReviewedText = entry.tool.id;
    const messageAction = qaButton({
      label: 'Create a review ticket',
      variant: 'ghost',
      dataset: { qaReviewEmpty: entry.tool.id },
      onClick: () => openReviewSection(entry),
    });
    message.appendChild(messageText);
    message.appendChild(messageAction);

    const reviewBar = document.createElement('div');
    reviewBar.className = 'jt-wizard-review-bar';
    reviewBar.dataset.qaWizardReviewBar = entry.tool.id;
    reviewBar.hidden = true;
    const reviewButton = qaButton({
      label: 'Review ticket',
      variant: 'primary',
      dataset: { qaReviewTicket: entry.tool.id },
      onClick: () => openReviewSection(entry),
    });
    reviewButton.style.fontWeight = '600';
    reviewBar.appendChild(reviewButton);

    const scanToolbar = document.createElement('div');
    scanToolbar.className = 'jt-wizard-scan-actions';
    if (entry.input && entry.input.element) scanSec.body.appendChild(entry.input.element);
    if (entry.runButton) scanToolbar.appendChild(entry.runButton);
    if (entry.cancelButton) scanToolbar.appendChild(entry.cancelButton);
    scanSec.body.appendChild(scanToolbar);
    scanSec.body.appendChild(entry.headBlock);
    scanSec.body.appendChild(entry.noteEl);
    scanSec.body.appendChild(entry.decisionLine);
    scanSec.body.appendChild(message);
    scanSec.body.appendChild(entry.findingsEl);
    scanSec.body.appendChild(reviewBar);

    el.appendChild(back);
    el.appendChild(helper);
    el.appendChild(ticketSec.sectionEl);
    el.appendChild(scanSec.sectionEl);
    entry.details.insertBefore(el, entry.details.firstChild);

    w.wizardRefs = {
      el,
      back,
      ticketHead: ticketSec.head,
      ticketTitle: ticketSec.title,
      ticketSummary: ticketSec.summary,
      ticketBody: ticketSec.body,
      scanHead: scanSec.head,
      scanTitle: scanSec.title,
      scanSummary: scanSec.summary,
      scanBody: scanSec.body,
      message,
      messageText,
      messageAction,
      reviewBar,
      reviewButton,
    };
    renderWizardChrome(entry);
  }

  function refreshWizardAfterStageChange(entry) {
    const w = entry.wizard;
    if (!w.descriptionEdited) {
      syncGeneratedDescription(entry);
      if (w.wizardRefs && w.wizardRefs.descInput) {
        w.wizardRefs.descInput.value = w.descriptionText || '';
      }
    } else {
      const generated = wizardGeneratedDescription(entry);
      if (w.lastGeneratedText && generated !== w.lastGeneratedText) w.descriptionStale = true;
    }
    renderWizardChrome(entry);
    if (w.wizardRefs && w.wizardRefs.el) renderWizardLayout(entry);
    if (w.wizardRefs && w.wizardRefs.ticketBody && w.ticketMode === 'review') renderReviewMeta(entry);
    renderAttachments(entry);
  }

  function isOnTicket(entry, row) {
    return Boolean(entry && row && entry.onTicket && entry.onTicket.has(row.key));
  }

  function kindOf(entry, row) {
    if (isOnTicket(entry, row)) return DECISION.KEPT;
    return decisionFor(entry.decisions, row.key) === DECISION.STET ? DECISION.STET : DECISION.OPEN;
  }

  function setDictionaries(info) {
    const next = info && typeof info === 'object' ? info : {};
    dictionaryOptions = {
      languages: Array.isArray(next.languages) ? next.languages : [],
      packs: Array.isArray(next.packs) ? next.packs : [],
      languageId: next.languageId ? String(next.languageId) : null,
      packIds: Array.isArray(next.packIds) ? next.packIds.map(String) : [],
      manualLanguage: next.manualLanguage === true,
      manualPacks: next.manualPacks === true,
    };
    activePacks = dictionaryOptions.packs
      .filter((pack) => dictionaryOptions.packIds.includes(pack.id));
    Array.from(rows.values()).forEach((entry) => renderDecisionLine(entry));
  }

  function closeDictionaryMenu() {
    Array.from(document.querySelectorAll('[data-qa-dict-menu]')).forEach((node) => node.remove());
  }

  function openDictionaryMenu(entry, anchor) {
    closeDictionaryMenu();
    const menu = document.createElement('div');
    menu.dataset.qaDictMenu = 'true';
    menu.style.cssText = 'position:absolute;right:0;top:100%;z-index:40;width:280px;padding:8px;border:1px solid var(--jt-border);border-radius:6px;background:var(--jt-surface);box-shadow:0 8px 20px rgba(9,30,66,.22);font-size:var(--jt-text-xs);color:var(--jt-text);';
    menu.addEventListener('click', (event) => event.stopPropagation());

    // Custom Terms is the one installation-wide write a reviewer can make from
    // here. It is shared with every canvas, so it is labelled as such and sits
    // apart from the per-page overrides below. Removing or importing is
    // admin-only and stays in QA settings (D88).
    const termsLabel = document.createElement('div');
    termsLabel.dataset.qaTermCount = 'true';
    termsLabel.textContent = `Custom Terms (${dictionaryWords.length})`;
    termsLabel.style.cssText = 'font-weight:700;margin-bottom:3px;';

    const termRow = document.createElement('div');
    termRow.style.cssText = 'display:flex;gap:4px;';

    const termInput = document.createElement('input');
    termInput.type = 'text';
    termInput.dataset.qaTermInput = 'true';
    termInput.placeholder = 'Add a word or product name';
    termInput.maxLength = 40;
    termInput.style.cssText = 'flex:1 1 auto;min-width:0;padding:3px 5px;border:1px solid var(--jt-border);border-radius:3px;font:inherit;';
    termInput.addEventListener('click', (event) => event.stopPropagation());
    termInput.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        addCustomTerm();
      }
    });

    const termNote = document.createElement('div');
    termNote.dataset.qaTermNote = 'true';
    termNote.hidden = true;
    termNote.style.cssText = 'margin-top:4px;color:var(--jt-text-faint);';

    async function addCustomTerm() {
      const word = termInput.value.trim();
      if (!word || !dictionary || typeof dictionary.add !== 'function') return;
      termAdd.disabled = true;
      try {
        setDictionary(await dictionary.add(word));
        // The flags it produced are now accepted: clear them from this run so
        // the count and the rows agree with what the checker will do next.
        dropWord(word, 'dictionary');
        termInput.value = '';
        termsLabel.textContent = `Custom Terms (${dictionaryWords.length})`;
        termNote.hidden = false;
        termNote.textContent = `"${word}" is correct everywhere on this site.`;
      } catch (e) {
        termNote.hidden = false;
        termNote.textContent = `Could not add "${word}".`;
      } finally {
        termAdd.disabled = false;
      }
    }

    const termAdd = qaButton({
      label: 'Add',
      dataset: { qaTermAdd: 'true' },
      onClick: () => addCustomTerm(),
    });
    termAdd.style.minHeight = '24px';

    const termHint = document.createElement('div');
    termHint.textContent = 'Shared with every canvas.';
    termHint.style.cssText = 'margin-top:3px;color:var(--jt-text-faint);';

    termRow.appendChild(termInput);
    termRow.appendChild(termAdd);
    menu.appendChild(termsLabel);
    menu.appendChild(termRow);
    menu.appendChild(termNote);
    menu.appendChild(termHint);

    const divider = document.createElement('div');
    divider.style.cssText = 'margin:9px 0;height:1px;background:var(--jt-border);';
    menu.appendChild(divider);

    const langLabel = document.createElement('div');
    langLabel.textContent = 'Language for this page';
    langLabel.style.cssText = 'font-weight:700;margin-bottom:3px;';
    const language = document.createElement('select');
    language.dataset.qaDictLanguage = 'true';
    language.style.cssText = 'width:100%;padding:3px 4px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);font:inherit;';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = 'Canvas default';
    language.appendChild(auto);
    dictionaryOptions.languages.forEach((item) => {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name;
      language.appendChild(option);
    });
    language.value = dictionaryOptions.manualLanguage
      ? (dictionaryOptions.languageId || '')
      : '';

    const packsLabel = document.createElement('div');
    packsLabel.textContent = 'Glossaries for this page';
    packsLabel.style.cssText = 'font-weight:700;margin:8px 0 3px;';
    const packBox = document.createElement('div');
    packBox.style.cssText = 'display:flex;flex-direction:column;gap:3px;max-height:150px;overflow:auto;';
    dictionaryOptions.packs.forEach((pack) => {
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;align-items:center;gap:6px;color:var(--jt-text-muted);';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.dataset.qaDictPack = pack.id;
      box.checked = dictionaryOptions.packIds.includes(pack.id);
      row.appendChild(box);
      row.appendChild(document.createTextNode(pack.name));
      packBox.appendChild(row);
    });

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;margin-top:9px;';
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.dataset.qaDictApply = 'true';
    apply.textContent = 'Apply';
    apply.style.cssText = 'padding:2px 9px;border:1px solid var(--jt-primary);border-radius:3px;background:var(--jt-primary);color:var(--jt-surface);font:inherit;font-weight:600;cursor:pointer;';
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.dataset.qaDictReset = 'true';
    reset.textContent = 'Canvas defaults';
    reset.style.cssText = 'padding:2px 9px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;cursor:pointer;';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.style.cssText = 'padding:2px 9px;border:1px solid var(--jt-border);border-radius:3px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;cursor:pointer;';
    close.addEventListener('click', () => closeDictionaryMenu());
    apply.addEventListener('click', () => {
      const chosenLanguage = language.value || null;
      const chosenPacks = Array.from(packBox.querySelectorAll('[data-qa-dict-pack]'))
        .filter((box) => box.checked)
        .map((box) => box.dataset.qaDictPack);
      closeDictionaryMenu();
      if (typeof onApplyDictionaries === 'function') {
        onApplyDictionaries({ language: chosenLanguage, glossaries: chosenPacks });
      }
    });
    reset.addEventListener('click', () => {
      closeDictionaryMenu();
      if (typeof onApplyDictionaries === 'function') {
        onApplyDictionaries({ language: null, glossaries: null });
      }
    });
    actions.appendChild(apply);
    actions.appendChild(reset);
    actions.appendChild(close);

    menu.appendChild(langLabel);
    menu.appendChild(language);
    menu.appendChild(packsLabel);
    menu.appendChild(packBox);
    menu.appendChild(actions);

    anchor.style.position = 'relative';
    anchor.appendChild(menu);
    window.setTimeout(() => {
      const onDocument = (event) => {
        if (menu.contains(event.target)) return;
        document.removeEventListener('click', onDocument, true);
        closeDictionaryMenu();
      };
      document.addEventListener('click', onDocument, true);
    }, 0);
  }

  function setLanguage(info) {
    pageLanguage = info && info.id
      ? {
        id: String(info.id),
        name: String(info.name || info.id),
        available: info.available !== false,
        detected: info.detected === true,
        // A missing language can be fetched for this page (D94). The dock owns
        // the button; the host owns the download.
        canDownload: info.canDownload === true,
        downloadBytes: Number(info.downloadBytes) > 0 ? Number(info.downloadBytes) : 0,
        downloadBusy: info.downloadBusy === true,
        // Which dictionary actually ran. Without it, a wrong language and a
        // wrong dictionary look identical from the row.
        words: Number(info.words) > 0 ? Number(info.words) : null,
      }
      : null;
    Array.from(rows.values()).forEach((entry) => renderDecisionLine(entry));
  }

  function setPacks(list) {
    activePacks = (Array.isArray(list) ? list : [])
      .map((pack) => ({
        id: String((pack && pack.id) || ''),
        name: String((pack && pack.name) || (pack && pack.id) || ''),
        version: Number.isFinite(Number(pack && pack.version)) ? Number(pack.version) : null,
      }))
      .filter((pack) => pack.id);
    // The line lives in each tool's footer; paint it now the list is known.
    Array.from(rows.values()).forEach((entry) => renderDecisionLine(entry));
  }

  function setDictionary(list, enabled = true) {
    dictionaryEnabled = enabled !== false;
    dictionaryEntries = new Map();
    (Array.isArray(list) ? list : []).forEach((item) => {
      const word = String(item && typeof item === 'object' ? item.word : item || '')
        .trim().toLowerCase();
      if (!word) return;
      dictionaryEntries.set(word, {
        word,
        addedBy: item && item.addedBy ? String(item.addedBy) : null,
        addedAt: item && item.addedAt ? String(item.addedAt) : null,
      });
    });
    dictionaryWords = Array.from(dictionaryEntries.keys());
  }

  /**
   * A suppressed finding is kept, not deleted: the run has to be able to say
   * what it hid, and a wrong dictionary entry has to be findable.
   */
  function dropWord(word, source = 'dictionary') {
    const needle = String(word || '').trim().toLowerCase();
    if (!needle) return;
    Array.from(rows.values()).forEach((entry) => {
      const matching = (entry.rows || []).filter((row) => ignoredTermOf(row.finding) === needle);
      if (matching.length === 0) return;
      entry.rows = (entry.rows || []).filter((row) => ignoredTermOf(row.finding) !== needle);
      entry.skipped = (entry.skipped || []).concat(
        matching.map((row) => ({ finding: row.finding, term: needle, source })),
      );
      renderChips(entry);
      renderRows(entry);
      renderDecisionLine(entry);
    });
    updateFoot();
  }

  /** Putting a word back: the findings it hid return, and are marked again. */
  function restoreWord(entry, word, source = 'dictionary') {
    const needle = String(word || '').trim().toLowerCase();
    Array.from(rows.values()).forEach((other) => {
      const returning = (other.skipped || []).filter(
        (item) => item.term === needle && item.source === source,
      );
      if (returning.length === 0) return;
      other.skipped = (other.skipped || []).filter(
        (item) => !(item.term === needle && item.source === source),
      );
      const nextNumber = (other.rows || []).reduce((max, row) => Math.max(max, row.number || 0), 0);
      returning.forEach((item, index) => {
        const finding = item.finding || null;
        other.rows = (other.rows || []).concat([{
          id: finding && finding.key ? finding.key : `${other.tool.id}:${needle}`,
          text: finding && finding.message ? finding.message : needle,
          status: (finding && finding.severity) || 'warning',
          finding,
          key: finding && finding.key ? finding.key : `${other.tool.id}:${needle}`,
          rule: (finding && finding.rule) || other.tool.id,
          number: nextNumber + index + 1,
        }]);
      });
      renderChips(other);
      renderRows(other);
      renderDecisionLine(other);
    });
    updateFoot();
  }

  function skippedRow(entry, item) {
    const row = document.createElement('div');
    row.dataset.qaSkipped = item.term;
    row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:2px 0 2px 6px;border-left:2px solid var(--jt-border);color:var(--jt-text-faint);font-size:var(--jt-text-xs);';
    const text = document.createElement('span');
    text.style.cssText = 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    const message = item.finding && item.finding.message ? item.finding.message : 'skipped';
    const who = item.source === 'dictionary'
      ? (dictionaryEntries.get(item.term) || {}).addedBy
      : null;
    text.textContent = `${item.term} \u2014 ${message}${who ? ` \u00b7 ${who}` : ''}`;
    const termEntry = item.source === 'dictionary' ? dictionaryEntries.get(item.term) : null;
    text.title = item.source === 'dictionary'
      ? `Custom Terms lists "${item.term}" as correct${who ? ` (added by ${who})` : ''}${termEntry && termEntry.definition ? `: ${termEntry.definition}` : ''}. Remove it to flag the word again.`
      : `Ignored on this canvas before Custom Terms existed. Remove it to flag the word again.`;
    row.appendChild(text);

    const canRemove = item.source === 'dictionary'
      ? Boolean(dictionary && typeof dictionary.remove === 'function')
      : Boolean(decisions && typeof decisions.removeIgnore === 'function');
    if (canRemove) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.dataset.qaSkippedRemove = item.term;
      remove.textContent = 'Remove';
      remove.title = item.source === 'dictionary'
        ? `Stop treating "${item.term}" as correct; the finding comes back`
        : `Stop ignoring "${item.term}" on this canvas; the finding comes back`;
      remove.style.cssText = 'padding:0 6px;border:1px solid var(--jt-border);border-radius:9px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
      remove.addEventListener('click', async (event) => {
        event.stopPropagation();
        try {
          if (item.source === 'dictionary') setDictionary(await dictionary.remove(item.term));
          else await decisions.removeIgnore(item.term);
          restoreWord(entry, item.term, item.source);
        } catch (e) {
          noteError(entry, `Could not remove "${item.term}".`);
        }
      });
      row.appendChild(remove);
    }
    return row;
  }

  function noteError(entry, message) {
    entry.note = message;
    entry.noteTone = 'warning';
    entry.noteEl.style.color = 'var(--jt-warning-text)';
    entry.noteEl.textContent = message;
    entry.noteEl.hidden = !message;
  }

  async function ignoreWord(entry, row) {
    const word = ignoredTermOf(row.finding);
    if (!word || !decisions || typeof decisions.addIgnore !== 'function') return;
    try {
      await decisions.addIgnore(word);
      // A finding that is on the ticket must not outlive the row.
      if (entry.onTicket && entry.onTicket.has(row.key)) await toggleFindingRow(entry, row);
      dropWord(word, 'canvas');
    } catch (e) {
      noteError(entry, `Could not ignore "${word}".`);
    }
  }

  async function addToDictionary(entry, row) {
    const word = ignoredTermOf(row.finding);
    if (!word || !dictionary || typeof dictionary.add !== 'function') return;
    try {
      setDictionary(await dictionary.add(word));
      if (entry.onTicket && entry.onTicket.has(row.key)) await toggleFindingRow(entry, row);
      dropWord(word, 'dictionary');
      renderDecisionLine(entry);
    } catch (e) {
      noteError(entry, `Could not add "${word}" to the dictionary.`);
    }
  }

  function closeRowMenu() {
    Array.from(document.querySelectorAll('[data-qa-row-menu]')).forEach((node) => node.remove());
  }

  function openRowMenu(entry, row, rowEl) {
    closeRowMenu();
    const menu = document.createElement('div');
    menu.dataset.qaRowMenu = 'true';
    menu.style.cssText = 'position:absolute;right:8px;top:100%;z-index:30;min-width:164px;padding:3px;border:1px solid var(--jt-border);border-radius:4px;background:var(--jt-surface);box-shadow:0 6px 16px rgba(9,30,66,.22);';
    const word = ignoredTermOf(row.finding);
    [
      ['Ignore on this canvas', 'ignore', `Hide "${word}" on this canvas`],
      ['Add to Custom Terms', 'dictionary', `Treat "${word}" as correct everywhere on this site`],
    ].forEach(([label, action, title]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.qaRowMenuAction = action;
      button.textContent = label;
      button.title = title;
      button.style.cssText = 'display:block;width:100%;text-align:left;padding:4px 7px;border:none;background:var(--jt-surface);color:var(--jt-text);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        closeRowMenu();
        if (action === 'dictionary') addToDictionary(entry, row);
        else ignoreWord(entry, row);
      });
      menu.appendChild(button);
    });
    rowEl.style.position = 'relative';
    rowEl.appendChild(menu);
    window.setTimeout(() => {
      const onDocument = (event) => {
        if (menu.contains(event.target)) return;
        document.removeEventListener('click', onDocument, true);
        closeRowMenu();
      };
      document.addEventListener('click', onDocument, true);
    }, 0);
  }

  function reviewRows(entry) {
    // The filter is the reviewer's working set, so review walks it too.
    return previewableRows(entry);
  }

  function currentReviewRow() {
    if (!reviewState) return null;
    const list = reviewRows(reviewState.entry);
    return list.find((row) => row.key === reviewState.key) || list[0] || null;
  }

  /**
   * The reverse of a row click: the page badge brings the panel to that
   * finding. It opens the workspace if it was collapsed to inspect the page.
   */
  function focusMark(entry, number) {
    const row = (entry.rows || []).find((item) => Number(item.number) === Number(number));
    if (!row) return;
    if (!open) setOpen(true);
    // Showing the row inline while the list is on screen was the same bug as
    // a restored result: the finding belongs to the tool's workspace.
    openWorkspace(entry);
    beginReview(entry, row);
    window.requestAnimationFrame(() => {
      if (!row.el || !row.el.isConnected) return;
      try {
        row.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch (e) {
        // A detached row cannot scroll; the review bar still names it.
      }
      row.el.classList.add('jiratack-qa-row-flash');
      window.setTimeout(() => {
        if (row.el) row.el.classList.remove('jiratack-qa-row-flash');
      }, 1200);
    });
  }

  function beginReview(entry, row) {
    const list = reviewRows(entry);
    if (list.length === 0) {
      setPreviewNote(entry, 'Nothing to review.');
      return;
    }
    if (!entry.previewOn) setPreview(entry, true);
    const match = row ? list.find((item) => item.key === row.key) : list[0];
    reviewState = { entry, key: (match || list[0]).key };
    renderDecisionLine(entry);
    renderDetailBar();
  }

  function reviewDone() {
    const entry = reviewState ? reviewState.entry : null;
    reviewState = null;
    if (detailState && entry && detailState.entry === entry) detailState = null;
    if (entry) entry.paintedKey = null;
    renderDetailBar();
    if (entry) paintCurrent(entry);
    preview.highlightMark(null);
    if (entry) renderDecisionLine(entry);
  }

  function reviewMove(delta) {
    if (!reviewState) return;
    const list = reviewRows(reviewState.entry);
    if (list.length === 0) {
      reviewDone();
      return;
    }
    const at = list.findIndex((row) => row.key === reviewState.key);
    const next = Math.max(0, Math.min(list.length - 1, (at < 0 ? 0 : at) + delta));
    reviewState.key = list[next].key;
    renderDetailBar();
  }

  async function reviewAct(action) {
    if (!reviewState) return;
    const row = currentReviewRow();
    if (!row) return;
    const entry = reviewState.entry;
    const list = reviewRows(entry);
    const index = Math.max(0, list.findIndex((item) => item.key === row.key));
    if (action === 'add') {
      await toggleFindingRow(entry, row);
      renderDetailBar();
      return;
    }
    if (action === 'ignore') {
      await ignoreWord(entry, row);
      const after = reviewRows(entry);
      if (after.length === 0) {
        reviewDone();
        return;
      }
      reviewState.key = after[Math.min(index, after.length - 1)].key;
      renderDetailBar();
    }
  }

  /**
   * The detail bar is the single place a finding is shown in full (D86): a row
   * carries a one-line context, and this bar carries the sentence and the
   * complete set of actions for the row the reviewer is looking at.
   */
  function renderDetailBar() {
    const context = detailContext();
    if (!context) {
      reviewBar.hidden = true;
      reviewBar.textContent = '';
      preview.highlightMark(null);
      return;
    }
    const { entry, row, list, reviewing } = context;
    const index = list.findIndex((item) => item.key === row.key);
    const immediate = IMMEDIATE_TOOLS.has(entry.tool.id);

    reviewBar.textContent = '';
    reviewBar.hidden = false;

    const head = document.createElement('div');
    head.className = 'jt-detail-title';
    const title = document.createElement('span');
    title.textContent = `${row.number ? `${row.number}. ` : ''}${row.text}`;
    head.appendChild(title);

    const count = document.createElement('span');
    count.dataset.qaReviewCount = 'true';
    count.className = 'jt-detail-count';
    count.textContent = reviewing && index >= 0 ? `${index + 1} of ${list.length}` : '';
    head.appendChild(count);

    // The bar shows the finding; the row it describes is where it is acted on.
    if (reviewing) {
      head.appendChild(qaButton({
        label: '\u2190',
        variant: 'ghost',
        title: 'Previous finding',
        dataset: { qaReviewPrev: 'true' },
        onClick: () => detailMove(-1),
      }));
      head.appendChild(qaButton({
        label: '\u2192',
        variant: 'ghost',
        title: 'Next finding',
        dataset: { qaReviewNext: 'true' },
        onClick: () => detailMove(1),
      }));
      head.appendChild(qaButton({
        label: 'Done',
        variant: 'ghost',
        title: 'Stop reviewing (Esc)',
        dataset: { qaReviewDone: 'true' },
        onClick: () => detailDone(),
      }));
    } else {
      head.appendChild(qaButton({
        label: '\u00d7',
        variant: 'ghost',
        title: 'Close the finding',
        dataset: { qaDetailClose: 'true' },
        onClick: () => detailDone(),
      }));
    }
    reviewBar.appendChild(head);

    // The sentence in full. The row truncates it to one line, so this is the
    // only place the reviewer can read what the finding actually sits in.
    const full = rowFullContext(row);
    if (full && full !== String(row.text)) {
      const contextEl = document.createElement('div');
      contextEl.className = 'jt-detail-context';
      contextEl.dataset.qaDetailContext = 'true';
      contextEl.textContent = `\u201c${full}\u201d`;
      reviewBar.appendChild(contextEl);
    }
    if (typeof row.selector === 'string' && row.selector) {
      const selectorEl = document.createElement('div');
      selectorEl.className = 'jt-detail-selector';
      selectorEl.dataset.qaDetailSelector = 'true';
      selectorEl.textContent = row.selector;
      reviewBar.appendChild(selectorEl);
    }

    if (reviewing && immediate) {
      const keys = document.createElement('div');
      keys.style.cssText = 'margin-top:var(--jt-space-1);color:var(--jt-text-faint);font-size:var(--jt-text-2xs);';
      keys.textContent = 'A add \u00b7 I ignore \u00b7 \u2190 \u2192 move \u00b7 Esc done';
      reviewBar.appendChild(keys);
    }

    // The mark under review is the one drawn strongest on the page, and the
    // row it belongs to is outlined in the list.
    if (reviewing) preview.highlightMark(row.number);
    paintCurrent(entry);
  }

  /** Which row the bar is showing: a review queue first, then a selection. */
  function detailContext() {
    if (reviewState) {
      const entry = reviewState.entry;
      const list = reviewRows(entry);
      const row = currentReviewRow();
      return row ? { entry, row, list, reviewing: true } : null;
    }
    const queueEntry = Array.from(rows.values()).find((entry) => entry.reviewing);
    if (queueEntry) {
      const list = openRows(queueEntry);
      const row = list.find((item) => item.key === queueEntry.queue.currentKey) || list[0] || null;
      return row ? { entry: queueEntry, row, list, reviewing: true } : null;
    }
    if (detailState) {
      const entry = detailState.entry;
      const row = (entry.rows || []).find((item) => item.key === detailState.key) || null;
      const list = previewableRows(entry);
      return row ? { entry, row, list, reviewing: false } : null;
    }
    return null;
  }

  /** What the finding is in, in full: the page sentence, or the row's context. */
  function rowFullContext(row) {
    if (typeof row.context === 'string' && row.context.trim()) {
      return row.context.replace(/\s+/g, ' ').trim();
    }
    const evidence = (row.finding && row.finding.evidence) || {};
    const sentence = String(evidence.sentence || '').replace(/\s+/g, ' ').trim();
    if (sentence) return sentence;
    return String(row.subtext || '').replace(/\s+/g, ' ').trim();
  }

  /** A clicked row outside a review queue: the bar shows it, nothing runs. */
  function selectRow(entry, row) {
    detailState = { entry, key: row.key };
    renderRows(entry);
    renderDetailBar();
  }

  function detailMove(delta) {
    if (reviewState) {
      reviewMove(delta);
      return;
    }
    const entry = Array.from(rows.values()).find((candidate) => candidate.reviewing);
    if (entry) moveQueue(entry, delta);
  }

  function detailDone() {
    if (reviewState) {
      reviewDone();
      return;
    }
    const entry = Array.from(rows.values()).find((candidate) => candidate.reviewing);
    if (entry) {
      stopReview(entry);
      return;
    }
    if (detailState) {
      const selected = detailState.entry;
      detailState = null;
      if (locatedState && locatedState.entry === selected) {
        locatedState = null;
        elementPreview.hide();
      }
      renderRows(selected);
      renderDetailBar();
    }
  }

  /**
   * Esc staging (D143): when no review queue owns the keyboard, the first Esc
   * clears a locate highlight and the next Esc closes the detail bar.
   */
  function handleGlobalEscape(event) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (reviewState || Array.from(rows.values()).some((entry) => entry.reviewing)) return;
    const target = event.target;
    if (target && target.closest && target.closest('input, textarea, select, [contenteditable]')) return;
    if (locatedState && elementPreview.isVisible()) {
      event.preventDefault();
      clearLocatedHighlight();
      return;
    }
    if (detailState) {
      event.preventDefault();
      detailDone();
    }
  }
  document.addEventListener('keydown', handleGlobalEscape);

  panel.addEventListener('keydown', (event) => {
    if (!reviewState) return;
    const target = event.target;
    if (target && target.closest && target.closest('input, textarea, select')) return;
    const key = String(event.key || '').toLowerCase();
    if (key === 'escape') {
      event.preventDefault();
      reviewDone();
      return;
    }
    if (key === 'arrowleft') {
      event.preventDefault();
      reviewMove(-1);
      return;
    }
    if (key === 'arrowright') {
      event.preventDefault();
      reviewMove(1);
      return;
    }
    if (key === 'a' || key === 'i') {
      event.preventDefault();
      reviewAct(key === 'a' ? 'add' : 'ignore');
    }
  });

  /**
   * One click: add the finding to the ticket, or take it off.
   *
   * The state comes back from the server (which key, how many are on it), so a
   * failed write leaves the row exactly as it was rather than pretending.
   */
  function noteWarning(entry, message) {
    entry.note = message || '';
    entry.noteTone = 'warning';
    entry.noteEl.style.color = 'var(--jt-warning-text)';
    entry.noteEl.textContent = entry.note;
    entry.noteEl.hidden = !entry.note;
  }

  function comparisonOfRow(entry, row) {
    if (entry.tool.id !== 'copy-diff' || !entry.input || typeof entry.input.comparisons !== 'function') return null;
    const id = row && row.finding && row.finding.evidence && row.finding.evidence.comparison;
    return entry.input.comparisons().find((item) => item.id === id) || null;
  }

  /**
   * One server write: add this finding to the tool's ticket or remove it.
   * `onTicket` on the entry is always the server's set, never a local guess.
   */
  function renderAfterTicketChange(entry) {
    renderChips(entry);
    renderRows(entry);
    renderDecisionLine(entry);
    renderDetailBar();
    renderTicketLinks();
    renderEpicLine();
    updateFoot();
    renderTicketOverlay();
    renderWizardChrome(entry);
    renderWizardLayout(entry);
  }

  /** D125: Add/Remove stages the finding into the draft; Jira is untouched. */
  function toggleFindingRow(entry, row) {
    if (!row || row.updating) return;
    const w = entry.wizard;
    if (!entry.onTicket) entry.onTicket = new Set();
    const next = !isOnTicket(entry, row);
    if (next) {
      entry.onTicket.add(row.key);
      if (row.finding) {
        w.stagedFindings.set(row.key, {
          finding: row.finding,
          label: labelForRow(entry, row),
        });
      }
      if (decisionFor(entry.decisions, row.key) === DECISION.STET) {
        entry.decisions = setDecision(entry.decisions, row.key, DECISION.OPEN, {
          by: entry.accountId || null,
        });
        scheduleSave(entry);
      }
    } else {
      entry.onTicket.delete(row.key);
      w.stagedFindings.delete(row.key);
    }
    markWizardDirty(entry);
    renderAfterTicketChange(entry);
    refreshWizardAfterStageChange(entry);
    if (entry.reviewing) advanceQueue(entry);
  }

  /** Leave as is is the opposite review state: it removes from the staged set. */
  function toggleStetRow(entry, row) {
    if (!row || row.updating) return;
    const w = entry.wizard;
    if (kindOf(entry, row) === DECISION.STET) {
      entry.decisions = setDecision(entry.decisions, row.key, DECISION.OPEN, {
        by: entry.accountId || null,
      });
      scheduleSave(entry);
      markWizardDirty(entry);
      renderAfterTicketChange(entry);
      refreshWizardAfterStageChange(entry);
      if (entry.reviewing) advanceQueue(entry);
      return;
    }
    if (isOnTicket(entry, row)) {
      entry.onTicket.delete(row.key);
      w.stagedFindings.delete(row.key);
    }
    entry.decisions = setDecision(entry.decisions, row.key, DECISION.STET, {
      by: entry.accountId || null,
    });
    scheduleSave(entry);
    // Q17: the same term stetted twice is a candidate for the shared ignore
    // list; promotion is offered, never automatic.
    const term = ignoredTermOf(row.finding);
    if (term && !ignoredSet.has(term) && !entry.dismissedIgnore.has(term)) {
      const count = (entry.stetCounts.get(term) || 0) + 1;
      entry.stetCounts.set(term, count);
      if (count >= 2) entry.promptTerm = term;
    }
    markWizardDirty(entry);
    renderAfterTicketChange(entry);
    refreshWizardAfterStageChange(entry);
    if (entry.reviewing) advanceQueue(entry);
  }

  function ticketDecisionLineText(entry) {
    const w = entry.wizard || {};
    const rows = entry.rows || [];
    const count = rows.filter((row) => isOnTicket(entry, row)).length;
    const stetCount = rows.filter((row) => kindOf(entry, row) === DECISION.STET).length;
    const keys = ticketKeysOfEntry(entry);
    const noun = count === 1 ? 'finding' : 'findings';
    let line = '';
    if (w.submitted && entry.ticketKey) {
      if (isDirtySinceSubmit(entry)) line = `${count} ${noun} staged for update on ${entry.ticketKey}`;
      else if (keys.length > 1) line = `${count} ${noun} across ${keys.length} tickets`;
      else line = `${count} ${noun} on ${entry.ticketKey}`;
    } else if (count > 0) {
      line = `${count} ${noun} staged for this ticket`;
    } else {
      line = w.scanCompleted ? 'No findings staged' : 'Not staged yet';
    }
    if (stetCount > 0) line += ` \u00b7 ${stetCount} left as is`;
    return line;
  }

  function renderDecisionLine(entry) {
    if (IMMEDIATE_TOOLS.has(entry.tool.id)) {
      entry.decisionText.textContent = ticketDecisionLineText(entry);
      entry.decisionLine.style.color = 'var(--jt-text-faint)';
      // Every one of these is rebuilt on each render; without this the line
      // grows a duplicate per re-render (the Review button did, then Language).
      Array.from(entry.decisionLine.querySelectorAll(
        '[data-qa-dictionary-count], [data-qa-dictionary-list], [data-qa-spell-review], '
        + '[data-qa-language], [data-qa-packs], [data-qa-dicts], [data-qa-download-language]',
      )).forEach((node) => node.remove());
      // Only the state that changes the result is stated in the row; the
      // count is a fact and lives in Details.
      if (!dictionaryEnabled) {
        const words = document.createElement('span');
        words.dataset.qaDictionaryCount = 'true';
        words.textContent = `Custom Terms (${dictionaryWords.length}) \u00b7 off`;
        words.title = 'Custom Terms is off for this canvas, so every flag is shown. Manage it on the canvas page in Jira.';
        words.className = 'jt-fact';
        entry.decisionLine.appendChild(words);
      }

      if (pageLanguage) {
        const language = document.createElement('span');
        language.dataset.qaLanguage = 'true';
        const count = pageLanguage.words
          ? ` \u00b7 ${pageLanguage.words.toLocaleString('en-US')} words`
          : '';
        language.textContent = `Language: ${pageLanguage.name}${dictionaryOptions.manualLanguage ? ' (manual)' : (pageLanguage.detected ? ' (detected)' : '')}${count}${pageLanguage.available ? '' : ' \u00b7 no dictionary'}`;
        language.title = pageLanguage.available
          ? 'The base dictionary this page is checked with.'
          : (pageLanguage.canDownload
            ? `No ${pageLanguage.name} dictionary yet. Download it for this page, or install it permanently in QA settings.`
            : `No ${pageLanguage.name} dictionary yet. Choose another language or add the words to Custom Terms.`);
        language.className = 'jt-fact';
        if (!pageLanguage.available) language.style.color = 'var(--jt-warning-text)';
        entry.decisionLine.appendChild(language);

        if (!pageLanguage.available && pageLanguage.canDownload) {
          const size = pageLanguage.downloadBytes
            ? ` (${(pageLanguage.downloadBytes / (1024 * 1024)).toFixed(1)} MB)`
            : '';
          const download = qaButton({
            label: pageLanguage.downloadBusy
              ? 'Downloading\u2026'
              : `Download ${pageLanguage.name} dictionary${size}`,
            variant: 'ghost',
            title: 'Download this dictionary for the current page only. An admin can install it permanently in QA settings.',
            dataset: { qaDownloadLanguage: 'true' },
            onClick: () => {
              if (pageLanguage.downloadBusy || typeof onDownloadLanguage !== 'function') return;
              onDownloadLanguage(pageLanguage.id);
            },
          });
          download.disabled = pageLanguage.downloadBusy;
          entry.decisionLine.appendChild(download);
        }
      }

      if (activePacks.length > 0) {
        const packs = document.createElement('span');
        packs.dataset.qaPacks = 'true';
        packs.textContent = `Glossaries: ${activePacks.map((pack) => pack.name).join(', ')}`;
        packs.title = 'Word lists switched on for this page.';
        packs.className = 'jt-fact';
        entry.decisionLine.appendChild(packs);
      }

      if (pageLanguage) {
        // Tertiary: one settings door, not a row of equal-weight pills.
        const choose = qaButton({
          label: 'Dictionaries\u2026',
          variant: 'ghost',
          title: 'Choose the language and glossaries for this page; the canvas default is unchanged',
          dataset: { qaDicts: 'true' },
          onClick: () => openDictionaryMenu(entry, entry.decisionLine),
        });
        entry.decisionLine.appendChild(choose);
      }
      if (entry.saveNote) entry.saveNote.textContent = '';
      if (entry.reviewButton) entry.reviewButton.hidden = true;
      renderMuted(entry);
      renderPrompt(entry);
      updateFoot();
      return;
    }
    if (entry.rows.length > 0 && !canKeep()) {
      entry.decisionText.textContent = 'Select a canvas to record decisions';
      entry.decisionLine.style.color = 'var(--jt-warning-text)';
      if (entry.saveNote) entry.saveNote.textContent = '';
      if (entry.reviewButton) entry.reviewButton.hidden = true;
      renderMuted(entry);
      renderPrompt(entry);
      updateFoot();
      return;
    }
    const rows = entry.rows || [];
    const suppressedCount = rows.filter((row) => isRuleSuppressed(entry.decisions, row.rule)).length;
    const parts = [];
    if (rows.length > 0) parts.push(ticketDecisionLineText(entry));
    if (suppressedCount > 0) parts.push(`${suppressedCount} hidden by rule`);
    if (entry.saveError) parts.push('not saved');
    entry.decisionText.textContent = rows.length > 0 ? parts.join(' \u00b7 ') : '';
    entry.decisionLine.style.color = entry.saveError ? 'var(--jt-danger-text)' : 'var(--jt-text-faint)';
    if (entry.saveNote) {
      entry.saveNote.textContent = entry.saveError
        ? `\u2014 ${entry.saveErrorMessage || 'the decision store refused it'}`
        : '';
    }
    entry.decisionText.title = entry.saveError ? entry.saveErrorMessage : '';
    if (entry.reviewButton) {
      const openCount = openRows(entry).length;
      entry.reviewButton.textContent = entry.reviewing ? 'Stop' : 'Review';
      entry.reviewButton.title = entry.reviewing
        ? 'Stop reviewing'
        : `Review ${openCount} open ${openCount === 1 ? 'finding' : 'findings'} one at a time`;
      entry.reviewButton.hidden = rows.length === 0 || (!entry.reviewing && openCount === 0);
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
      chip.style.cssText = 'padding:1px 6px;border:1px solid var(--jt-border);border-radius:10px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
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
    label.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-warning-text);';

    const add = document.createElement('button');
    add.type = 'button';
    add.dataset.qaIgnoreAdd = term;
    add.textContent = 'Add to ignore list';
    add.title = 'Shared with every reviewer of this canvas';
    add.style.cssText = 'padding:1px 6px;border:1px solid var(--jt-warning-text);border-radius:10px;background:var(--jt-surface);color:var(--jt-warning-text);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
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
    no.style.cssText = 'padding:1px 6px;border:1px solid var(--jt-border);border-radius:10px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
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
    const groups = ['error', 'warning', 'suggestion', 'info'].filter((status) => statuses[status] > 0);
    const decided = decisions.kept > 0 || decisions.stet > 0;
    // `All (4)` beside `Warnings (4)` is the same list stated twice. With one
    // group and no decisions the chips narrow nothing, so the FINDINGS label
    // carries the count on its own.
    if (groups.length <= 1 && !decided) {
      entry.filter = 'all';
      entry.filters.hidden = true;
      return;
    }

    const chips = [{ id: 'all', label: `All (${rowsTotal})` }]
      .concat(['error', 'warning', 'suggestion', 'info']
        .filter((status) => statuses[status] > 0)
        .map((status) => ({
          id: status,
          label: `${status === 'info' ? 'Unverified' : `${status[0].toUpperCase()}${status.slice(1)}s`} (${statuses[status]})`,
        })))
      .concat(decisions.kept > 0 ? [{ id: 'kept', label: `On ticket (${decisions.kept})` }] : [])
      .concat(decisions.stet > 0 ? [{ id: 'stet', label: `Left as is (${decisions.stet})` }] : [])
      .concat(decisions.open > 0 && decisions.open < rowsTotal
        ? [{ id: 'open', label: `Open (${decisions.open})` }]
        : []);

    // The FINDINGS section head names the zone, so the chips need no prefix.
    chips.forEach((chipSpec) => {
      const active = (entry.filter || 'all') === chipSpec.id;
      const chipEl = qaChip({
        label: chipSpec.label,
        active,
        title: chipSpec.id === 'all' ? 'Show every finding' : `Show only: ${chipSpec.label}`,
        dataset: { qaFilter: `${entry.tool.id}:${chipSpec.id}` },
        onClick: () => {
          entry.filter = chipSpec.id;
          renderChips(entry);
          renderRows(entry);
          if (entry.previewOn) showPreview(entry);
        },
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

  /** Locate an accessibility finding's element on the page, always on click. */
  function assetElementFor(src) {
    const wanted = String(src || '').split('#')[0];
    if (!wanted) return null;
    try {
      const images = Array.from(document.querySelectorAll('img'));
      return images.find((img) => {
        if (isOwnNode(img)) return false;
        return (img.currentSrc || img.src || '').split('#')[0] === wanted;
      }) || null;
    } catch (e) {
      return null;
    }
  }

  function isRowLocated(entry, row) {
    return Boolean(
      locatedState
      && locatedState.entry === entry
      && locatedState.key === row.key
      && elementPreview.isVisible()
    );
  }

  function syncLocateButtons(entry) {
    if (!entry || !entry.rowsEl) return;
    Array.from(entry.rowsEl.querySelectorAll('[data-qa-locate]')).forEach((button) => {
      const key = button.dataset.qaLocate;
      const active = Boolean(
        locatedState
        && locatedState.entry === entry
        && locatedState.key === key
        && elementPreview.isVisible()
      );
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.classList.toggle('jt-row-btn--on', active);
      button.title = active
        ? 'Hide the highlight on the page'
        : 'Scroll to and outline this element on the page';
    });
  }

  function clearLocatedHighlight() {
    const active = locatedState;
    locatedState = null;
    elementPreview.hide();
    if (active && active.entry) {
      setPreviewNote(active.entry, '');
      syncLocateButtons(active.entry);
    }
  }

  function locateAccessibilityRow(entry, row) {
    const evidence = (row && row.finding && row.finding.evidence) || {};
    const selector = String(
      evidence.selector || (row && row.selector) || (row && row.finding && row.finding.target) || '',
    ).trim();
    if (!selector && !evidence.src) {
      setPreviewNote(entry, 'This finding has no selector to locate.');
      locateStateReset(entry);
      return false;
    }
    const options = {
      scroll: true,
      text: String(row.text || ''),
      avoidRight: open ? Number(panel.dataset.qaWidth) || 0 : 0,
      onSettled: (settled) => {
        if (!locatedState || locatedState.entry !== entry || locatedState.key !== row.key) return;
        if (!elementPreview.isVisible()) return;
        if (settled && settled.covered && !peeked) {
          enterPeek({ reason: 'locate', label: String(row.text || '') });
        }
      },
    };
    let result = null;
    try {
      result = elementPreview.highlight(selector, options);
      if ((!result || result.matched === 0) && entry.tool.id === 'assets' && evidence.src) {
        // The page may have re-rendered since the scan: fall back to the
        // scanned image URL rather than failing because a path went stale.
        const element = assetElementFor(evidence.src);
        if (element) result = elementPreview.highlight(selector, { ...options, element });
      }
    } catch (e) {
      result = null;
    }
    if (!result || result.matched === 0) {
      setPreviewNote(entry, 'Could not locate this element on the page.');
      locateStateReset(entry);
      return false;
    }
    locatedState = { entry, key: row.key };
    setPreviewNote(entry, result.shown === 0 ? 'The element is on the page but not visible.' : '');
    syncLocateButtons(entry);
    return true;
  }

  function locateStateReset(entry) {
    locatedState = null;
    syncLocateButtons(entry);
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
    if (reviewState && reviewState.entry === entry) reviewDone();
    preview.hideMarks();
    if (locatedState && locatedState.entry === entry) {
      locatedState = null;
      syncLocateButtons(entry);
    }
    elementPreview.hide();
    if (entry.previewToggle) {
      entry.previewToggle.setAttribute('aria-pressed', 'false');
      entry.previewToggle.textContent = 'View on page';
      entry.previewToggle.style.borderColor = 'var(--jt-border)';
      entry.previewToggle.style.background = '#fff';
      entry.previewToggle.style.color = 'var(--jt-text-muted)';
    }
    setPreviewNote(entry, '');
    preview.hide();
  }

  /**
   * The numbered set of marks for a tool whose rows are findings, not edits.
   *
   * The number on the page is the row's number in the panel, which is what
   * turns the list into a map: "error 4" means the same thing in both places.
   */
  function markSpecs(entry) {
    // Marks follow the filter, but the numbers are the run's, so a hidden row
    // leaves a gap on the page rather than renumbering what is left.
    //
    // A row can cover several places (one per occurrence of the word); each is
    // marked with the row's number, so grouping the list does not hide where
    // the word actually is.
    return previewableRows(entry)
      .flatMap((row) => {
        const evidence = (row.finding && row.finding.evidence) || {};
        if (!evidence.word) return [];
        const places = Array.isArray(evidence.occurrences) && evidence.occurrences.length > 0
          ? evidence.occurrences
          : [{ sentence: evidence.sentence, anchor: evidence.anchor }];
        return places.map((place) => ({
          text: evidence.word,
          // A finding without an anchor is still located: by its sentence, then
          // by the word. Dropping it here is what produced "N could not be
          // marked" for words the page plainly contained.
          anchor: (place && place.anchor) || null,
          sentence: (place && place.sentence) || '',
          number: row.number,
          found: true,
        }));
      });
  }

  function showMarksPreview(entry) {
    const all = markSpecs(entry);
    const specs = all.slice(0, MAX_MARKS);
    if (specs.length === 0) {
      preview.hideMarks();
      setPreviewNote(entry, 'Nothing to mark on the page.');
      return false;
    }
    const muted = entry.showSkipped
      ? (entry.skipped || [])
        .filter((item) => item.source === 'dictionary')
        .map((item) => {
          const evidence = (item.finding && item.finding.evidence) || {};
          return evidence.anchor
            ? { text: evidence.word || item.term, anchor: evidence.anchor, muted: true }
            : null;
        })
        .filter(Boolean)
      : [];
    const shown = preview.showMarks(specs.concat(muted), {
      limit: MAX_MARKS,
      onSelect: (number) => focusMark(entry, number),
    });
    const total = all.length + muted.length;
    // "Could not be marked" means the page moved under us; a cap is different
    // and must not read as a failure.
    setPreviewNote(
      entry,
      all.length > MAX_MARKS
        ? `Showing the first ${MAX_MARKS.toLocaleString('en-US')} of ${all.length.toLocaleString('en-US')} marks.`
        : (shown < total ? `${total - shown} of ${total} could not be marked on the page.` : ''),
    );
    return shown > 0;
  }

  function showPreview(entry) {
    if (!entry.previewOn) return false;
    if (IMMEDIATE_TOOLS.has(entry.tool.id)) return showMarksPreview(entry);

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
      entry.previewToggle.style.borderColor = 'var(--jt-primary)';
      entry.previewToggle.style.background = 'var(--jt-primary-wash)';
      entry.previewToggle.style.color = 'var(--jt-primary-text)';
    }
    const shown = showPreview(entry);
    // Collapsing is for a replacement preview, which needs the page in view.
    // Marks are read *with* the list, so the panel stays where it is.
    if (shown && !IMMEDIATE_TOOLS.has(entry.tool.id)) setOpen(false);
  }

  /**
   * Mark the row under examination in the list.
   *
   * Starting a review did not rebuild the rows, so the finding the reviewer
   * clicked looked exactly like every other finding: the mark was on the page
   * and in the bar, but not in the list it was clicked in.
   */
  function paintCurrent(entry) {
    if (!entry) return;
    (entry.rows || []).forEach((row) => {
      const el = row.el;
      if (!el || !el.isConnected) return;
      if (!isCurrentRow(entry, row)) {
        delete el.dataset.qaCurrent;
        return;
      }
      el.dataset.qaCurrent = 'true';
      if (entry.paintedKey === row.key) return;
      entry.paintedKey = row.key;
      try {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch (e) {
        // Scrolling is an improvement, not a requirement.
      }
    });
  }

  /** The row under the bar: a review cursor first, then a plain selection. */
  function isCurrentRow(entry, row) {
    if (reviewState && reviewState.entry === entry) return reviewState.key === row.key;
    if (entry.reviewing) return entry.queue.currentKey === row.key;
    if (detailState && detailState.entry === entry) return detailState.key === row.key;
    return false;
  }

  function rowElement(entry, row) {
    const immediate = IMMEDIATE_TOOLS.has(entry.tool.id);
    const onTicket = isOnTicket(entry, row);
    const decision = kindOf(entry, row);
    const rawLabel = String(row.text || (row.finding && row.finding.message) || 'finding');
    const baseName = row.wrap ? rawLabel : shortLabel(rawLabel);
    const baseRowName = row.selector
      ? `${baseName} (${row.wrap ? String(row.selector) : shortLabel(String(row.selector))})`
      : baseName;
    const rowName = row.group && row.groupKey ? `${baseRowName} \u2014 ${row.group}` : baseRowName;
    const rowEl = document.createElement('div');
    rowEl.className = 'jt-finding-row';
    if (row.wrap) rowEl.classList.add('jt-finding-row--wrap');
    const accent = decision === 'kept'
      ? DECISION_COLOURS.kept
      : decision === 'stet' ? DECISION_COLOURS.stet : (STATUS_COLOURS[row.status] || 'var(--jt-border)');
    rowEl.style.setProperty('--jt-row-accent', accent);
    rowEl.dataset.qaStatus = row.status;
    rowEl.dataset.qaDecision = decision;
    rowEl.dataset.qaKey = row.key;
    row.el = rowEl;
    if (isCurrentRow(entry, row)) rowEl.dataset.qaCurrent = 'true';

    if (immediate && row.number) {
      const badge = document.createElement('span');
      badge.dataset.qaNumber = String(row.number);
      badge.textContent = String(row.number);
      badge.title = `Finding ${row.number} on the page`;
      badge.style.cssText = 'flex:0 0 auto;min-width:15px;height:15px;padding:0 3px;border-radius:8px;background:var(--jt-danger);color:var(--jt-surface);font:700 9px/15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;text-align:center;box-sizing:border-box;';
      rowEl.appendChild(badge);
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
        lineEl.style.cssText = `flex:1 1 180px;min-width:0;padding-left:6px;border-left:2px solid ${line.kind === 'proposed' ? '#79f2c0' : '#ffbdad'};`;
        const caption = document.createElement('div');
        caption.textContent = line.kind === 'proposed' ? 'Proposed' : 'Current';
        caption.style.cssText = 'font-size:var(--jt-text-2xs);text-transform:uppercase;letter-spacing:.04em;color:var(--jt-text-faint);';
        const body = document.createElement('div');
        (line.segments || []).forEach((segment) => {
          if (segment.kind === 'removed' || segment.kind === 'added') {
            const span = document.createElement('span');
            span.textContent = segment.text;
            span.dataset.qaSeg = segment.kind;
            span.style.cssText = segment.kind === 'removed'
              ? 'color:var(--jt-danger-text);text-decoration:line-through;background:rgba(191,38,0,.08);'
              : 'color:var(--jt-success-text);background:var(--jt-success-wash);';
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
    if (typeof row.subtext === 'string' && row.subtext) {
      const sub = document.createElement('div');
      sub.dataset.qaSubtext = 'true';
      sub.className = 'jt-row-context';
      if (row.wrap && /#[0-9a-fA-F]{3,8}\b/.test(row.subtext)) {
        // Contrast facts carry colours: show a swatch beside each hex code so
        // the shared background is visible at a glance.
        row.subtext.split(/(#[0-9a-fA-F]{3,8}\b)/).forEach((part) => {
          if (!part) return;
          if (/^#[0-9a-fA-F]{3,8}$/.test(part)) {
            const pair = document.createElement('span');
            pair.className = 'jt-colour';
            const swatch = document.createElement('span');
            swatch.className = 'jt-colour-swatch';
            swatch.style.background = part;
            swatch.setAttribute('aria-hidden', 'true');
            const code = document.createElement('span');
            code.className = 'jt-colour-code';
            code.textContent = part;
            pair.appendChild(swatch);
            pair.appendChild(code);
            sub.appendChild(pair);
          } else {
            sub.appendChild(document.createTextNode(part));
          }
        });
      } else {
        sub.textContent = row.subtext;
      }
      // Wrapped rows show their facts in full; native title tooltips are
      // omitted so they cannot cover the card.
      if (!row.wrap) sub.title = rowFullContext(row) || row.subtext;
      text.appendChild(sub);
    }
    if (typeof row.selector === 'string' && row.selector) {
      const selector = document.createElement('div');
      selector.className = 'jt-row-selector';
      selector.dataset.qaSelector = 'true';
      selector.textContent = row.selector;
      if (!row.wrap) selector.title = `Selector: ${row.selector}`;
      text.appendChild(selector);
    }
    rowEl.appendChild(text);

    const tools = document.createElement('span');
    tools.className = 'jt-finding-actions';
    // Row buttons are compact, but they are the same primitive as everywhere
    // else: one border, one radius, one font.
    const rowButton = (spec) => {
      const node = qaButton(spec);
      node.classList.add('jt-row-btn');
      return node;
    };

    if (LOCATABLE_TOOLS.has(entry.tool.id)) {
      const pressed = isRowLocated(entry, row);
      const locate = rowButton({
        label: 'Locate on Page',
        variant: 'ghost',
        title: pressed ? 'Hide the highlight on the page' : 'Scroll to and outline this element on the page',
        dataset: { qaLocate: row.key },
        onClick: () => {
          const active = isRowLocated(entry, row);
          selectRow(entry, row);
          if (active) {
            clearLocatedHighlight();
            return;
          }
          locateAccessibilityRow(entry, row);
        },
      });
      locate.setAttribute('aria-label', `Locate on Page: ${rowName}`);
      locate.setAttribute('aria-pressed', pressed ? 'true' : 'false');
      if (pressed) locate.classList.add('jt-row-btn--on');
      locate.classList.add('jt-finding-action', 'jt-finding-action--visible');
      tools.appendChild(locate);
    }

    if (canKeep()) {
      // Add to ticket is the immediate ticket-membership toggle: flipping it
      // off removes just this finding from the ticket.
      const toggle = rowButton({
        label: row.updating
          ? 'Saving\u2026'
          : (onTicket ? 'Remove from ticket' : 'Add to ticket'),
        title: onTicket
          ? 'Remove this finding from the ticket'
          : (entry.ticketKey
            ? `Add this finding to ${entry.ticketKey}`
            : 'Add this finding to a ticket'),
        dataset: { qaToggle: row.key },
        disabled: Boolean(row.updating),
        onClick: () => toggleFindingRow(entry, row),
      });
      toggle.setAttribute('aria-pressed', onTicket ? 'true' : 'false');
      toggle.setAttribute('aria-label', `${toggle.textContent}: ${rowName}`);
      toggle.classList.add('jt-finding-action', 'jt-finding-action--primary', 'jt-finding-action--visible');
      if (onTicket) toggle.classList.add('jt-row-btn--on');
      tools.appendChild(toggle);

      if (immediate) {
        // Spelling keeps its ignore/dictionary menu beside the review state.
        const more = rowButton({
          label: 'Not a problem \u25be',
          variant: 'ghost',
          title: 'Ignore this word here, or accept it everywhere on this site',
          dataset: { qaMore: row.key },
          onClick: () => openRowMenu(entry, row, rowEl),
        });
        more.setAttribute('aria-haspopup', 'true');
        more.setAttribute('aria-label', `Not a problem: ${rowName}`);
        more.classList.add('jt-finding-action');
        tools.appendChild(more);
      }

      // Leave as is is the opposite review state: accepted, not on the ticket.
      const stet = rowButton({
        label: decision === 'stet' ? 'Left as is \u2713' : 'Leave as is',
        variant: 'ghost',
        title: decision === 'stet'
          ? 'Reopen this finding; it is not on the ticket'
          : 'Mark this finding accepted and remove it from the ticket',
        dataset: { qaStet: row.key },
        disabled: Boolean(row.updating),
        onClick: () => toggleStetRow(entry, row),
      });
      stet.setAttribute('aria-pressed', decision === 'stet' ? 'true' : 'false');
      stet.setAttribute('aria-label', `${decision === 'stet' ? 'Left as is' : 'Leave as is'}: ${rowName}`);
      stet.classList.add('jt-finding-action', 'jt-finding-action--visible');
      if (decision === 'stet') stet.classList.add('jt-row-btn--on');
      tools.appendChild(stet);
    }

    rowEl.appendChild(tools);

    // Clicking a row moves the on-page preview to it, so kept and stetted
    // differences stay inspectable after they leave the review queue. It is
    // content, not a header, so it must not also collapse the tool row.
    rowEl.addEventListener('click', (event) => {
      event.stopPropagation();
      if (event.target && event.target.closest && event.target.closest('button')) return;
      if (immediate) {
        // Review it where it is: the dock stays, the page scrolls, and the
        // bar takes over so the next finding is one key away.
        beginReview(entry, row);
        return;
      }
      // A batch row has no review queue, but it still has a full version:
      // the detail bar holds the sentence and the decisions (D86).
      const wasLocated = isRowLocated(entry, row);
      selectRow(entry, row);
      if (LOCATABLE_TOOLS.has(entry.tool.id)) {
        // Find me where I am: a click toggles the outline/scroll for this
        // element, and locating another row moves the highlight.
        if (wasLocated) {
          clearLocatedHighlight();
          return;
        }
        locateAccessibilityRow(entry, row);
        return;
      }
      if (!entry.previewOn) return;
      // Every difference is already drawn; a click locates this one.
      const spec = PREVIEWS[entry.tool.id](row);
      if (spec) preview.reveal(spec);
    });

    return rowEl;
  }

  /** The shared contrast facts across one rule group, stated once. */
  function groupContrastLine(groupRows) {
    const contrasts = groupRows
      .map((item) => item && item.finding && item.finding.evidence && item.finding.evidence.contrast)
      .filter((contrast) => contrast && contrast.ratio);
    if (contrasts.length === 0) return '';
    const unique = (values) => Array.from(new Set(values.filter(Boolean)));
    const listed = (values) => (
      values.length <= 1
        ? (values[0] || '')
        : `${values.slice(0, -1).join(', ')} and ${values[values.length - 1]}`
    );
    const ratios = listed(unique(contrasts.map((contrast) => `${contrast.ratio}:1`)));
    const expected = listed(unique(contrasts.map((contrast) => (
      contrast.expected ? `${contrast.expected}:1` : ''
    ))));
    return expected ? `Contrast ${ratios} \u00b7 needs ${expected}` : `Contrast ${ratios}`;
  }

  function renderGroupHeading(entry, row, groupRows) {
    // Copy diff uses bare section headings; a richer grouped tool (accessibility)
    // supplies severity/meta/help and gets an informational header inside the
    // group box. No group action lives here: ticket changes are on the rows.
    if (!(row.groupChip || row.groupMeta || row.groupFix || row.groupHelpUrl)) {
      const heading = document.createElement('div');
      heading.dataset.qaGroup = row.group;
      heading.textContent = row.group;
      heading.title = row.group;
      heading.style.cssText = 'margin:6px 0 2px;font-size:var(--jt-text-xs);font-weight:700;color:var(--jt-text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
      return heading;
    }
    const heading = document.createElement('div');
    heading.className = 'jt-rule-head';
    heading.dataset.qaGroup = row.group;
    if (row.groupRule) heading.dataset.qaRule = row.groupRule;

    const top = document.createElement('div');
    top.className = 'jt-rule-top';
    const title = document.createElement('span');
    title.className = 'jt-rule-title';
    const count = groupRows.length;
    const noun = row.groupNoun || 'element';
    let titleText = `${row.group} \u00b7 ${count} ${count === 1 ? noun : `${noun}s`}`;
    const kept = groupRows.filter((item) => isOnTicket(entry, item)).length;
    const stet = groupRows.filter((item) => kindOf(entry, item) === DECISION.STET).length;
    if (kept > 0) titleText += ` \u00b7 ${kept} on ticket`;
    if (stet > 0) titleText += ` \u00b7 ${stet} left as is`;
    title.textContent = titleText;
    top.appendChild(title);

    if (row.groupChip) {
      const chip = document.createElement('span');
      chip.className = `jt-rule-chip jt-rule-chip--${row.groupChipStatus || 'warning'}`;
      chip.textContent = row.groupChip;
      top.appendChild(chip);
    }
    heading.appendChild(top);

    const factText = groupContrastLine(groupRows);
    if (factText) {
      const fact = document.createElement('div');
      fact.className = 'jt-rule-fact';
      fact.dataset.qaRuleFact = 'true';
      fact.textContent = factText;
      heading.appendChild(fact);
    }

    const metaText = String(row.groupMeta || '');
    const helpUrl = /^https?:\/\//i.test(String(row.groupHelpUrl || '')) ? row.groupHelpUrl : '';
    if (metaText || helpUrl) {
      const meta = document.createElement('div');
      meta.className = 'jt-rule-meta';
      if (metaText) {
        const metaSpan = document.createElement('span');
        metaSpan.textContent = metaText;
        meta.appendChild(metaSpan);
      }
      if (helpUrl) {
        const link = document.createElement('a');
        link.className = 'jt-rule-link';
        link.href = helpUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Learn more \u2197';
        link.title = 'Opens the axe rule documentation in a new tab';
        link.setAttribute('aria-label', `Learn more about ${row.group} (opens in a new tab)`);
        meta.appendChild(link);
      }
      heading.appendChild(meta);
    }

    if (!factText && row.groupFix) {
      const fix = document.createElement('div');
      fix.className = 'jt-rule-fix';
      fix.textContent = row.groupFix;
      heading.appendChild(fix);
    }
    return heading;
  }

  function renderRows(entry) {
    entry.rowsEl.textContent = '';
    if (entry.scrollCue) entry.scrollCue.hidden = true;
    const all = entry.rows || [];
    const visible = visibleRows(entry)
      .filter((row) => !isRuleSuppressed(entry.decisions, row.rule))
      .filter((row) => !ignoredSet.has(ignoredTermOf(row.finding)));

    if (all.length === 0) {
      entry.rowsEl.hidden = true;
      entry.findingsHead.hidden = true;
      // Results are visible only in the tool's workspace (D82/D84). A restored
      // result must not open its own row out of the list just because it has
      // content, so this follows the mode rather than the data. While the
      // workspace is open the block stays open even with nothing in it: a
      // background refresh (a ticket list, the ignore list) must not collapse
      // the tool the reviewer just opened.
      if (activeToolId === entry.tool.id) entry.details.hidden = false;
      return;
    }

    entry.findingsHead.hidden = false;
    entry.findingsHead.textContent = `Findings \u00b7 ${visible.length}`;

    const shown = visible.slice(0, MAX_ROWS);
    // A single-section document would only repeat its own opening line above
    // every row, so headings appear only when there is more than one section.
    // A tool that supplies groupKey owns its groups and always shows them.
    const groupCount = new Set(shown.map((row) => row.group).filter(Boolean)).size;
    const groupedRows = new Map();
    visible.forEach((row) => {
      const groupId = row.groupKey || row.group;
      if (!groupId) return;
      if (!groupedRows.has(groupId)) groupedRows.set(groupId, []);
      groupedRows.get(groupId).push(row);
    });
    let lastGroup = null;
    let currentIssues = null;
    shown.forEach((row) => {
      row.markIndex = row.number || 1;
      // A tool may group its rows (copy diff groups by document section, the
      // accessibility tool by axe rule). A rich group owns a box: its
      // informational header sits inside the box above the outlined issue
      // cards, so relatedness is structural. Bare section headings stay plain.
      const groupId = row.groupKey || row.group;
      if (row.group && (row.groupKey || groupCount > 1) && groupId !== lastGroup) {
        const groupRows = groupedRows.get(groupId) || [row];
        if (row.groupKey) {
          const box = document.createElement('div');
          box.className = `jt-rule-group jt-rule-group--${row.groupChipStatus === 'error' ? 'error' : 'warning'}`;
          box.dataset.qaRuleGroup = row.groupKey;
          box.appendChild(renderGroupHeading(entry, row, groupRows));
          currentIssues = document.createElement('div');
          currentIssues.className = 'jt-rule-issues';
          currentIssues.dataset.qaRuleIssues = row.groupKey;
          box.appendChild(currentIssues);
          entry.rowsEl.appendChild(box);
        } else {
          entry.rowsEl.appendChild(renderGroupHeading(entry, row, groupRows));
          currentIssues = null;
        }
        lastGroup = groupId;
      }
      const rowEl = rowElement(entry, row);
      if (currentIssues) {
        rowEl.classList.add('jt-finding-row--card');
        currentIssues.appendChild(rowEl);
      } else {
        entry.rowsEl.appendChild(rowEl);
      }
      if (entry.queue.currentKey === row.key) entry.queue.currentEl = rowEl;
    });

    if (visible.length > shown.length) {
      const more = document.createElement('div');
      more.textContent = `\u2026and ${visible.length - shown.length} more`;
      more.style.cssText = 'padding:2px 0;color:var(--jt-text-faint);';
      entry.rowsEl.appendChild(more);
    }

    if ((entry.skipped || []).length > 0) {
      const dictionaryCount = entry.skipped.filter((item) => item.source === 'dictionary').length;
      const canvasCount = entry.skipped.length - dictionaryCount;
      const line = document.createElement('div');
      line.dataset.qaSkippedLine = 'true';
      line.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:5px;padding-top:4px;border-top:1px dashed var(--jt-border);color:var(--jt-text-faint);font-size:var(--jt-text-xs);';
      const label = document.createElement('span');
      const parts = [];
      if (dictionaryCount > 0) parts.push(`${dictionaryCount} skipped by Custom Terms`);
      if (canvasCount > 0) parts.push(`${canvasCount} ignored on this canvas`);
      label.textContent = parts.join(' \u00b7 ');
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.dataset.qaSkippedShow = 'true';
      toggle.textContent = entry.showSkipped ? 'hide' : 'show';
      toggle.style.cssText = 'padding:0 6px;border:1px solid var(--jt-border);border-radius:9px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
      toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        entry.showSkipped = !entry.showSkipped;
        renderRows(entry);
      });
      line.appendChild(label);
      line.appendChild(toggle);
      entry.rowsEl.appendChild(line);
      if (entry.showSkipped) {
        entry.skipped.forEach((item) => entry.rowsEl.appendChild(skippedRow(entry, item)));
      }
    }

    entry.rowsEl.hidden = false;
    // The same rule as the empty case: only the open workspace shows results.
    // This is what kept a restored result expanded inline in the tool list.
    if (activeToolId === entry.tool.id) entry.details.hidden = false;
    applyRowTint(entry, activeToolId === entry.tool.id);
    rows.forEach(applyMode);
    // The filter changes which rows exist, so the numbers on the page must be
    // redrawn to match. requestAnimationFrame keeps this off the click path.
    if (entry.previewOn) showPreview(entry);
    window.requestAnimationFrame(() => updateScrollCue(entry));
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
      entry.queue.currentEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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
    renderDetailBar();
    focusCurrent(entry);
    if (entry.previewOn) showPreview(entry);
  }

  function stopReview(entry) {
    entry.reviewing = false;
    entry.queue.currentKey = null;
    entry.queue.currentEl = null;
    renderRows(entry);
    renderDecisionLine(entry);
    renderDetailBar();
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
    renderDetailBar();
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
    renderDetailBar();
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
    if (key === 'k') toggleFindingRow(entry, row);
    else toggleStetRow(entry, row);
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

  /**
   * `meta` carries the original run's time and URL when a result is restored
   * after a navigation; without it a restored run would claim to be from now.
   */
  function applyResult(entry, result, meta = {}) {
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
      if (entry.wizard) {
        renderWizardChrome(entry);
        renderWizardLayout(entry);
      }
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
    entry.rows = rowsIn.map((row, index) => {
      const base = row.finding
        ? (() => {
          const finding = withKey(entry.tool.id, row.finding);
          return { ...row, finding, key: finding.key, rule: finding.rule };
        })()
        : { ...row, key: `${entry.tool.id}:${row.id}`, rule: entry.tool.id };
      // Stable for the life of the result: filtering narrows the list, it does
      // not change what "9" means on the page.
      return { ...base, number: index + 1 };
    });
    entry.filter = 'all';
    entry.skipped = Array.isArray(result.skipped) ? result.skipped : [];
    entry.showSkipped = false;
    entry.note = viewResult.note || '';
    entry.noteTone = viewResult.noteTone || 'warning';
    entry.detail = viewResult.detail || '';
    entry.resultAt = meta.at ? new Date(meta.at) : new Date();
    entry.resultUrl = meta.url || window.location.href;

    if (entry.wizard) {
      const w = entry.wizard;
      w.scanAt = entry.resultAt.toISOString();
      w.cycleAt = w.scanAt;
      w.scanCompleted = true;
      w.skippedWords = (entry.skipped || [])
        .filter((item) => item && item.source === 'dictionary' && item.term)
        .map((item) => String(item.term).slice(0, 40))
        .slice(0, 20);
      const liveKeys = new Set(entry.rows.map((row) => row.key));
      Array.from(entry.onTicket).forEach((key) => {
        if (liveKeys.has(key)) return;
        entry.onTicket.delete(key);
        w.stagedFindings.delete(key);
      });
      entry.rows.forEach((row) => {
        if (!entry.onTicket.has(row.key) || !row.finding) return;
        w.stagedFindings.set(row.key, {
          finding: row.finding,
          label: labelForRow(entry, row),
        });
      });
      if (!w.submitted) w.ticketMode = 'review';
      w.dirty = true;
      if (!w.descriptionEdited) syncGeneratedDescription(entry);
      else {
        const generated = wizardGeneratedDescription(entry);
        if (w.lastGeneratedText && generated !== w.lastGeneratedText) w.descriptionStale = true;
      }
      scheduleWizardDraftSave(entry);
      renderWizardChrome(entry);
      renderWizardLayout(entry);
      if (w.wizardRefs && w.wizardRefs.ticketBody && w.ticketMode === 'review' && w.open === 'ticket') {
        renderTicketBody(entry);
      }
      if (activeToolId === entry.tool.id && w.open === 'scan' && w.wizardRefs && w.wizardRefs.scanHead) {
        try { w.wizardRefs.scanHead.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      }
    }

    setState(entry, 'done', viewResult.summary || 'Done');
    renderMeta(entry);
    entry.noteEl.style.color = entry.noteTone === 'muted' ? 'var(--jt-text-subtle)' : 'var(--jt-warning-text)';
    entry.noteEl.textContent = entry.note;
    entry.noteEl.hidden = !entry.note;
    renderChips(entry);
    renderRows(entry);
    // Requirement: while the spelling tool is open, every finding is on the
    // page. No toggle to find, and no collapse at this point.
    if (IMMEDIATE_TOOLS.has(entry.tool.id) && (entry.rows || []).length > 0) {
      setPreview(entry, true);
    }
    if (entry.input && typeof entry.input.onResult === 'function') entry.input.onResult(result);
    renderDecisionLine(entry);
    updateFoot();
    void loadDecisions(entry);
    if (!meta.restored && typeof onResult === 'function') onResult(entry.tool.id, result);
  }

  /** Run, taking the tool's own input control into account. */
  function runFromInput(entry) {
    // Running always lands in the workspace (D82): progress, then findings,
    // in the space the tool needs, with the back bar for the list.
    openWorkspace(entry);
    if (entry.wizard) {
      entry.wizard.active = true;
      entry.wizard.opened = true;
      entry.wizard.open = 'scan';
      renderWizardChrome(entry);
      renderWizardLayout(entry);
    }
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
    if (entry.scrollCue) entry.scrollCue.hidden = true;
    entry.meta.textContent = '';
    entry.detail = '';
    if (entry.reviewButton) entry.reviewButton.hidden = true;

    if (entry.wizard) {
      renderWizardChrome(entry);
      renderWizardLayout(entry);
    }
    setState(entry, 'running', 'Running\u2026 0s');
    entry.phase = '';
    entry.timer = window.setInterval(() => {
      if (!entry.running) return;
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      // The phase used to be overwritten by this timer every half second,
      // which made long scans look stuck on "Running… 47s".
      entry.state.textContent = entry.phase
        ? `Running\u2026 ${entry.phase} \u00b7 ${seconds}s`
        : `Running\u2026 ${seconds}s`;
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
      row.style.cssText = 'padding:10px 12px;border-bottom:1px solid var(--jt-surface-hover);';

      // Consistent row geometry (D141): title + primary action on the top
      // line, then the status badges/ticket link on their own line below the
      // title. The badges used to wrap beside the button on some rows and not
      // others, which made the index hard to scan.
      const line = document.createElement('div');
      line.dataset.qaRowHead = tool.id;
      line.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0;';

      const identity = document.createElement('span');
      identity.style.cssText = 'display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 auto;';

      const name = document.createElement('span');
      name.dataset.qaName = tool.id;
      name.textContent = tool.name;
      name.className = 'jt-row-name';
      if (IMMEDIATE_TOOLS.has(tool.id)) {
        name.title = `${tool.name}: click a finding to review it on the page. A add to ticket, I ignore the word, arrow keys move, Esc done.`;
      }

      const statusLine = document.createElement('span');
      statusLine.dataset.qaStatusLine = tool.id;
      statusLine.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0;';
      statusLine.hidden = true;

      // D125: the tool's wizard state at a glance — Draft / Reviewed /
      // Submitted — before the finding count and ticket key.
      const wizardBadge = qaBadge('', {});
      wizardBadge.dataset.qaWizardBadge = tool.id;
      wizardBadge.classList.add('jt-wizard-badge');
      wizardBadge.hidden = true;
      statusLine.appendChild(wizardBadge);

      // A count, not a sentence (D84): the index answers "anything here?".
      const badge = qaBadge('', {});
      badge.dataset.qaBadge = tool.id;
      badge.dataset.qaKind = 'not-run';
      badge.hidden = true;
      statusLine.appendChild(badge);

      // The ticket this tool updates, once it has one.
      const ticketLink = document.createElement('a');
      ticketLink.dataset.qaTicket = tool.id;
      ticketLink.target = '_blank';
      ticketLink.rel = 'noopener noreferrer';
      ticketLink.hidden = true;
      ticketLink.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-primary);text-decoration:none;font-weight:600;';
      statusLine.appendChild(ticketLink);

      const right = document.createElement('span');
      right.style.cssText = 'display:flex;align-items:center;gap:6px;flex:0 0 auto;';
      identity.appendChild(name);
      identity.appendChild(statusLine);

      let createButton = null;
      if (tool.implemented) {
        createButton = qaButton({
          label: 'Scan',
          variant: 'primary',
          dataset: { qaCreateTicket: tool.id },
          title: 'Open the ticket form and scan this page',
        });
        createButton.style.fontWeight = '600';
        createButton.addEventListener('click', (event) => {
          event.stopPropagation();
          if (!canKeep()) {
            syncCanvasGate();
            return;
          }
          openWizardForEntry(entry);
        });
        right.appendChild(createButton);
      }

      let runButton = null;
      if (tool.implemented) {
        runButton = qaButton({ label: 'Run scan', dataset: { qaRun: tool.id } });
        runButton.style.fontWeight = '600';
      }

      let cancelButton = null;
      if (tool.implemented) {
        cancelButton = qaButton({ label: 'Cancel', dataset: { qaCancel: tool.id }, hidden: true });
      }

      line.appendChild(identity);
      line.appendChild(right);

      const meta = document.createElement('div');
      meta.dataset.qaMeta = tool.id;
      meta.className = 'jt-row-meta';

      const details = document.createElement('div');
      details.dataset.qaDetails = tool.id;
      // No inline `display` here: `hidden` is what opens and closes this, and an
      // inline `display:none` would outrank the attribute, leaving results,
      // filters and the decision line permanently invisible.
      details.className = 'jt-tool-details';
      details.style.cssText = 'margin-top:8px;font-size:var(--jt-text-sm);color:var(--jt-text-muted);min-width:0;overflow-wrap:anywhere;';
      details.hidden = true;

      const noteEl = document.createElement('div');
      noteEl.dataset.qaNote = tool.id;
      noteEl.style.cssText = 'padding:2px 0;color:var(--jt-warning-text);';
      noteEl.hidden = true;

      const decisionLine = document.createElement('div');
      decisionLine.dataset.qaDecisions = tool.id;
      decisionLine.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:2px 0 4px;color:var(--jt-text-faint);';

      const decisionText = document.createElement('span');
      decisionText.style.cssText = 'font-size:var(--jt-text-xs);';

      // Why a decision did not persist: a two-word badge with no reason is
      // undiagnosable, and the decision is reviewer work.
      const saveNote = document.createElement('span');
      saveNote.dataset.qaSaveError = tool.id;
      saveNote.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-danger-text);';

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
      reviewButton.className = 'jt-chip';
      reviewButton.hidden = true;
      reviewButton.style.cssText = 'padding:1px 7px;border:1px solid transparent;border-radius:10px;background:transparent;color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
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
        previewToggle.style.cssText = 'padding:1px 7px;border:1px solid var(--jt-border);border-radius:10px;background:var(--jt-surface);color:var(--jt-text-muted);font:inherit;font-size:var(--jt-text-xs);cursor:pointer;';
        previewToggle.addEventListener('click', (event) => {
          event.stopPropagation();
          setPreview(entry, !entry.previewOn);
        });
      }

      const previewNote = document.createElement('span');
      previewNote.dataset.qaPreviewNote = tool.id;
      previewNote.style.cssText = 'font-size:var(--jt-text-xs);color:var(--jt-text-faint);';
      previewNote.hidden = true;

      const filters = document.createElement('div');
      filters.dataset.qaFilters = tool.id;
      // Chips, not a field (D86): the filters are controls, and a bordered box
      // read as something to type into.
      filters.className = 'jt-chip-row';
      filters.hidden = true;

      const rowsEl = document.createElement('div');
      rowsEl.dataset.qaRows = tool.id;
      rowsEl.className = 'jt-findings-rows';

      const scrollCue = qaButton({
        label: 'More below \u2193',
        variant: 'ghost',
        title: 'Scroll to more findings',
        dataset: { qaScrollCue: tool.id },
      });
      scrollCue.classList.add('jt-scroll-cue');
      scrollCue.hidden = true;
      scrollCue.addEventListener('click', (event) => {
        event.stopPropagation();
        const current = rows.get(tool.id);
        if (!current || !current.rowsEl) return;
        try {
          current.rowsEl.scrollBy({
            top: Math.max(120, Math.round(current.rowsEl.clientHeight * 0.75)),
            behavior: 'smooth',
          });
        } catch (e) {
          current.rowsEl.scrollTop += Math.max(120, Math.round(current.rowsEl.clientHeight * 0.75));
        }
      });
      rowsEl.addEventListener('scroll', () => {
        const current = rows.get(tool.id);
        if (current) updateScrollCue(current);
      });

      // A section label starts the findings zone; a zone with an edge is what
      // separates status, findings and detail without drawing a box round them.
      const findingsHead = document.createElement('div');
      findingsHead.className = 'jt-section-head';
      findingsHead.dataset.qaFindingsHead = tool.id;
      findingsHead.textContent = 'Findings';

      const findingsTop = document.createElement('div');
      findingsTop.className = 'jt-findings-top';
      findingsTop.appendChild(findingsHead);
      findingsTop.appendChild(filters);

      const findings = document.createElement('div');
      findings.className = 'jt-findings';
      findings.appendChild(findingsTop);
      findings.appendChild(rowsEl);
      findings.appendChild(scrollCue);

      details.appendChild(noteEl);
      details.appendChild(decisionLine);
      details.appendChild(findings);

      // The run's own sentence. Workspace only, but always populated so a
      // restored result can be read without opening the tool (D84).
      const state = document.createElement('div');
      state.dataset.qaState = tool.id;
      state.dataset.qaKind = 'not-run';
      state.hidden = true;
      state.className = 'jt-headline';

      // One headline, one meta line, everything else behind Details (D86).
      // The block exists only in the workspace; the index keeps the badge.
      const detailToggle = qaButton({
        label: 'Details',
        variant: 'ghost',
        dataset: { qaDetailToggle: tool.id },
      });
      detailToggle.setAttribute('aria-expanded', 'false');

      const detailBody = document.createElement('div');
      detailBody.className = 'jt-detail-body';
      detailBody.dataset.qaDetailBody = tool.id;
      detailBody.hidden = true;

      const headBlock = document.createElement('div');
      headBlock.className = 'jt-workspace-head';
      headBlock.dataset.qaHead = tool.id;
      headBlock.hidden = true;
      headBlock.appendChild(state);
      headBlock.appendChild(meta);
      headBlock.appendChild(detailToggle);
      headBlock.appendChild(detailBody);

      row.appendChild(line);
      row.appendChild(headBlock);

      const entry = {
        tool,
        row,
        line,
        right,
        statusLine,
        workspaceMounted: false,
        nameEl: name,
        state,
        badge,
        stateText: '',
        meta,
        headBlock,
        detailToggle,
        detailBody,
        showDetail: false,
        findingsHead,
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
        wizardBadge,
        createButton,
        findingsEl: findings,
        ticketKey: null,
        onTicket: new Set(),
        wizard: createWizardState(tool),
        roundId: null,
        filters,
        rowsEl,
        scrollCue,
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
      mountWizard(entry);

      detailToggle.addEventListener('click', (event) => {
        event.stopPropagation();
        entry.showDetail = !entry.showDetail;
        renderHeadline(entry);
      });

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

      // Clicking a tool gives it the whole panel (D82); the back bar is the way
      // out. A tool with an input control can be opened before its first run.
      row.addEventListener('click', (event) => {
        if (event.target && event.target.closest
          && event.target.closest('button, textarea, input, select')) return;
        openWizardForEntry(entry);
      });

      list.appendChild(row);
      rows.set(tool.id, entry);
    });

  syncCanvasGate();
  panel.appendChild(head);
  panel.appendChild(canvasNotice);
  panel.appendChild(workspaceBar);
  panel.appendChild(list);
  panel.appendChild(reviewBar);
  // Where tickets go belongs with the raise action at the foot, not above the
  // run's findings. The sheet still opens from the spelling click that needs it.
  panel.appendChild(foot);
  panel.appendChild(ticketOverlay);
  panel.appendChild(grip);
  host.appendChild(panel);

  // A dictionary fetch can take a moment; the row says what it is waiting for.
  function onQaPhase(event) {
    const detail = (event && event.detail) || {};
    const entry = rows.get(detail.tool);
    if (!entry || !detail.label) return;
    // A late phase from a cancelled run must not revive the row.
    if (!entry.running) return;
    entry.phase = detail.label;
    entry.state.hidden = false;
    entry.state.textContent = `Running\u2026 ${detail.label}`;
    entry.state.dataset.qaKind = 'running';
  }
  window.addEventListener('jiratack:qa-phase', onQaPhase);

  let open = false;
  function setOpen(value) {
    if (peeked) {
      peeked = false;
      clearPeekRestore();
      clearPeekToast();
      peekReturnFocus = null;
    }
    open = Boolean(value);
    if (!open) closeTicketOverlay();
    panel.style.display = open ? 'flex' : 'none';
    if (open) {
      if (Number(panel.dataset.qaWidth) > maxWidth()) setWidth(maxWidth(), false);
      panel.style.width = `${Number(panel.dataset.qaWidth)}px`;
      syncCanvasGate();
      // The container is configuration, not a workspace: it starts folded.
      closeContainerSheet();
      refreshProjects();
      // Opening the dock starts at the tool list, not inside whatever tool was
      // last open before it closed (D82).
      if (activeToolId) closeWorkspace();
    }
    if (typeof onOpenChange === 'function') onOpenChange(open);
  }

  close.addEventListener('click', () => setOpen(false));
  renderContainer();
  setOpen(false);

  function onResize() {
    if (open && Number(panel.dataset.qaWidth) > maxWidth()) setWidth(maxWidth(), false);
    Array.from(rows.values()).forEach(updateScrollCue);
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
      if (enabled) syncCanvasGate();
      if (!enabled) {
        // A preview left running by a disabled pack would be an orphan overlay.
        Array.from(rows.values()).forEach(hidePreview);
        setOpen(false);
      }
    },
    setOpen,
    isOpen: () => open,
    /**
     * Put a stored result back after the overlay was re-injected. It is the
     * same path a run takes, so rows, marks, chips and decisions all return.
     */
    restore(toolId, result, meta = {}) {
      const entry = rows.get(toolId);
      if (!entry || entry.running || !result) return false;
      applyResult(entry, result, { ...meta, restored: true });
      return true;
    },
    /** Run one tool from the host, e.g. spelling after its dictionary arrived. */
    run(toolId) {
      const entry = rows.get(toolId);
      if (!entry || entry.running) return false;
      start(entry);
      return true;
    },
    width: () => Number(panel.dataset.qaWidth),
    isPeeking: () => peeked,
    setIgnored,
    // The site's spelling dictionary, loaded once by the host.
    setDictionary,
    setPacks,
    setLanguage,
    setDictionaries,
    // Wizard drafts and submitted ticket states, from qaGetTickets (D125).
    setTickets(data) {
      const nextContainer = (data && data.container) || null;
      applyContainer(nextContainer);
      const wizardData = (data && data.wizard) || {};
      const drafts = Array.isArray(wizardData.drafts) ? wizardData.drafts : [];
      const submitted = Array.isArray(wizardData.submitted) ? wizardData.submitted : [];
      const legacyTickets = Array.isArray(data && data.tickets) ? data.tickets : [];

      Array.from(rows.values()).forEach((entry) => {
        const w = entry.wizard;
        if (!w) return;
        if (w.saveTimer) {
          window.clearTimeout(w.saveTimer);
          w.saveTimer = null;
        }
        entry.roundId = nextContainer ? nextContainer.roundId : null;
        entry.ticketKey = null;
        entry.onTicket = new Set();
        w.submitted = false;
        w.submittedRecords = [];
        w.submittedFindingKeys = new Set();
        w.submittedBaseline = '';
        w.submittedLabel = 'Submitted';
        w.stagedFindings = new Map();
        w.ticket = defaultTicketFor(entry.tool);
        w.descriptionText = '';
        w.descriptionEdited = false;
        w.descriptionStale = false;
        w.lastGeneratedText = '';
        w.scanAt = null;
        w.cycleAt = null;
        w.scanCompleted = false;
        w.dirty = false;
        w.ticketMode = 'setup';
        w.initialized = false;
        w.meta = null;
        w.metaLoading = false;
        w.metaError = '';
        w.schema = null;
        w.schemaLoading = false;
        w.schemaError = '';
        w.epicList = null;
        w.epicLoading = false;
        w.epicError = '';
        w.attachments = [];
        w.attachmentCaptureStarted = false;
        w.screenshotFailed = false;
        w.submitting = false;
        w.submitError = '';
        w.setupError = '';
        w.savedError = '';

        const toolSubmitted = submitted
          .filter((record) => record && record.tool === entry.tool.id)
          .slice()
          .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        if (toolSubmitted.length > 0) applySubmittedToEntry(entry, toolSubmitted);
        const toolDrafts = drafts
          .filter((draft) => draft && draft.tool === entry.tool.id)
          .slice()
          .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        if (toolDrafts.length > 0) {
          const latest = toolSubmitted[0];
          const draft = toolDrafts[0];
          const draftIsPending = !w.submitted
            || !latest
            || !latest.updatedAt
            || !draft.updatedAt
            || draft.updatedAt >= latest.updatedAt;
          if (draftIsPending) applyDraftToEntry(entry, draft);
        }
        renderRows(entry);
        renderDecisionLine(entry);
        renderWizardChrome(entry);
        renderWizardLayout(entry);
      });
      const diff = rows.get('copy-diff');
      if (diff && diff.input && typeof diff.input.setTickets === 'function') {
        diff.input.setTickets(legacyTickets.filter((ticket) => ticket.tool === 'copy-diff'));
      }
      renderTicketLinks();
      updateFoot();
      renderTicketOverlay();
      syncCanvasGate();
    },
    setProjects(list, selected, mintedAt) {
      projectsSnapshot = Array.isArray(list)
        ? list.filter((key) => typeof key === 'string' && key)
        : [];
      defaultProject = selected || projectsSnapshot[0] || null;
      projectsMintedAt = Number.isFinite(Number(mintedAt)) ? Number(mintedAt) : null;
      applyProjects();
      syncCanvasGate();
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
        if (entry.wizard && entry.wizard.saveTimer) window.clearTimeout(entry.wizard.saveTimer);
        hidePreview(entry);
        if (entry.input && typeof entry.input.destroy === 'function') entry.input.destroy();
      });
      preview.hide();
      elementPreview.hide();
      closeTicketOverlay();
      clearPeekRestore();
      clearPeekToast();
      locatedState = null;
      peeked = false;
      peekReturnFocus = null;
      document.removeEventListener('keydown', handleGlobalEscape);
      if (selectionTracker) selectionTracker.destroy();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('jiratack:qa-phase', onQaPhase);
      panel.remove();
    },
  };
}

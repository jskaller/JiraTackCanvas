import { buildIssueDescription } from './issueDescription.js';

/**
 * Ticket bodies for the QA pack.
 *
 * A subtask is the deliverable: the reviewer should be able to hand it to a
 * developer without the overlay. Two rules shape everything here:
 *
 *  - **The reader has not seen the page.** Each line carries its own context —
 *    the sentence around a link, the selector for an element, the size of an
 *    asset — because "404" alone is not actionable.
 *  - **Text is capped, never silently dropped.** A long finding is truncated
 *    with an ellipsis; a long list says how many were left out.
 *
 * Everything is pure. The raise action (tranche 2c) decides what to keep; this
 * module only turns it into ADF.
 */

const MAX_SUMMARY = 250;
const MAX_FINDINGS = 100;
const MAX_TEXT = 500;
const MAX_CONTEXT = 300;

function clean(value, max = MAX_TEXT) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}\u2026`;
}

/**
 * A text node that keeps deliberate spacing. Separators (" — ", " · ") are part
 * of the sentence, and trimming them glues the next node onto the previous one:
 * "Spelling— 3 raised". Content values are cleaned by the caller.
 */
function textNode(value, marks) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ');
  if (text.length === 0) return null;
  return marks ? { type: 'text', text, marks } : { type: 'text', text };
}

function contentNode(value, max = MAX_TEXT) {
  return textNode(clean(value, max));
}

function strong(value, max = MAX_TEXT) {
  return textNode(clean(value, max), [{ type: 'strong' }]);
}

function code(value, max = 200) {
  return textNode(clean(value, max), [{ type: 'code' }]);
}

function linkNode(value) {
  const href = clean(value, 2000);
  if (!/^https?:\/\//i.test(href)) return textNode(href);
  return { type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] };
}

/** A paragraph with empty parts dropped, so no ADF node is ever empty. */
function para(parts) {
  return { type: 'paragraph', content: (parts || []).filter(Boolean) };
}

function heading(level, value) {
  return { type: 'heading', attrs: { level }, content: [textNode(value)].filter(Boolean) };
}

function bullet(items) {
  const rows = (items || []).filter((item) => item && item.type === 'paragraph' && item.content.length > 0);
  if (rows.length === 0) return null;
  return {
    type: 'bulletList',
    content: rows.map((row) => ({ type: 'listItem', content: [row] })),
  };
}

function truncateSummary(value) {
  const text = clean(value, MAX_SUMMARY + 1);
  return text.length <= MAX_SUMMARY ? text : `${text.slice(0, MAX_SUMMARY - 1).trimEnd()}\u2026`;
}

function formatWhen(iso) {
  const raw = typeof iso === 'string' ? iso : '';
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return '';
  const stamp = new Date(at).toISOString();
  return `${stamp.slice(0, 10)} ${stamp.slice(11, 16)} UTC`;
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatSize(intrinsic, rendered) {
  const parts = [];
  if (intrinsic && intrinsic.width && intrinsic.height) {
    parts.push(`${intrinsic.width}\u00d7${intrinsic.height}`);
  }
  if (rendered && rendered.width && rendered.height) {
    parts.push(`rendered ${Math.round(rendered.width)}\u00d7${Math.round(rendered.height)}`);
  }
  return parts.join(' \u2192 ');
}

function pagePath(url) {
  const raw = typeof url === 'string' ? url : '';
  try {
    const parsed = new URL(raw);
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
    return path === '' ? '/' : path;
  } catch (e) {
    return raw ? clean(raw, 80) : '/';
  }
}

/** `[JiraTack] QA — Spelling (12 findings)` */
export function qaSubtaskSummary({ toolName, count } = {}) {
  const name = clean(toolName, 80) || 'QA';
  const number = Number.isFinite(Number(count)) ? Number(count) : 0;
  const noun = number === 1 ? 'finding' : 'findings';
  return truncateSummary(`[JiraTack] QA \u2014 ${name} (${number} ${noun})`);
}

/** `[JiraTack] QA — Fixture canvas — /pricing` */
export function qaMasterSummary({ canvasName, pageUrl } = {}) {
  const canvas = clean(canvasName, 120) || 'Canvas';
  return truncateSummary(`[JiraTack] QA \u2014 ${canvas} \u2014 ${pagePath(pageUrl)}`);
}

/**
 * Context that makes a finding actionable without the page. Tools put the
 * sentence in `evidence.sentence` (text findings) or `evidence.context`
 * (links, where the sentence describes the link rather than contains it).
 */
function contextOf(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence) return '';
  return clean(evidence.context || evidence.sentence || '', MAX_CONTEXT);
}

function defaultItem(finding) {
  const parts = [strong((finding && finding.message) || 'Finding')];
  if (finding && finding.target) parts.push(textNode(` \u2014 ${clean(finding.target, 200)}`));
  if (finding && finding.fix) parts.push(textNode(` \u00b7 ${clean(finding.fix, MAX_CONTEXT)}`));
  const context = contextOf(finding);
  if (context) parts.push(textNode(` \u00b7 \u201c${context}\u201d`));
  return para(parts);
}

/** Links carry the anchor text and the sentence around them (Q16). */
function linkItem(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence || (!evidence.url && !evidence.status && !evidence.anchor)) return defaultItem(finding);

  const parts = [];
  if (evidence.status) parts.push(strong(clean(evidence.status, 40)));
  if (evidence.anchor) parts.push(textNode(` \u201c${clean(evidence.anchor, 120)}\u201d`));
  if (evidence.url) parts.push(textNode(' \u00b7 '), linkNode(evidence.url));
  if (evidence.redirect) parts.push(textNode(` \u2192 ${clean(evidence.redirect, 200)}`));
  const context = contextOf(finding);
  if (context) parts.push(textNode(` \u00b7 ${context}`));
  return para(parts);
}

/** Large assets lead with the filename, because that is what a developer greps. */
function assetItem(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence || (!evidence.filename && !evidence.src)) return defaultItem(finding);

  const parts = [strong(clean(evidence.filename || evidence.src, 160))];
  const size = formatSize(evidence.intrinsic, evidence.rendered);
  if (size) parts.push(textNode(` \u00b7 ${size}`));
  const bytes = formatBytes(evidence.bytes);
  if (bytes) parts.push(textNode(` \u00b7 ${bytes}`));
  if (finding && finding.fix) parts.push(textNode(` \u00b7 ${clean(finding.fix, MAX_CONTEXT)}`));
  return para(parts);
}

/** Style guide: expected token, actual value, the element that sets it. */
function styleItem(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence || (!evidence.expected && !evidence.actual)) return defaultItem(finding);

  const parts = [];
  if (evidence.property) parts.push(strong(evidence.property, 40), textNode(' \u00b7 '));
  if (evidence.actual) parts.push(code(clean(evidence.actual, 80)));
  if (evidence.expected) parts.push(textNode(' \u2192 '), code(clean(evidence.expected, 80)));
  if (evidence.selector) parts.push(textNode(' \u00b7 '), code(clean(evidence.selector, 160)));
  if (evidence.scheme) parts.push(textNode(` \u00b7 ${clean(evidence.scheme, 20)} scheme`));
  return para(parts);
}

/**
 * Diff check: the sentence as it reads now and the sentence it should become,
 * with the changed words marked. Strike for what leaves the page, bold for what
 * replaces it — plain ADF marks with no attributes, so no renderer surprises.
 */
function segmentNodes(segments, include, mark) {
  const nodes = [];
  (Array.isArray(segments) ? segments : []).forEach((segment) => {
    if (segment.type !== 'same' && segment.type !== include) return;
    if (nodes.length > 0) nodes.push(textNode(' '));
    const node = textNode(clean(segment.text, MAX_TEXT), segment.type === include ? mark : null);
    if (node) nodes.push(node);
  });
  return nodes;
}

function diffItem(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence || (!evidence.actual && !evidence.expected)) return defaultItem(finding);

  const segments = Array.isArray(evidence.segments) ? evidence.segments : [];
  const parts = [];
  // The current sentence is its own locator, so the comparison label only
  // earns its place when there is no current sentence to quote.
  if (!evidence.actual && finding && finding.target) {
    parts.push(textNode(`near \u201c${clean(finding.target, 80)}\u201d \u00b7 `));
  }

  if (segments.length === 0) {
    if (evidence.actual) parts.push(textNode(`current \u201c${clean(evidence.actual)}\u201d`));
    if (evidence.expected) {
      parts.push(textNode(` \u2192 should read \u201c${clean(evidence.expected)}\u201d`));
    }
    return para(parts);
  }

  const current = segmentNodes(segments, 'removed', [{ type: 'strike' }]);
  const proposed = segmentNodes(segments, 'added', [{ type: 'strong' }]);

  if (current.length > 0) {
    parts.push(textNode('current \u201c'));
    parts.push(...current);
    parts.push(textNode('\u201d'));
  }
  if (proposed.length > 0) {
    parts.push(textNode(current.length > 0 ? ' \u2192 should read \u201c' : 'missing \u201c'));
    parts.push(...proposed);
    parts.push(textNode('\u201d'));
  } else if (current.length > 0) {
    parts.push(textNode(' \u2192 not in the reference'));
  }

  return para(parts);
}

/**
 * Accessibility is grouped by rule (Q15): one rule can hit forty elements, and
 * forty identical lines is not a ticket a developer can act on.
 */
function accessibilityBlocks(findings) {
  const groups = new Map();
  findings.forEach((finding) => {
    const rule = clean((finding && finding.rule) || 'rule', 80);
    if (!groups.has(rule)) groups.set(rule, []);
    groups.get(rule).push(finding);
  });

  const blocks = [];
  groups.forEach((rows, rule) => {
    const help = rows.map((row) => row && row.evidence && row.evidence.help).find(Boolean);
    blocks.push(heading(3, `${rule} (${rows.length})`));
    if (help) blocks.push(para([textNode(clean(help, MAX_CONTEXT))]));
    blocks.push(bullet(rows.map((row) => para([
      code((row && row.evidence && row.evidence.selector) || (row && row.target) || rule),
    ]))));
  });
  return blocks.filter(Boolean);
}

/**
 * Copy diff groups by document section: a reader needs to know which part of
 * the reference a change came from, and a flat list of forty differences is not
 * a ticket.
 */
function copyDiffBlocks(findings) {
  const shown = findings.slice(0, MAX_FINDINGS);
  const groups = new Map();
  shown.forEach((finding) => {
    const evidence = (finding && finding.evidence) || {};
    const section = clean(evidence.section, 120) || 'Elsewhere';
    if (!groups.has(section)) groups.set(section, []);
    groups.get(section).push(finding);
  });

  const blocks = [];
  groups.forEach((rows, section) => {
    blocks.push(heading(3, section));
    const list = bullet(rows.map(diffItem));
    if (list) blocks.push(list);
  });
  if (findings.length > shown.length) {
    blocks.push(para([textNode(`\u2026and ${findings.length - shown.length} more not listed.`)]));
  }
  return blocks.filter(Boolean);
}

function findingBlocks(toolId, findings) {
  if (toolId === 'accessibility') return accessibilityBlocks(findings);
  if (toolId === 'copy-diff') return copyDiffBlocks(findings);

  const item = toolId === 'links'
    ? linkItem
    : toolId === 'assets'
      ? assetItem
      : toolId === 'style-guide'
        ? styleItem
        : defaultItem;

  const shown = findings.slice(0, MAX_FINDINGS).map(item);
  const blocks = [];
  const list = bullet(shown);
  if (list) blocks.push(list);

  if (findings.length > shown.length) {
    blocks.push(para([textNode(`\u2026and ${findings.length - shown.length} more not listed.`)]));
  }
  return blocks;
}

/**
 * Subtask description.
 *
 * `accepted` is the count the reviewer stetted. It is stated rather than listed:
 * the ticket records what is being asked for, and that the rest was considered.
 */
export function qaSubtaskBody({
  toolId,
  toolName,
  findings,
  pageUrl,
  cycleAt,
  reviewerName,
  accepted = 0,
} = {}) {
  const list = (Array.isArray(findings) ? findings : []).filter(Boolean);
  const content = [];

  const when = formatWhen(cycleAt);
  const context = [reviewerName ? `Reviewed by ${clean(reviewerName, 80)}` : '', when]
    .filter(Boolean)
    .join(' \u00b7 ');
  if (context) content.push(para([textNode(context)]));

  if (toolName) content.push(para([strong(clean(toolName, 80))]));

  // A diff is only as good as the reference the reviewer supplied. Without this
  // line the ticket reads as JiraTack asserting the page is wrong, which it has
  // not established.
  if (toolId === 'copy-diff') {
    content.push(para([
      textNode('Expected copy was supplied by the reviewer. JiraTack did not verify it.'),
    ]));
    if (list.some((finding) => finding && finding.evidence && finding.evidence.lowConfidence)) {
      content.push(para([
        textNode('The reference did not closely match the page passage; treat these as possible mismatches.'),
      ]));
    }
  }

  if (Number(accepted) > 0) {
    content.push(para([
      textNode(`${Number(accepted)} further ${Number(accepted) === 1 ? 'finding was' : 'findings were'} accepted (stet) and are not listed.`),
    ]));
  }

  if (list.length === 0) {
    content.push(para([textNode('No kept findings.')]));
  } else {
    content.push(...findingBlocks(toolId, list));
  }

  return buildIssueDescription({
    bodyAdf: { type: 'doc', version: 1, content },
    pageUrl,
  });
}

/**
 * Master description: what ran, what it produced, and what did not run.
 *
 * "Not run" is a first-class state. A tool that was skipped is not a clean
 * result, and the ticket must not imply it is.
 */
export function qaMasterBody({
  canvasName,
  pageUrl,
  cycleAt,
  reviewerName,
  tools,
  summary,
} = {}) {
  const content = [];

  const when = formatWhen(cycleAt);
  const context = [reviewerName ? `Reviewed by ${clean(reviewerName, 80)}` : '', when]
    .filter(Boolean)
    .join(' \u00b7 ');
  if (context) content.push(para([textNode(context)]));
  if (canvasName) content.push(para([strong(clean(canvasName, 120))]));
  if (summary) content.push(para([textNode(clean(summary, MAX_TEXT))]));

  const rows = (Array.isArray(tools) ? tools : []).map((tool) => {
    const name = clean((tool && tool.name) || (tool && tool.id), 80) || 'Tool';
    const status = tool && tool.status;
    let detail = '';
    if (status === 'not-run') detail = 'not run';
    else if (status === 'failed') detail = 'failed \u2014 re-run before signing off';
    else if (status === 'clean') detail = 'clean';
    else {
      const raised = Number(tool && tool.raised) || 0;
      const accepted = Number(tool && tool.accepted) || 0;
      detail = `${raised} raised`;
      if (accepted > 0) detail += `, ${accepted} accepted`;
    }
    return para([strong(name), textNode(` \u2014 ${detail}`)]);
  });

  const list = bullet(rows);
  if (list) content.push(heading(3, 'Tools'), list);

  return buildIssueDescription({
    bodyAdf: { type: 'doc', version: 1, content },
    pageUrl,
  });
}

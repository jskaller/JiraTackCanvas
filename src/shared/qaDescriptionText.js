/**
 * Plain-text preview of the QA ticket body the server builds with `qaBodies`.
 *
 * The wizard's review step edits a description before a Jira ticket exists, so
 * the textarea needs the generated text locally. The rules mirror `qaBodies.js`:
 * context line, tool label, global rule/section statement first, then one item
 * per selected finding. Server-side rich ADF is used when the text is not
 * edited; an edit is submitted verbatim as body text.
 */

function clean(value, max = 500) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}\u2026`;
}

function formatWhen(iso) {
  const at = Date.parse(typeof iso === 'string' ? iso : '');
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

function contextOf(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence) return '';
  return clean(evidence.context || evidence.sentence || '', 300);
}

function defaultItemText(finding) {
  const parts = [clean((finding && finding.message) || 'Finding', 500)];
  if (finding && finding.target) parts.push(`\u2014 ${clean(finding.target, 200)}`);
  if (finding && finding.fix) parts.push(`\u00b7 ${clean(finding.fix, 300)}`);
  if (finding && finding.placement) parts.push(`\u00b7 ${clean(finding.placement, 40)}`);
  const context = contextOf(finding);
  if (context) parts.push(`\u00b7 \u201c${context}\u201d`);
  return `- ${parts.join(' ')}`;
}

function linkItemText(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence || (!evidence.url && !evidence.status && !evidence.anchor)) return defaultItemText(finding);
  const parts = [];
  if (evidence.status) parts.push(clean(evidence.status, 40));
  if (evidence.anchor) parts.push(`\u201c${clean(evidence.anchor, 120)}\u201d`);
  if (evidence.url) parts.push(`\u00b7 ${clean(evidence.url, 2000)}`);
  if (evidence.redirect) parts.push(`\u2192 ${clean(evidence.redirect, 200)}`);
  const context = contextOf(finding);
  if (context) parts.push(`\u00b7 ${context}`);
  return `- ${parts.join(' ')}`;
}

function assetItemText(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence || (!evidence.filename && !evidence.src)) return defaultItemText(finding);
  const parts = [clean(evidence.filename || evidence.src, 160)];
  const size = formatSize(evidence.intrinsic, evidence.rendered);
  if (size) parts.push(`\u00b7 ${size}`);
  const bytes = formatBytes(evidence.bytes);
  if (bytes) parts.push(`\u00b7 ${bytes}`);
  if (finding && finding.fix) parts.push(`\u00b7 ${clean(finding.fix, 300)}`);
  return `- ${parts.join(' ')}`;
}

function styleItemText(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence || (!evidence.expected && !evidence.actual)) return defaultItemText(finding);
  const parts = [];
  if (evidence.property) parts.push(clean(evidence.property, 40));
  if (evidence.actual) parts.push(clean(evidence.actual, 80));
  if (evidence.expected) parts.push(`\u2192 ${clean(evidence.expected, 80)}`);
  if (evidence.selector) parts.push(`\u00b7 ${clean(evidence.selector, 160)}`);
  if (evidence.scheme) parts.push(`\u00b7 ${clean(evidence.scheme, 20)} scheme`);
  return `- ${parts.join(' ')}`;
}

function segmentsSide(segments, include) {
  const pieces = [];
  (Array.isArray(segments) ? segments : []).forEach((segment) => {
    if (segment.type !== 'same' && segment.type !== include) return;
    const text = clean(segment.text, 500);
    if (text) pieces.push(text);
  });
  return pieces.join(' ');
}

function diffItemText(finding) {
  const evidence = (finding && finding.evidence) || null;
  if (!evidence || (!evidence.actual && !evidence.expected)) return defaultItemText(finding);
  const segments = Array.isArray(evidence.segments) ? evidence.segments : [];
  const near = !evidence.actual && finding && finding.target
    ? `near \u201c${clean(finding.target, 80)}\u201d \u00b7 `
    : '';
  if (segments.length === 0) {
    const parts = [];
    if (near) parts.push(near.trim());
    if (evidence.actual) parts.push(`current \u201c${clean(evidence.actual)}\u201d`);
    if (evidence.expected) parts.push(`\u2192 should read \u201c${clean(evidence.expected)}\u201d`);
    return `- ${parts.join(' ')}`;
  }
  const current = segmentsSide(segments, 'removed');
  const proposed = segmentsSide(segments, 'added');
  const parts = [];
  if (near) parts.push(near);
  if (current) parts.push(`current \u201c${current}\u201d`);
  if (proposed) parts.push(`${current ? ' \u2192 should read \u201c' : 'missing \u201c'}${proposed}\u201d`);
  else if (current) parts.push('\u2192 not in the reference');
  return `- ${parts.join('')}`;
}

function accessibilityBlocks(findings) {
  const groups = new Map();
  findings.forEach((finding) => {
    const rule = clean((finding && finding.rule) || 'rule', 80);
    if (!groups.has(rule)) groups.set(rule, []);
    groups.get(rule).push(finding);
  });
  const out = [];
  groups.forEach((rows, rule) => {
    const first = rows[0] || {};
    const evidence = first.evidence || {};
    const title = clean(first.message || evidence.help || rule, 120) || rule;
    const meta = [`Rule ${rule}`];
    if (evidence.wcag) meta.push(`WCAG ${clean(evidence.wcag, 50)}`);
    if (evidence.impact) meta.push(clean(evidence.impact, 30));
    out.push(`${title} (${rows.length})`);
    out.push(meta.join(' \u00b7 '));
    const help = rows.map((row) => row && row.evidence && row.evidence.help).find(Boolean);
    if (help) out.push(clean(help, 300));
    const fix = clean(first.fix || evidence.fix, 300);
    if (fix) out.push(fix);
    rows.forEach((row) => {
      const itemEvidence = (row && row.evidence) || {};
      const label = clean(itemEvidence.label, 160);
      const selector = clean(itemEvidence.selector || (row && row.target) || rule, 200);
      const reason = clean(itemEvidence.reason, 300);
      const parts = [label || selector];
      if (label && selector) parts.push(`\u2014 ${selector}`);
      if (reason) parts.push(`\u00b7 ${reason}`);
      out.push(`- ${parts.join(' ')}`);
    });
    out.push('');
  });
  return out;
}

function copyDiffBlocks(findings) {
  const groups = new Map();
  findings.slice(0, 100).forEach((finding) => {
    const evidence = (finding && finding.evidence) || {};
    const section = clean(evidence.section, 120) || 'Elsewhere';
    if (!groups.has(section)) groups.set(section, []);
    groups.get(section).push(finding);
  });
  const out = [];
  groups.forEach((rows, section) => {
    out.push(section);
    rows.forEach((row) => out.push(diffItemText(row)));
    out.push('');
  });
  if (findings.length > 100) out.push(`\u2026and ${findings.length - 100} more not listed.`);
  return out;
}

function findingLines(toolId, findings) {
  if (findings.length === 0) return [];
  if (toolId === 'accessibility') return accessibilityBlocks(findings);
  if (toolId === 'copy-diff') return copyDiffBlocks(findings);
  const item = toolId === 'links'
    ? linkItemText
    : toolId === 'assets'
      ? assetItemText
      : toolId === 'style-guide'
        ? styleItemText
        : defaultItemText;
  const shown = findings.slice(0, 100);
  const out = shown.map(item);
  if (findings.length > shown.length) {
    out.push(`\u2026and ${findings.length - shown.length} more not listed.`);
  }
  return out;
}

export function buildQaDescriptionText({
  toolId,
  toolName,
  label,
  findings,
  cycleAt,
  reviewerName,
  accepted = 0,
  skippedWords = [],
} = {}) {
  const list = (Array.isArray(findings) ? findings : []).filter(Boolean);
  const lines = [];
  const when = formatWhen(cycleAt);
  const context = [reviewerName ? `Reviewed by ${clean(reviewerName, 80)}` : '', when]
    .filter(Boolean)
    .join(' \u00b7 ');
  if (context) lines.push(context);
  if (toolName) {
    const name = clean(toolName, 80);
    const named = clean(label, 80);
    lines.push(named ? `${name} \u00b7 ${named}` : name);
  }
  if (toolId === 'copy-diff') {
    lines.push('Expected copy was supplied by the reviewer. JiraTack did not verify it.');
    if (list.some((finding) => finding && finding.evidence && finding.evidence.lowConfidence)) {
      lines.push('The reference did not closely match the page passage; treat these as possible mismatches.');
    }
  }
  const acceptedCount = Math.max(0, Math.floor(Number(accepted) || 0));
  if (acceptedCount > 0) {
    lines.push(`${acceptedCount} further ${acceptedCount === 1 ? 'finding was' : 'findings were'} accepted (stet) and are not listed.`);
  }
  if (list.length === 0) {
    lines.push('No kept findings.');
  } else {
    lines.push(...findingLines(toolId, list));
  }
  const skipped = (Array.isArray(skippedWords) ? skippedWords : [])
    .map((word) => clean(String(word || ''), 40))
    .filter(Boolean)
    .slice(0, 20);
  if (skipped.length > 0) lines.push(`Skipped by Custom Terms: ${skipped.join(', ')}.`);
  return lines.join('\n').trim();
}

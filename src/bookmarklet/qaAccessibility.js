/**
 * Accessibility scan (QA pack, tool 8).
 *
 * axe-core runs in the extension's isolated world — it needs a live DOM with
 * computed styles, and the page world is governed by the host page's CSP. This
 * module only speaks to the bridge and normalises the result into findings.
 */

const SEVERITY = { critical: 'error', serious: 'error', moderate: 'warning', minor: 'warning' };
const IMPACT_LABEL = { critical: 'Critical', serious: 'Serious', moderate: 'Moderate', minor: 'Minor' };
const MAX_FINDINGS = 150;

/**
 * Plain-language titles and fixes for the rules axe runs in this pack. The
 * axe help string is the fallback for a rule added by a future axe upgrade.
 */
const RULE_COPY = {
  'area-alt': {
    title: 'Image map has no alternative text',
    fix: 'Give every clickable area a short description of where it goes.',
  },
  'aria-allowed-attr': {
    title: 'ARIA attribute is not supported by this role',
    fix: 'Remove the unsupported attribute or use a role that allows it.',
  },
  'aria-command-name': {
    title: 'ARIA command has no accessible name',
    fix: 'Add a label or text that says what the control does.',
  },
  'aria-hidden-focus': {
    title: 'Hidden content can still receive focus',
    fix: 'Remove the hidden styling or make the focusable element visible.',
  },
  'aria-input-field-name': {
    title: 'ARIA field has no accessible name',
    fix: 'Add a label, aria-label, or aria-labelledby that describes the field.',
  },
  'aria-required-attr': {
    title: 'ARIA role is missing a required attribute',
    fix: 'Add the attribute the role requires, or use a simpler role.',
  },
  'aria-valid-attr': {
    title: 'ARIA attribute name is not valid',
    fix: 'Correct the attribute name, or remove it if it is not supported.',
  },
  'aria-valid-attr-value': {
    title: 'ARIA attribute has an invalid value',
    fix: 'Use a value the role supports, or remove the attribute.',
  },
  'autocomplete-valid': {
    title: 'Autocomplete hint is not valid',
    fix: 'Use a recognised autocomplete value for the field, or remove the attribute.',
  },
  'avoid-inline-spacing': {
    title: 'Inline text spacing cannot be adjusted',
    fix: 'Move spacing to CSS so users can increase line and letter spacing.',
  },
  'button-name': {
    title: 'Button has no accessible name',
    fix: 'Add visible text, or an aria-label when the button is icon-only.',
  },
  bypass: {
    title: 'Page has no way to skip repeated blocks',
    fix: 'Add a skip link or landmarks so keyboard users can reach the main content.',
  },
  'color-contrast': {
    title: 'Text contrast too low',
    fix: 'Increase the contrast between the text and its background to meet WCAG AA.',
  },
  'definition-list': {
    title: 'Definition list is not structured correctly',
    fix: 'Put each term in a <dt> and each description in a <dd> inside the <dl>.',
  },
  dlitem: {
    title: 'Definition term or description is outside a list',
    fix: 'Move the <dt>/<dd> inside a <dl>.',
  },
  'document-title': {
    title: 'Page has no title',
    fix: 'Add a descriptive <title> in the document head.',
  },
  'duplicate-id-aria': {
    title: 'ARIA references a duplicated id',
    fix: 'Give the id a single unique value so labels and descriptions point to one element.',
  },
  'form-field-multiple-labels': {
    title: 'Form field has more than one label',
    fix: 'Keep one label per field and remove the extra one.',
  },
  'frame-title': {
    title: 'Frame has no accessible name',
    fix: 'Add a title that says what the frame contains.',
  },
  'html-has-lang': {
    title: 'Page language is not set',
    fix: 'Add a lang attribute to the <html> element.',
  },
  'html-lang-valid': {
    title: 'Page language code is not valid',
    fix: 'Use a valid language tag such as lang="en".',
  },
  'html-xml-lang-mismatch': {
    title: 'HTML and XML language codes disagree',
    fix: 'Make lang and xml:lang declare the same language.',
  },
  'image-alt': {
    title: 'Image has no alternative text',
    fix: 'Add a short description in alt, or mark a decorative image with alt="".',
  },
  'input-button-name': {
    title: 'Input button has no discernible text',
    fix: 'Set a value or aria-label that says what the button does.',
  },
  'input-image-alt': {
    title: 'Image button has no alternative text',
    fix: 'Add an alt description that says what the button does.',
  },
  label: {
    title: 'Form field has no label',
    fix: 'Associate a <label>, or add aria-label or aria-labelledby.',
  },
  'label-content-name-mismatch': {
    title: 'Visible text is missing from the accessible name',
    fix: 'Make the accessible name include the visible text, in the same order.',
  },
  'link-in-text-block': {
    title: 'Link is distinguishable only by colour',
    fix: 'Underline the link or add another visual cue beyond colour.',
  },
  'link-name': {
    title: 'Link has no discernible text',
    fix: 'Give the link text or an aria-label that says where it goes.',
  },
  list: {
    title: 'List contains something that is not a list item',
    fix: 'Keep only <li>, <script>, or <template> children inside the list.',
  },
  listitem: {
    title: 'List item is outside a list',
    fix: 'Move the <li> inside a <ul> or <ol>.',
  },
  'meta-refresh': {
    title: 'Page refreshes automatically',
    fix: 'Remove the automatic refresh or give users control over it.',
  },
  'meta-viewport': {
    title: 'Zooming and scaling are disabled',
    fix: 'Remove user-scalable=no and the maximum-scale restriction from the viewport meta tag.',
  },
  'nested-interactive': {
    title: 'Interactive controls are nested',
    fix: 'Keep buttons and links outside other interactive controls.',
  },
  'no-autoplay-audio': {
    title: 'Audio plays automatically',
    fix: 'Start audio only after the user asks, or limit it to three seconds.',
  },
  'object-alt': {
    title: 'Object has no alternative text',
    fix: 'Add fallback content inside the <object> element.',
  },
  'p-as-heading': {
    title: 'Styled paragraph is used as a heading',
    fix: 'Use a real heading element so the structure is announced.',
  },
  'role-img-alt': {
    title: 'Image role has no alternative text',
    fix: 'Add aria-label or aria-labelledby describing the image.',
  },
  'scrollable-region-focusable': {
    title: 'Scrollable region cannot receive keyboard focus',
    fix: 'Add tabindex="0" or move the scrollable content into a focusable control.',
  },
  'select-name': {
    title: 'Select has no accessible name',
    fix: 'Associate a visible <label>, or add aria-label or aria-labelledby.',
  },
  'server-side-image-map': {
    title: 'Server-side image map is used',
    fix: 'Replace the server-side map with client-side links that have text.',
  },
  'svg-img-alt': {
    title: 'SVG image has no alternative text',
    fix: 'Add a title or aria-label describing the image, or mark it decorative.',
  },
  'target-size': {
    title: 'Touch target is too small',
    fix: 'Make the target at least 24 by 24 pixels, or leave enough space around it.',
  },
  'td-has-header': {
    title: 'Data table cell is missing a header',
    fix: 'Associate data cells with header cells in larger tables.',
  },
  'td-headers-attr': {
    title: 'Table cell references a missing header',
    fix: 'Point headers attributes at real <th> elements in the same table.',
  },
  'th-has-data-cells': {
    title: 'Table header has no data cells',
    fix: 'Make the header row reference the data cells it describes.',
  },
  'valid-lang': {
    title: 'Language code is not valid',
    fix: 'Use a valid language tag on the lang attribute.',
  },
  'video-caption': {
    title: 'Video has no captions',
    fix: 'Add a captions track for the video.',
  },
};

/**
 * Rules whose whole finding is that the element has no usable name. When the
 * captured markup gives us no visible identity, the row says so instead of
 * dressing the selector up as a label.
 */
const NAME_REQUIRED_RULES = new Set([
  'area-alt',
  'aria-command-name',
  'aria-input-field-name',
  'aria-meter-name',
  'aria-progressbar-name',
  'aria-tab-name',
  'aria-toggle-field-name',
  'aria-tooltip-name',
  'button-name',
  'frame-title',
  'image-alt',
  'input-button-name',
  'input-image-alt',
  'label',
  'link-name',
  'object-alt',
  'role-img-alt',
  'select-name',
  'summary-name',
  'svg-img-alt',
]);

function plainText(value, max = 180) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}\u2026`;
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

/** Axe reports a selector path as an array; flatten it for matching and display. */
function selectorOf(node) {
  const target = node && node.target;
  if (Array.isArray(target)) {
    return target.map((part) => (Array.isArray(part) ? part.join(' ') : String(part || ''))).join(' ').trim();
  }
  return String(target || '').trim();
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function attributeOf(html, name) {
  const match = String(html || '').match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  if (!match) return '';
  return decodeEntities(match[2] !== undefined ? match[2] : match[3]).trim();
}

const ROLE_LABELS = {
  a: 'Link',
  area: 'Image map area',
  audio: 'Audio',
  body: 'Page body',
  button: 'Button',
  caption: 'Caption',
  dd: 'Description',
  dl: 'Definition list',
  dt: 'Term',
  fieldset: 'Group',
  form: 'Form',
  h1: 'Heading 1',
  h2: 'Heading 2',
  h3: 'Heading 3',
  h4: 'Heading 4',
  h5: 'Heading 5',
  h6: 'Heading 6',
  html: 'Page',
  iframe: 'Frame',
  img: 'Image',
  input: 'Field',
  label: 'Label',
  legend: 'Legend',
  li: 'List item',
  object: 'Object',
  ol: 'List',
  option: 'Option',
  p: 'Paragraph',
  select: 'Select',
  span: 'Text',
  summary: 'Summary',
  svg: 'Graphic',
  table: 'Table',
  td: 'Table cell',
  textarea: 'Text field',
  th: 'Table header',
  ul: 'List',
  video: 'Video',
};

function textOfHtml(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * A human name for the element, taken from the live node where axe ran (or
 * the serialized markup as a fallback): visible text first, then the accessible
 * name/aria-label/alt/title/value. The selector stays available separately as
 * the developer locator.
 */
export function elementLabel(html, fallback = '', options = {}) {
  const raw = String(html || '').trim();
  const tagMatch = raw.match(/^<\s*([a-zA-Z0-9-]+)/);
  const tag = tagMatch ? tagMatch[1].toLowerCase() : '';
  const role = ROLE_LABELS[tag] || 'Element';
  if (tag === 'html' || tag === 'body') return role;

  const ariaLabel = attributeOf(raw, 'aria-label');
  const alt = attributeOf(raw, 'alt');
  const title = attributeOf(raw, 'title');
  const placeholder = attributeOf(raw, 'placeholder');
  const value = tag === 'input' ? attributeOf(raw, 'value') : '';
  const liveVisibleText = typeof options.visibleText === 'string' ? options.visibleText.trim() : '';
  const liveAccessibleName = typeof options.accessibleName === 'string' ? options.accessibleName.trim() : '';
  const text = liveVisibleText || textOfHtml(raw);
  const accessible = liveAccessibleName || ariaLabel || attributeOf(raw, 'aria-label');
  const identity = text || accessible || alt || title || placeholder || value;
  if (identity) return `${role} \u201c${plainText(identity, 72)}\u201d`;
  if (options.rule === 'label-content-name-mismatch') return `${role} with no visible text`;
  if (options.rule === 'image-alt' || options.rule === 'input-image-alt') return `${role} without alt text`;
  if (options.rule === 'label' || options.rule === 'select-name') return `${role} without a label`;
  if (options.nameRequired) return `${role} without an accessible name`;
  const selector = plainText(fallback, 64);
  return selector ? `${role} ${selector}` : `${role} with no visible text`;
}

function cleanFailureSummary(summary) {
  return String(summary || '')
    .replace(/^Fix (any|all) of the following:\s*/i, '')
    .split(/\n+/)
    .map((line) => line.replace(/^\s*[-*]\s*/, '').trim())
    .filter(Boolean)
    .join(' ');
}

function checkData(node) {
  const lists = [].concat(node && node.any || [], node && node.all || [], node && node.none || []);
  for (const check of lists) {
    const data = check && check.data;
    if (!data || typeof data !== 'object') continue;
    if (data.contrastRatio != null || data.expectedContrastRatio != null) return data;
  }
  return null;
}

function ratioNumber(value) {
  // axe sends expectedContrastRatio as "4.5:1" in some checks and as a number
  // in others; parse the numeric prefix so both produce the same sentence.
  const number = parseFloat(String(value == null ? '' : value));
  if (!Number.isFinite(number)) return '';
  return String(Math.round(number * 100) / 100);
}

function contrastReason(data) {
  if (!data) return '';
  const parts = [];
  const ratio = ratioNumber(data.contrastRatio);
  const expected = ratioNumber(data.expectedContrastRatio);
  if (ratio) parts.push(`Contrast ${ratio}:1`);
  if (expected) parts.push(`needs ${expected}:1`);
  const colours = [data.fgColor, data.bgColor].filter(Boolean);
  if (colours.length === 2) parts.push(`${colours[0]} on ${colours[1]}`);
  const size = [data.fontSize, data.fontWeight].filter(Boolean).join(' ');
  if (size) parts.push(size);
  return parts.join(' \u00b7 ');
}

function contrastEvidence(data) {
  if (!data) return null;
  return {
    ratio: ratioNumber(data.contrastRatio),
    expected: ratioNumber(data.expectedContrastRatio),
    foreground: data.fgColor || '',
    background: data.bgColor || '',
    fontSize: data.fontSize || '',
    fontWeight: data.fontWeight || '',
  };
}

/** `wcag143` -> `1.4.3`; the rule tags carry the success criteria axe ran. */
export function formatWcagTag(tag) {
  const match = String(tag || '').match(/^wcag(\d+)$/);
  if (!match) return '';
  const digits = match[1];
  if (digits.length === 3) return `${digits[0]}.${digits[1]}.${digits[2]}`;
  if (digits.length === 4) return `${digits[0]}.${digits[1]}.${digits.slice(2)}`;
  return '';
}

export function wcagReference(tags) {
  const list = Array.isArray(tags) ? tags.map(String) : [];
  const criteria = Array.from(new Set(list.map(formatWcagTag).filter(Boolean)));
  const hasAA = list.some((tag) => /^wcag\d+aa$/.test(tag));
  const hasA = list.some((tag) => /^wcag\d+a$/.test(tag));
  const level = hasAA ? 'AA' : (hasA ? 'A' : '');
  if (criteria.length === 0) return level;
  return `${criteria.join(', ')}${level ? ` ${level}` : ''}`;
}

export function buildAccessibilityFindings(result) {
  if (!result || result.ok !== true) return [];
  const violations = Array.isArray(result.violations) ? result.violations : [];
  const findings = [];
  const occurrences = new Map();

  violations.forEach((violation) => {
    const rule = String(violation.id || 'axe');
    const impact = violation.impact || 'minor';
    const copy = RULE_COPY[rule] || {};
    const title = copy.title || plainText(violation.help || rule, 120);
    const wcag = wcagReference(violation.tags);
    const nodes = Array.isArray(violation.nodes) ? violation.nodes : [];
    nodes.forEach((node) => {
      const selector = selectorOf(node);
      const visibleText = plainText(node && node.text, 120);
      const accessibleName = plainText(node && node.accessibleName, 120);
      const label = elementLabel(node && node.html, selector, {
        visibleText,
        accessibleName,
        rule,
        nameRequired: NAME_REQUIRED_RULES.has(rule),
      });
      const data = checkData(node);
      const summaryReason = plainText(cleanFailureSummary(node && node.failureSummary), 160);
      const mismatchReason = rule === 'label-content-name-mismatch'
        ? `Visible text \u201c${visibleText || '(none detected)'}\u201d \u00b7 `
          + `Accessible name \u201c${accessibleName || '(none)'}\u201d`
        : '';
      const reason = mismatchReason || contrastReason(data) || summaryReason;
      const fix = copy.fix || plainText(cleanFailureSummary(node && node.failureSummary), 220)
        || `Fix the element so it meets: ${plainText(violation.help || title, 160)}.`;
      const occurrenceKey = `${rule}\u001f${selector}`;
      const occurrence = occurrences.get(occurrenceKey) || 0;
      occurrences.set(occurrenceKey, occurrence + 1);
      findings.push({
        id: `${rule}:${findings.length}`,
        rule,
        severity: SEVERITY[impact] || 'warning',
        message: title,
        fix,
        target: selector,
        keyParts: [rule, selector, occurrence],
        evidence: {
          selector,
          label,
          help: violation.help || title,
          description: violation.description || '',
          impact,
          wcag,
          helpUrl: violation.helpUrl || '',
          reason,
          fix,
          visibleText,
          accessibleName,
          contrast: contrastEvidence(data),
          html: plainText(node && node.html, 300),
        },
      });
    });
  });

  return findings;
}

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

  const violations = Array.isArray(result.violations) ? result.violations : [];
  const all = buildAccessibilityFindings(result);
  const totalFindings = all.length;
  const incomplete = (Array.isArray(result.incomplete) ? result.incomplete : []).map((rule) => ({
    id: String(rule.id || 'axe'),
    help: String(rule.help || rule.id || 'Manual check'),
    impact: String(rule.impact || 'minor'),
    wcag: wcagReference(rule.tags),
    totalNodes: Number(rule.totalNodes) || 0,
  }));
  const incompleteNodes = incomplete.reduce((sum, rule) => sum + rule.totalNodes, 0);
  const totalNodes = Number(result.totalNodes) || all.length;

  return {
    ok: true,
    axeVersion: result.axeVersion || '',
    rulesRun: Number(result.rulesRun) || 0,
    tags: Array.isArray(result.tags) ? result.tags : [],
    violations: violations.length,
    rules: violations.length,
    totalNodes,
    totalFindings,
    truncated: totalFindings > MAX_FINDINGS,
    findings: all.slice(0, MAX_FINDINGS),
    incomplete,
    incompleteNodes,
  };
}

export function summariseAccessibility(result) {
  if (!result || result.ok !== true) return 'Scan failed';
  const total = Number.isFinite(Number(result.totalFindings))
    ? Number(result.totalFindings)
    : (Array.isArray(result.findings) ? result.findings.length : 0);
  if (total === 0) return 'No automated accessibility issues found';
  const ruleIds = new Set(
    (Array.isArray(result.findings) ? result.findings : []).map((finding) => finding && finding.rule).filter(Boolean),
  );
  const rules = Number.isFinite(Number(result.rules))
    ? Number(result.rules)
    : (Number.isFinite(Number(result.violations)) ? Number(result.violations) : ruleIds.size);
  return `${plural(total, 'element', 'elements')} across ${plural(rules, 'rule', 'rules')}`;
}

export function accessibilityDetail(result) {
  if (!result || result.ok !== true) return '';
  const parts = [];
  if (result.axeVersion) parts.push(`axe-core ${result.axeVersion}`);
  if (Number(result.rulesRun) > 0) parts.push(`${result.rulesRun} rules run`);
  parts.push('WCAG 2.0/2.1/2.2 A+AA');
  if (Number(result.incompleteNodes) > 0) {
    parts.push(`Manual review: ${plural(Number(result.incompleteNodes), 'element', 'elements')} (not counted above)`);
  }
  return parts.join(' \u00b7 ');
}

export function accessibilityNote(result) {
  if (!result || result.ok !== true) return '';
  const parts = [];
  const total = Number.isFinite(Number(result.totalFindings))
    ? Number(result.totalFindings)
    : (Array.isArray(result.findings) ? result.findings.length : 0);
  if (total === 0) {
    parts.push('Automated checks cover only part of WCAG \u2014 review the page manually.');
  }
  if (Number(result.incompleteNodes) > 0) {
    parts.push(
      `Coverage: ${plural(Number(result.incompleteNodes), 'element needs', 'elements need')} manual review (not counted above).`,
    );
  }
  if (result.truncated) {
    const shown = Array.isArray(result.findings) ? result.findings.length : 0;
    parts.push(`Showing the first ${shown} of ${total} findings.`);
  }
  return parts.join(' ');
}

export function impactLabel(impact) {
  return IMPACT_LABEL[impact] || 'Issue';
}

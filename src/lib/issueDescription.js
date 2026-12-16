import { textToAdf } from '../shared/adfText.js';
import { MAX_URL_CHARS } from '../shared/urlNormalize.js';

/**
 * Server-side ceilings for everything a client can put into the description
 * (M-3, D100). The browser already caps the capture context and the console
 * buffer, but a request is not the browser: without these, a caller can send a
 * multi-megabyte `descriptionAdf`/`consoleLog`/`captureContext` and have it
 * written to Jira and stored on the ticket.
 */
export const DESCRIPTION_LIMITS = {
  bodyChars: 20000,
  bodyNodes: 500,
  adfDepth: 8,
  inlineNodes: 2000,
  consoleLogChars: 8000,
  captureEntryChars: 80,
  viewportMax: 20000,
};

// The client serializer emits only these shapes (shared/adfSerializer.js). A
// server-side reader accepts the same set and nothing else, because an ADF
// document from a request can carry any node type and any `attrs` payload.
const BROWSERS = ['Chrome', 'Firefox', 'Safari', 'Edge', 'Unknown'];
const SYSTEMS = ['Windows', 'Android', 'iOS', 'macOS', 'Linux', 'Unknown'];
const BLOCK_TYPES = new Set(['paragraph', 'bulletList', 'orderedList', 'listItem']);
const MARK_TYPES = new Set(['strong', 'em', 'code']);

function positiveInteger(value, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.min(Math.round(number), max);
}

function boundedText(value, max) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function sanitiseInline(node, budget) {
  if (!node || typeof node !== 'object') return null;
  // Inline children need their own ceiling: a single paragraph of hardBreaks
  // costs no characters and no block nodes, so the other budgets cannot see it.
  if (budget.inlineNodes <= 0) {
    budget.truncated = true;
    return null;
  }
  if (node.type === 'hardBreak') {
    budget.inlineNodes -= 1;
    return { type: 'hardBreak' };
  }
  if (node.type !== 'text') {
    budget.truncated = true;
    return null;
  }
  const raw = typeof node.text === 'string' ? node.text : '';
  if (raw.length === 0) return null;
  const text = raw.slice(0, Math.max(0, budget.chars));
  budget.chars -= text.length;
  if (text.length < raw.length) budget.truncated = true;
  if (text.length === 0) return null;
  budget.inlineNodes -= 1;

  // Marks are rebuilt through a set: at most one of each allowed type per text
  // node. Without it a single node carrying 50,000 duplicate marks passed every
  // DESCRIPTION_LIMITS budget (RC-1).
  const seenMarks = new Set();
  if (Array.isArray(node.marks)) {
    for (const mark of node.marks) {
      if (mark && MARK_TYPES.has(mark.type)) seenMarks.add(mark.type);
    }
  }
  const marks = [...seenMarks].map((type) => ({ type }));
  return marks.length > 0 ? { type: 'text', text, marks } : { type: 'text', text };
}

function sanitiseBlock(node, budget, depth) {
  if (!node || typeof node !== 'object') return null;
  if (!BLOCK_TYPES.has(node.type) || depth > DESCRIPTION_LIMITS.adfDepth || budget.nodes <= 0) {
    budget.truncated = true;
    return null;
  }
  budget.nodes -= 1;
  const children = Array.isArray(node.content) ? node.content : [];

  if (node.type === 'paragraph') {
    const content = children.map((child) => sanitiseInline(child, budget)).filter(Boolean);
    return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' };
  }

  const content = children.map((child) => sanitiseBlock(child, budget, depth + 1)).filter(Boolean);
  // A list that lost all of its children is not valid ADF (Jira 400s it);
  // dropping it keeps a hostile or over-deep body creatable.
  if (content.length === 0) {
    budget.truncated = true;
    return null;
  }
  return { type: node.type, content };
}

/**
 * Rebuild a CLIENT-supplied body from the allowed shapes, within the character,
 * node and depth budgets. A clipped body ends with a line saying so rather than
 * losing text silently. Server-generated bodies (QA tickets, seed tickets) are
 * not passed through here: they are built from bounded inputs already.
 */
export function sanitiseBodyAdf(doc) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.content)) return null;
  const budget = {
    chars: DESCRIPTION_LIMITS.bodyChars,
    nodes: DESCRIPTION_LIMITS.bodyNodes,
    inlineNodes: DESCRIPTION_LIMITS.inlineNodes,
    truncated: false,
  };
  const nodes = [];
  for (const child of doc.content) {
    // Check before the child, so a body of exactly `bodyNodes` blocks gets no
    // spurious note while any unconsumed child records that text was dropped.
    if (budget.nodes <= 0) {
      budget.truncated = true;
      break;
    }
    const built = sanitiseBlock(child, budget, 0);
    if (built) nodes.push(built);
  }
  if (budget.truncated) nodes.push(truncationNode('The description'));
  return nodes.length > 0 ? { type: 'doc', version: 1, content: nodes } : null;
}

function truncationNode(what) {
  return {
    type: 'paragraph',
    content: [{ type: 'text', text: `[JiraTack] ${what} was truncated to fit the description limit.` }],
  };
}

function headerNode(guest) {
  const text = guest && guest.name ? `[JiraTack Guest: ${guest.name}]` : '[JiraTack]';
  return {
    type: 'paragraph',
    content: [{ type: 'text', text, marks: [{ type: 'strong' }] }],
  };
}

/**
 * One line naming the environment the pin was dropped in (D51). The viewport is
 * the one captured at pin time, not the one in use when someone reads the
 * ticket. Every value is coerced and bounded: the object comes from the client.
 */
function captureNode(capture) {
  if (!capture || typeof capture !== 'object') return null;
  const viewport = capture.viewport && typeof capture.viewport === 'object' ? capture.viewport : null;
  const environment = capture.environment && typeof capture.environment === 'object'
    ? capture.environment
    : null;
  const parts = [];

  const width = viewport ? positiveInteger(viewport.width, DESCRIPTION_LIMITS.viewportMax) : null;
  const height = viewport ? positiveInteger(viewport.height, DESCRIPTION_LIMITS.viewportMax) : null;
  if (width && height) {
    const requested = Number(viewport.devicePixelRatio);
    // A tiny positive ratio stringifies as 1e-7, which the capture-line regex
    // and a reader cannot round-trip (RC-3). Keep a fixed two-decimal form and
    // clamp to the range a browser actually reports.
    const ratio = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.max(requested, 0.1), 10)
      : 1;
    const rounded = Math.round(ratio * 100) / 100;
    const suffix = rounded !== 1 ? ` @ ${rounded}\u00d7` : '';
    parts.push(`Viewport ${width} \u00d7 ${height}${suffix}`);
  }
  if (environment) {
    // Emit only the vocabulary descriptionBlocks.js recognises, so a crafted
    // `browser`/`os` cannot slip a line the splitter would treat as user text.
    const known = (value, allowed) => (allowed.includes(value) ? value : 'Unknown');
    const browser = known(boundedText(environment.browser, DESCRIPTION_LIMITS.captureEntryChars), BROWSERS);
    const os = known(boundedText(environment.os, DESCRIPTION_LIMITS.captureEntryChars), SYSTEMS);
    if (environment.browser || environment.os) parts.push(environment.os ? `${browser} on ${os}` : browser);
  }
  if (parts.length === 0) return null;

  return {
    type: 'paragraph',
    content: [{ type: 'text', text: parts.join(' \u00b7 ') }],
  };
}

function linkNode(url) {
  return {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Page: ' },
      { type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] },
    ],
  };
}

/**
 * One "Label: value" line for a canvas auxiliary field (D41). A bare URL gets a
 * link mark so it is clickable, everything else stays literal text.
 */
function extraNode(label, value) {
  const content = [{ type: 'text', text: `${label}: `, marks: [{ type: 'strong' }] }];
  if (/^https?:\/\/\S+$/i.test(value)) {
    content.push({ type: 'text', text: value, marks: [{ type: 'link', attrs: { href: value } }] });
  } else {
    content.push({ type: 'text', text: value });
  }
  return { type: 'paragraph', content };
}

/**
 * Human-readable description:
 *   [JiraTack Guest: Name]  (or [JiraTack])
 *   <user text>
 *   <canvas auxiliary fields, D41>
 *   <optional console output code block>
 *   <capture context line, D51>
 *   Page: <link>
 *
 * Everything the client supplies is bounded here, at the single sink used by
 * create, seed and QA tickets (M-3).
 */
export function buildIssueDescription({ guest, bodyAdf, bodyText, consoleLog, pageUrl, extras, capture }) {
  const content = [headerNode(guest)];

  if (bodyAdf && typeof bodyAdf === 'object' && Array.isArray(bodyAdf.content)) {
    content.push(...bodyAdf.content);
  } else if (typeof bodyText === 'string') {
    content.push(...textToAdf(bodyText).content);
  }

  (Array.isArray(extras) ? extras : []).forEach((extra) => {
    if (!extra || !extra.label || !extra.value) return;
    content.push(extraNode(extra.label, extra.value));
  });

  if (typeof consoleLog === 'string' && consoleLog.length > 0) {
    const clipped = consoleLog.length > DESCRIPTION_LIMITS.consoleLogChars;
    const text = clipped
      ? consoleLog.slice(0, DESCRIPTION_LIMITS.consoleLogChars)
      : consoleLog;
    content.push(
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Console output:', marks: [{ type: 'strong' }] }],
      },
      { type: 'codeBlock', attrs: {}, content: [{ type: 'text', text }] },
    );
    if (clipped) content.push(truncationNode('The console output'));
  }

  const context = captureNode(capture);
  if (context) content.push(context);

  if (typeof pageUrl === 'string' && pageUrl.length > 0) {
    // `createIssue` refuses an over-long URL before it gets here; this guard
    // covers server callers (seed tickets) and keeps the sink bounded either way.
    if (pageUrl.length > MAX_URL_CHARS) {
      content.push(truncationNode('The page link'));
    } else {
      content.push(linkNode(pageUrl));
    }
  }

  return { type: 'doc', version: 1, content };
}
